import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import sharp from 'sharp';
import { grade, requestModel, resetModelCapabilityCache, THINKING_BUDGET_BY_EFFORT } from '../src/models.mjs';
import { Runner } from '../src/runner.mjs';
import { Store } from '../src/store.mjs';
import { summarizeTaskMetrics } from '../src/task-metrics.mjs';
import { exportHistory } from '../src/export.mjs';
import { createApp } from '../src/server.mjs';
import { launchBrowser } from '../src/browser.mjs';

function makeValidPayload(score, gradingMode = 'normal') {
  const deducted = 10 - score;
  return {
    gradingMode,
    score,
    studentAnswer: 'x=2',
    comment: deducted > 0 ? `结果有误扣${deducted}分，得${score}分` : `完整正确得${score}分`,
    subScores: [],
    scoringDetails: [{
      id: 'scoring-item-question-1',
      label: '第（1）问',
      score,
      maxScore: 10,
      studentAnswer: 'x=2',
      reason: deducted > 0 ? `计算错扣${deducted}分` : '完整正确',
      ...(deducted > 0 ? { deductions: [{ points: deducted, category: 'substantive', evidence: '计算有误' }] } : {})
    }],
    recognition: { status: 'clear', coverageChecked: true, notes: [], issues: [] },
    gradingIssues: []
  };
}

test('grade() and Runner record per-model provider/duration and per-paper active vs review-wait timing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-timing-'));
  const store = new Store(dir);
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const delayMs = body.model === 'fast-model' ? 30 : body.model === 'slow-model' ? 220 : 60;
    await new Promise(r => setTimeout(r, delayMs));
    const score = body.model === 'fast-model' ? 6 : body.model === 'slow-model' ? 10 : 8;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(makeValidPayload(score)) } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    store.close();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  const config = {
    workflowId: 'w',
    answer: 'x=2',
    rubric: '① 第（1）问：满分10分\n完整正确得10分。',
    scoring: { strictness: 'normal', maxScore: 10, units: [] }
  };
  const settings = {
    active: 'p',
    mode: 'trial',
    batchLimit: 1,
    presets: { p: config },
    providers: {
      千问: { endpoint, apiKey: 'key-qw' },
      皮皮虾: { endpoint, apiKey: 'key-ppx' }
    },
    workflows: {
      w: {
        model: { provider: '千问', model: 'fast-model' },
        dualEval: {
          enabled: true,
          questionType: 'subjective',
          threshold: 2,
          secondary: { provider: '皮皮虾', model: 'slow-model' },
          arbitration: { provider: '千问', model: 'arbiter-model' }
        }
      }
    }
  };

  const imgBuf = await sharp({ create: { width: 120, height: 80, channels: 3, background: '#fff' } }).png().toBuffer();
  let snapshotsServed = 0;
  const fakePlatform = {
    options: { verified: true, submitResponseUrlPattern: '/submit$' },
    ready: async () => {
      if (snapshotsServed++ > 0) return null;
      return { identity: 'task1:paper1', taskId: 'task1', paperId: 'paper1', strongIdentity: true, units: [{ label: '总分', maxScore: 10 }] };
    },
    images: async () => {
      await new Promise(r => setTimeout(r, 25));
      return [{ buffer: imgBuf, data: `data:image/png;base64,${imgBuf.toString('base64')}`, hash: 'h1' }];
    },
    fill: async () => { await new Promise(r => setTimeout(r, 15)); },
    submit: async (_snap, scores) => {
      await new Promise(r => setTimeout(r, 20));
      return { confirmed: true, scores };
    },
    diagnostic: async () => {}
  };

  let reviewRecordSnapshot;
  const runner = new Runner(fakePlatform, store, settings, async rec => {
    reviewRecordSnapshot = structuredClone(rec);
    // Simulate 120ms of human confirmation delay; activeDurationMs must exclude this idle wait!
    await new Promise(r => setTimeout(r, 120));
    return 'submit';
  });

  const outcome = await runner.run();
  assert.equal(outcome.count, 1);

  // During review state, timing is already populated for immediate inspection
  assert.ok(reviewRecordSnapshot.timing.gradingMs >= 150);
  assert.equal(reviewRecordSnapshot.timing.models.length, 3);

  const saved = store.records()[0];
  assert.equal(saved.state, 'submitted');
  assert.ok(saved.timing.imageLoadMs >= 15);
  assert.ok(saved.timing.gradingMs >= 150);
  assert.ok(saved.timing.reviewWaitMs >= 100);
  assert.ok(saved.timing.submitMs >= 25);
  assert.equal(saved.timing.activeDurationMs, saved.timing.imageLoadMs + saved.timing.gradingMs + saved.timing.submitMs);
  assert.ok(saved.timing.totalDurationMs >= saved.timing.activeDurationMs + 90);

  const models = saved.timing.models;
  assert.equal(models.length, 3);
  assert.equal(models[0].provider === '千问' || models[0].provider === '皮皮虾', true);
  const fast = models.find(m => m.model === 'fast-model');
  const slow = models.find(m => m.model === 'slow-model');
  const arb = models.find(m => m.model === 'arbiter-model');
  assert.equal(fast.provider, '千问');
  assert.equal(slow.provider, '皮皮虾');
  assert.equal(arb.provider, '千问');
  assert.ok(slow.durationMs > fast.durationMs, `expected slow-model (${slow.durationMs}ms) > fast-model (${fast.durationMs}ms)`);
  assert.equal(saved.result.dualEval.a.provider, '千问');
  assert.ok(Number.isFinite(saved.result.dualEval.a.durationMs));
  assert.equal(saved.result.dualEval.b.provider, '皮皮虾');
  assert.ok(Number.isFinite(saved.result.dualEval.b.durationMs));

  // Verify summarizeTaskMetrics aggregates by provider + model
  const metrics = summarizeTaskMetrics([saved]);
  assert.equal(metrics.timing.trackedRecords, 1);
  assert.equal(metrics.timing.avgPaperDurationMs, saved.timing.activeDurationMs);
  assert.equal(metrics.timing.byModel.length, 3);
  assert.ok(metrics.timing.byModel.some(m => m.key === '皮皮虾 / slow-model' && m.calls === 1 && m.avgDurationMs === slow.durationMs));
  assert.ok(metrics.timing.byModel.some(m => m.key === '千问 / fast-model' && m.calls === 1 && m.avgDurationMs === fast.durationMs));

  // Verify CSV & HTML exports include paper & per-model timings without breaking existing column order
  const csvPath = path.join(dir, 'timing.csv');
  const htmlPath = path.join(dir, 'timing.html');
  exportHistory([saved], csvPath);
  exportHistory([saved], htmlPath);
  const csvText = fs.readFileSync(csvPath, 'utf8');
  assert.match(csvText, /"整卷处理耗时\(秒\)","AI评分耗时\(秒\)","主评供应商\/模型","主评耗时\(秒\)","复评供应商\/模型","复评耗时\(秒\)","仲裁供应商\/模型","仲裁耗时\(秒\)"/);
  assert.match(csvText, /"千问\/fast-model"/);
  assert.match(csvText, /"皮皮虾\/slow-model"/);
  assert.match(csvText, /"千问\/arbiter-model"/);
  const htmlText = fs.readFileSync(htmlPath, 'utf8');
  assert.match(htmlText, /耗时：.*主评 千问\/fast-model .*复评 皮皮虾\/slow-model/);
});

test('UI History tab displays duration badges, provider/model timing leaderboard, and detailed timing breakdown', { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-timing-ui-'));
  let app, browser;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  app = await createApp({ root });
  app.store.save({
    id: 't-rec-1',
    submissionCode: 'S001',
    presetName: '物理压轴题',
    state: 'submitted',
    mode: 'normal',
    time: '2026-12-01T10:00:00.000Z',
    timing: {
      imageLoadMs: 350,
      gradingMs: 18400,
      reviewWaitMs: 5000,
      submitMs: 250,
      activeDurationMs: 19000,
      totalDurationMs: 24000,
      models: [
        { role: '主评', provider: '千问', model: 'deepseek-v4.1-flash', status: 'completed', durationMs: 8200, attempts: 1 },
        { role: '复评', provider: '皮皮虾', model: 'kimi-k3.1-pro', status: 'completed', durationMs: 18400, attempts: 2 }
      ]
    },
    result: {
      score: 9,
      studentAnswer: 'v = 12 m/s',
      comment: '列式与结果正确',
      subScores: [],
      scoringDetails: [{ label: '第1问', maxScore: 10, score: 9, reason: '计算准确' }],
      dualEval: {
        result: 'consensus',
        a: { provider: '千问', model: 'deepseek-v4.1-flash', score: 9, durationMs: 8200, studentAnswer: 'v = 12 m/s', comment: '好', scoringDetails: [{ label: '第1问', score: 9 }] },
        b: { provider: '皮皮虾', model: 'kimi-k3.1-pro', score: 9, durationMs: 18400, studentAnswer: 'v = 12 m/s', comment: '好', scoringDetails: [{ label: '第1问', score: 9 }] }
      }
    }
  });

  browser = await launchBrowser({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  await page.goto(app.url);
  await page.locator('[data-tab=history]').click();
  await page.waitForFunction(() => document.querySelectorAll('#historyRows tr').length === 1);

  // 1. Metrics chip shows average duration
  const metricsText = await page.locator('#historyMetrics').innerText();
  assert.match(metricsText, /均耗时 19\.0s/);

  // 2. Expandable provider/model timing leaderboard renders exact stats
  const panel = page.locator('#historyModelTimings');
  assert.equal(await panel.isVisible(), true);
  assert.match(await panel.locator('summary').innerText(), /各供应商 \/ 模型耗时统计（共 2 个模型 · 单卷AI均耗时 18\.4s）/);
  await panel.locator('summary').click();
  const tableText = await panel.locator('table').innerText();
  assert.match(tableText, /千问 \/ deepseek-v4\.1-flash[\s\S]*8\.2s/);
  assert.match(tableText, /皮皮虾 \/ kimi-k3\.1-pro[\s\S]*18\.4s/);

  // 3. History row keeps 6 columns and displays duration badge in column 1
  assert.equal(await page.locator('#historyRows tr:first-child td').count(), 6);
  assert.match(await page.locator('#historyRows tr:first-child td:first-child .duration-badge').innerText(), /19\.0s/);

  // 4. Detail dialog shows summary duration, stage breakdown, and per-reviewer model duration
  await page.locator('#historyRows tr:first-child button').click();
  await page.waitForFunction(() => document.querySelector('#historyDialog')?.open);
  assert.equal(await page.locator('#historySummaryDuration').innerText(), '19.0s');
  const readableText = await page.locator('#historyReadable').innerText();
  assert.match(readableText, /整卷处理 19\.0s（取图 350ms · AI评分 18\.4s · 提交 250ms · 人工\/倒计时等待 5\.0s）/);
  assert.match(readableText, /千问 \/ deepseek-v4\.1-flash · 耗时 8\.2s/);
  assert.match(readableText, /皮皮虾 \/ kimi-k3\.1-pro · 耗时 18\.4s/);
});

test('cross-platform thinking budget caps (Qwen/DashScope, Gemini 3/4/2.5, GLM, OpenAI) and HTTP 400 capability downgrades', async t => {
  resetModelCapabilityCache();
  assert.deepEqual(THINKING_BUDGET_BY_EFFORT, { none: 0, minimal: 512, low: 1024, medium: 2048, high: 4096, xhigh: 8192 });

  const captured = [];
  let mode = 'ok';
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    captured.push({ url: req.url, body });
    res.setHeader('Content-Type', 'application/json');

    if (mode === 'reject_vendor_thinking' && ('enable_thinking' in body || 'thinking_budget' in body)) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { message: 'Extra inputs are not permitted: thinking_budget' } }));
      return;
    }
    if (mode === 'reject_minimal_value' && body.reasoning_effort === 'minimal') {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { message: "Invalid value for 'reasoning_effort': 'minimal'. Supported values are: 'low', 'medium', and 'high'." } }));
      return;
    }
    if (mode === 'reject_all_reasoning' && (body.reasoning_effort || body.generationConfig?.thinkingConfig)) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort / thinkingConfig is not supported' } }));
      return;
    }

    if (req.url.includes(':generateContent')) {
      res.end(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"score":8}' }] } }] }));
    } else if (req.url.endsWith('/responses')) {
      res.end(JSON.stringify({ status: 'completed', output_text: '{"score":8}' }));
    } else {
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"score":8}' } }] }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const port = server.address().port;
  const qianwenBase = `http://127.0.0.1:${port}/qianwen/v1`;
  const genericBase = `http://127.0.0.1:${port}/v1`;

  // 1. DashScope / Qianwen endpoint sends enable_thinking + thinking_budget for both qwen and deepseek models
  await requestModel({ protocol: 'chat', endpoint: qianwenBase, apiKey: 'k', reasoningEffort: 'low', stream: false }, 'deepseek-v4.1-flash', 'hi', []);
  assert.equal(captured.at(-1).body.reasoning_effort, 'low');
  assert.equal(captured.at(-1).body.enable_thinking, true);
  assert.equal(captured.at(-1).body.thinking_budget, 1024);

  await requestModel({ protocol: 'chat', endpoint: genericBase, apiKey: 'k', reasoningEffort: 'none', stream: false }, 'qwen3.8-flash', 'hi', []);
  assert.equal(captured.at(-1).body.enable_thinking, false);
  assert.equal(captured.at(-1).body.thinking_budget, undefined);

  // 2. GLM on generic endpoint with none sends thinking: { type: 'disabled' }
  await requestModel({ protocol: 'chat', endpoint: genericBase, apiKey: 'k', reasoningEffort: 'none', stream: false }, 'glm-5.3-flash', 'hi', []);
  assert.deepEqual(captured.at(-1).body.thinking, { type: 'disabled' });

  // 3. Gemini 3.8 uses thinkingLevel MINIMAL/LOW, Gemini 4 uses LOW, Gemini 2.5 uses thinkingBudget
  await requestModel({ protocol: 'gemini', endpoint: genericBase, apiKey: 'k', reasoningEffort: 'minimal' }, 'gemini-3.8-flash', 'hi', []);
  assert.deepEqual(captured.at(-1).body.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });

  await requestModel({ protocol: 'gemini', endpoint: genericBase, apiKey: 'k', reasoningEffort: 'minimal' }, 'gemini-4-carbon', 'hi', []);
  assert.deepEqual(captured.at(-1).body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });

  await requestModel({ protocol: 'gemini', endpoint: genericBase, apiKey: 'k', reasoningEffort: 'low' }, 'gemini-2.5-flash', 'hi', []);
  assert.deepEqual(captured.at(-1).body.generationConfig.thinkingConfig, { thinkingBudget: 1024 });

  // 4. Gateway rejecting thinking_budget falls back cleanly to standard reasoning_effort and caches capability
  mode = 'reject_vendor_thinking';
  captured.length = 0;
  await requestModel({ protocol: 'chat', endpoint: genericBase, apiKey: 'k', reasoningEffort: 'minimal', stream: false }, 'qwen-cn/qwen3.8-flash', 'hi', [], undefined, { remaining: 2 });
  assert.equal(captured.length, 2);
  assert.equal(captured[0].body.thinking_budget, 512);
  assert.equal(captured[1].body.thinking_budget, undefined);
  assert.equal(captured[1].body.reasoning_effort, 'minimal');

  // 5. Gateway rejecting 'minimal' value steps up to 'low' and caches the mapped level
  mode = 'reject_minimal_value';
  captured.length = 0;
  await requestModel({ protocol: 'chat', endpoint: genericBase, apiKey: 'k', reasoningEffort: 'minimal', stream: false }, 'strict-openai-m', 'hi', [], undefined, { remaining: 2 });
  assert.equal(captured.length, 2);
  assert.equal(captured[0].body.reasoning_effort, 'minimal');
  assert.equal(captured[1].body.reasoning_effort, 'low');

  // 6. Non-reasoning model rejecting reasoning_effort altogether strips it cleanly
  mode = 'reject_all_reasoning';
  captured.length = 0;
  await requestModel({ protocol: 'gemini', endpoint: genericBase, apiKey: 'k', reasoningEffort: 'low' }, 'gemini-non-thinking', 'hi', [], undefined, { remaining: 2 });
  assert.equal(captured.length, 2);
  assert.ok(captured[0].body.generationConfig.thinkingConfig);
  assert.equal(captured[1].body.generationConfig?.thinkingConfig, undefined);
});

test('dual review skips second in-place policy re-run when a slow reviewer exceeds threshold, deferring directly to arbitration', async t => {
  const calls = { primary: 0, secondary: 0, arbitration: 0 };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const model = JSON.parse(raw).model;
    calls[model] = (calls[model] || 0) + 1;
    res.setHeader('Content-Type', 'application/json');

    if (model === 'secondary') {
      await new Promise(r => setTimeout(r, 90));
      // Return a lenient-mode policy conflict (deducting for minor_brevity under lenient strictness)
      res.end(JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              gradingMode: 'lenient',
              score: 8,
              studentAnswer: 'x=2',
              comment: '过程跳步扣2分',
              subScores: [],
              scoringDetails: [{
                id: 'scoring-item-question-1',
                label: '第（1）问',
                score: 8,
                maxScore: 10,
                studentAnswer: 'x=2',
                reason: '过程简略跳步扣2分',
                deductions: [{ points: 2, category: 'minor_brevity', evidence: '跳步' }]
              }],
              recognition: { status: 'clear', coverageChecked: true, notes: [], issues: [] },
              gradingIssues: []
            })
          }
        }]
      }));
      return;
    }

    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(makeValidPayload(10, 'lenient')) } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const config = {
    workflowId: 'w',
    answer: 'x=2',
    rubric: '① 第（1）问：满分10分\n完整正确得10分。',
    scoring: { strictness: 'lenient', maxScore: 10, units: [] }
  };
  const settings = {
    requestBudget: 6,
    slowDualPolicyRetryThresholdMs: 60,
    providers: { p: { endpoint: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k' } },
    workflows: {
      w: {
        model: { provider: 'p', model: 'primary' },
        dualEval: {
          enabled: true,
          questionType: 'subjective',
          threshold: 2,
          secondary: { provider: 'p', model: 'secondary' },
          arbitration: { provider: 'p', model: 'arbitration' }
        }
      }
    }
  };

  const result = await grade(config, settings, []);
  // Secondary only ran ONCE (did NOT double its slow latency!) and handed off directly to arbitration
  assert.equal(calls.primary, 1);
  assert.equal(calls.secondary, 1);
  assert.equal(calls.arbitration, 1);
  assert.equal(result.score, 10);
  assert.equal(result.dualEval.result, 'arbitration');
  assert.equal(result.dualEval.b.policyVerification.status, 'deferred-to-arbitration');
});
