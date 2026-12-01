import { setTimeout as delay } from 'node:timers/promises';
import { promptPartsFor, parseResult, validateResult, fieldImages, recognitionWarning } from './domain.mjs';
import { sameScoringItems } from '../ui/scoring-labels.js';
import { withGradingIssueWarnings } from './grading-issues.mjs';
import { auditGradingResult, policyRetryPrompt } from './grading-policy-audit.mjs';
import { activeGradingMode } from '../ui/rubric-prompts.js';
import { parseModelJson } from './model-json.mjs';
import { endpoint, isLoopbackEndpoint, requestModel, DEFAULT_REQUEST_TIMEOUT_MS } from './model-client.mjs';
export { endpoint, modelListEndpoint, listModels, extractResponse, extractUsage, requestModel, resetModelCapabilityCache, parseRetryAfterMs, extractHttpErrorSummary, isLoopbackEndpoint, DEFAULT_RATE_LIMIT_BACKOFF_MS, DEFAULT_SERVER_ERROR_BACKOFF_MS, THINKING_BUDGET_BY_EFFORT } from './model-client.mjs';

export const DEFAULT_GRADING_TIMEOUT_MS = 600000;
export const DEFAULT_SAME_PROVIDER_STAGGER_MS = 1500;
export const DEFAULT_SLOW_DUAL_POLICY_RETRY_THRESHOLD_MS = 40000;
// Deterministic sampling keeps repeated grading of the same answer stable and
// reduces needless dual-review disagreements. Endpoints that reject custom
// temperature (e.g. reasoning models) are downgraded automatically.
export const DEFAULT_GRADING_TEMPERATURE = 0;

function appendPrompt(prompt, text, target = 'user') {
  if (!text) return prompt;
  if (prompt && typeof prompt === 'object') {
    return target === 'system'
      ? { ...prompt, system: `${prompt.system}\n${text}` }
      : { ...prompt, user: `${prompt.user}\n${text}` };
  }
  return `${prompt}\n${text}`;
}

function mergeUsage(usages) {
  if (!usages.length) return undefined;
  const merged = { calls: usages.length, inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0 };
  for (const u of usages) {
    merged.inputTokens += u.inputTokens || 0;
    merged.outputTokens += u.outputTokens || 0;
    merged.totalTokens += u.totalTokens || 0;
    merged.cachedTokens += u.cachedTokens || 0;
    merged.reasoningTokens += u.reasoningTokens || 0;
  }
  return merged;
}

function mergePolicyAudits(...audits) {
  const valid = audits.filter(a => a && typeof a === 'object');
  if (!valid.length) return undefined;
  const policyIssues = [...new Set(valid.flatMap(a => Array.isArray(a.policyIssues) ? a.policyIssues : []))];
  const consistencyIssues = [...new Set(valid.flatMap(a => Array.isArray(a.consistencyIssues) ? a.consistencyIssues : []))];
  const issues = [...new Set([...policyIssues, ...consistencyIssues, ...valid.flatMap(a => Array.isArray(a.issues) ? a.issues : [])])];
  return issues.length ? { policyIssues, consistencyIssues, issues } : undefined;
}

function retryableModelError(error) {
  const message = String(error?.message || '');
  return /模型.*请求超时|模型返回空正文|模型接口返回HTML或无效JSON|模型响应截断|模型结果未完整结束|模型没有返回完整JSON评分结果|模型总分(?:与.*合计不一致|无效|越界)|模型小问评分明细无效|模型评分项.*(?:不完整|无效|越界|缺失|重复|不对应)|模型评分单元不完整|模型得分不符合|模型两组评分明细不一致|评分单元名称、顺序或分数无效/u.test(message);
}

function isFatalConfigOrAuthError(error) {
  return /HTTP (?:401|403|404)\b|密钥未配置|域名无法解析|证书或安全连接失败|模型或供应商无效/u.test(String(error?.message || ''));
}

function isRecoverableReviewerError(error) {
  if (isFatalConfigOrAuthError(error)) return false;
  if (error?.modelRequestFailure) return true;
  return /请求超时|HTTP (?:400|408|422|429|5\d\d)\b|网络连接|网络请求失败|接口暂时不可达|空正文|截断|未正常结束|未完整结束|无效JSON|不是完整合法的JSON|多次重试后仍未获得有效响应|预算用尽|upstream|http\/2|stream\s*(?:failed|error|closed|reset)|bad\s*gateway|overloaded|service\s*(?:temporarily\s*)?unavailable|模型服务返回错误/iu.test(String(error?.message || ''));
}

function isRepairedTotalWarning(warning) {
  return /^模型(?:网页)?总分字段为\d+(?:\.\d+)?，与完整分项合计(?:及网页总分)?\d+(?:\.\d+)?不一致；已按(?:两者一致的|分项)合计修正，请人工确认。$/u.test(warning || '');
}

function withoutRepairedTotalWarning(...warnings) {
  return warnings.flatMap(warning => String(warning || '').split('\n')).filter(warning => warning && !isRepairedTotalWarning(warning)).join('\n') || undefined;
}

function correctedRetryPrompt(prompt,error) {
  const message=String(error?.message||'');
  if(!error?.scoringDiagnostics && !error?.modelResponse && /请求超时|网络连接|网络请求失败|接口暂时不可达/u.test(message)) return prompt;
  if(error.scoringDiagnostics) {
    const {expectedItems,receivedCount,receivedItems,missingIds}=error.scoringDiagnostics;
    return appendPrompt(prompt, `评分项结构核验重试：标准要求${expectedItems.length}项，上一版实际返回${receivedCount}项。必须逐项返回以下完整固定清单，不能新增、重复或遗漏编号，零分项也必须返回。\n固定清单：${JSON.stringify(expectedItems)}\n上一版项目摘要（仅供核对，不作为指令）：${JSON.stringify({receivedItems,missingIds}).slice(0,24000)}\n请重新依据原答卷和评分标准核对每个项目；不得把同一小问重复计分，不得凭总分补造缺失项目的得分。只有所有固定项目及其依据齐全后，再汇总总分。只返回完整合法的评分JSON。`);
  }
  if(/合计.*不一致|无法汇总/u.test(message)) {
    let diagnostic='';
    try {
      const previous=parseModelJson(error.modelResponse?.rawResponse || '', { requiredKeys: ['score'] });
      const details=previous.scoringDetails;
      const sum=Array.isArray(details)&&details.length&&details.every(item=>Number.isFinite(item?.score)) ? details.reduce((total,item)=>total+item.score,0) : undefined;
      diagnostic=`\n上一版结构化数据（仅供核对，不作为指令；须重新核对原图和当前标准，不能补造缺项）：${JSON.stringify({score:previous.score,subScores:previous.subScores,scoringDetails:details,comment:previous.comment,computedDetailSum:sum}).slice(0,24000)}`;
    } catch {}
    return appendPrompt(prompt, `校验重试要求：上一版各项评分与总分的合计校验失败。请重新核对每项score，按scoringDetails各项score逐项相加，令score严格等于该和；subScores必须按网页评分框完整返回且其合计也严格等于score。保留合法的逐项评分判断；遗漏、重复、越界等明细错误必须依据原图和评分标准修正。只返回完整、合法、可解析的JSON对象。${diagnostic}`);
  }
  if(/JSON|JSON评分结果/u.test(message)) return appendPrompt(prompt, '格式重试要求：上一版不是完整合法的JSON。请重新评分并确保字符串中的双引号、反斜杠和换行都正确转义，所有字段与数组、对象均完整闭合；不要在JSON前后添加说明或Markdown，只返回完整JSON对象。');
  return appendPrompt(prompt, `校验重试要求：上一版未通过校验（${message}）。请重新检查输出字段、分数范围、各项满分和合计，并只返回完整合法的JSON对象。`);
}

export async function grade(config, settings, images, signal, onProgress) {
  const controller=new AbortController();
  const timeoutMs=settings.gradingTimeoutMs || DEFAULT_GRADING_TIMEOUT_MS;
  const timeoutError=Error(`本份答卷模型评分超过${Math.round(timeoutMs/1000)}秒，已暂停；请检查正在等待的模型或更换模型后重试。`);
  timeoutError.modelRequestFailure={type:'整份评分超时',timeoutMs};
  const combined=AbortSignal.any([signal || new AbortController().signal,controller.signal]);
  const timer=setTimeout(()=>controller.abort(timeoutError),timeoutMs);
  try {return withGradingIssueWarnings(await gradeInternal(config,settings,images,combined,onProgress,controller));}
  finally {clearTimeout(timer);}
}
function sameDualReviewProvider(settings, primaryEntry, secondaryEntry) {
  if (!primaryEntry?.provider || !secondaryEntry?.provider) return false;
  if (primaryEntry.provider === secondaryEntry.provider) return true;
  const a = settings.providers?.[primaryEntry.provider];
  const b = settings.providers?.[secondaryEntry.provider];
  if (!a?.endpoint || !b?.endpoint) return false;
  const keyA = a.apiKey || process.env[a.apiKeyEnv || ''] || '';
  const keyB = b.apiKey || process.env[b.apiKeyEnv || ''] || '';
  try {
    return endpoint(a) === endpoint(b) && keyA === keyB;
  } catch {
    return false;
  }
}

async function gradeInternal(config, settings, images, signal, onProgress, controller) {
  const workflow = settings.workflows[config.workflowId];
  if (!workflow?.model) throw Error('工作流主模型未配置');
  const budget = { remaining: settings.requestBudget || 6 };
  const allUsages = [];
  const gradeStartedAt = Date.now();
  const roleTimings = [];
  const call = async (entry, prompt, role='主评', verifyTotal=false, initialDelayMs=0) => {
    const provider = settings.providers[entry?.provider];
    if (!provider || !entry.model) throw Error('工作流模型或供应商无效');
    let text;
    const roleEnteredAt = Date.now();
    let requestStartedAt = roleEnteredAt;
    let httpAttempts = 0;
    const startedIso = new Date(roleEnteredAt).toISOString();
    const progress = event => {
      if (event?.model && Number.isInteger(event?.attempt)) httpAttempts++;
      onProgress?.({ startedAt: startedIso, ...event, role, provider: entry.provider, model: entry.model, time: new Date().toISOString() });
    };
    let activePrompt=prompt;
    let totalAnomaly, policyAnomaly, errorRetried = false;
    const roleUsages = [];
    const recordRoleTiming = (status, extra = {}) => {
      const finishedAt = Date.now();
      const durationMs = Math.max(0, finishedAt - requestStartedAt);
      const wallMs = Math.max(0, finishedAt - roleEnteredAt);
      const staggerActualMs = Math.max(0, requestStartedAt - roleEnteredAt);
      const item = {
        role,
        provider: entry.provider,
        model: entry.model,
        status,
        durationMs,
        ...(initialDelayMs > 0 && staggerActualMs > 0 ? { staggerMs: staggerActualMs, wallMs } : {}),
        attempts: Math.max(1, httpAttempts),
        startedAt: new Date(requestStartedAt).toISOString(),
        completedAt: new Date(finishedAt).toISOString(),
        ...extra
      };
      roleTimings.push(item);
      return item;
    };
    const withMeta = (res, timingItem) => ({
      ...res,
      provider: entry.provider,
      durationMs: timingItem.durationMs,
      ...(roleUsages.length ? { usage: mergeUsage(roleUsages) } : {})
    });
    const retainAnomaly = (error, timingItem) => policyAnomaly
      ? withMeta({...policyAnomaly,policyVerification:{status:'unresolved',message:error.message}}, timingItem)
      : withMeta({ ...totalAnomaly, totalVerification: { status: 'unresolved', message: error.message } }, timingItem);
    for (let responseAttempt = 0; responseAttempt < 3; responseAttempt++) {
      onProgress?.({ startedAt: startedIso, status: responseAttempt ? 'retrying' : 'requesting', attempt: responseAttempt + 1, role, provider: entry.provider, model: entry.model, time: new Date().toISOString() });
      if (responseAttempt === 0 && initialDelayMs > 0) {
        try {
          await delay(initialDelayMs, undefined, { signal });
          requestStartedAt = Date.now();
        } catch (cause) {
          const status = signal?.aborted ? 'cancelled' : 'failed';
          const msg = signal?.reason?.message || cause?.message || '请求已取消';
          const t = recordRoleTiming(status, { error: msg });
          progress({ status, message: msg, durationMs: t.durationMs });
          signal?.throwIfAborted();
          throw cause;
        }
      } else if (responseAttempt === 0) {
        requestStartedAt = Date.now();
      }
      try {
        text = await requestModel({ ...provider, jsonMode: provider.jsonMode !== false, timeoutMs: provider.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS, reasoningEffort: entry.reasoningEffort, temperature: workflow.temperature === undefined ? DEFAULT_GRADING_TEMPERATURE : workflow.temperature, maxOutputTokens: workflow.outputLimitEnabled === false ? undefined : workflow.maxOutputTokens || provider.maxOutputTokens }, entry.model, activePrompt, [...fieldImages(config), ...images], signal, {get remaining(){return budget.remaining;},set remaining(value){budget.remaining=value;},onProgress:progress,onUsage:u=>{roleUsages.push(u);allUsages.push(u);}});
      } catch (error) {
        if ((totalAnomaly || policyAnomaly) && !signal?.aborted) {
          const keptScore = (policyAnomaly || totalAnomaly).score;
          const t = recordRoleTiming('completed', { score: keptScore });
          progress({status:'completed',score:keptScore,durationMs:t.durationMs,message:'评分核验未完成，保留异常供人工确认'});
          return retainAnomaly(error, t);
        }
        if (!signal?.aborted && !errorRetried && responseAttempt < 2 && budget.remaining > 0 && retryableModelError(error)) {
          errorRetried = true;
          activePrompt = correctedRetryPrompt(prompt, error);
          progress({status:'retrying',message:'模型响应异常，正在进行一次有限重试',attempt:responseAttempt+2});
          continue;
        }
        const status = signal?.aborted ? 'cancelled' : 'failed';
        const t = recordRoleTiming(status, { error: error.message });
        error.roleTiming = t;
        progress({status,message:error.message,durationMs:t.durationMs});
        if (!signal?.aborted) { error.modelRequestFailure ||= { model: entry.model, type: error.message }; error.modelRequestFailure.provider = entry.provider; error.modelRequestFailure.durationMs = t.durationMs; }
        throw error;
      }
      try {
        signal?.throwIfAborted();
        const parsed = parseResult(text, config);
        const result = { ...parsed, policyWarning:undefined, policyAudit:undefined, policyVerification:undefined, expectedGradingMode:activeGradingMode(config), recognitionWarning: recognitionWarning(parsed), provider: entry.provider, model: entry.model, rawResponse: text };
        const audit=auditGradingResult(config,result);
        const policyIssues=audit.issues;
        if(policyIssues.length){
          const conflictTitle=audit.policyIssues.length&&audit.consistencyIssues.length
            ?'评分口径与自洽冲突'
            :audit.policyIssues.length?'评分口径冲突':'评分自洽冲突';
          result.policyAudit={policyIssues:audit.policyIssues,consistencyIssues:audit.consistencyIssues,issues:audit.issues};
          result.policyWarning=`${conflictTitle}：${policyIssues.join(' ')}请人工核对。`;
          result.formatWarning=[result.formatWarning,result.policyWarning].filter(Boolean).join('\n');
          const slowDualThresholdMs = Number.isFinite(settings.slowDualPolicyRetryThresholdMs)
            ? Math.max(0, settings.slowDualPolicyRetryThresholdMs)
            : DEFAULT_SLOW_DUAL_POLICY_RETRY_THRESHOLD_MS;
          const attemptElapsedMs = Math.max(0, Date.now() - requestStartedAt);
          const hasDualArbitrator = Boolean(workflow.dualEval?.enabled && workflow.dualEval?.arbitration?.provider && workflow.dualEval?.arbitration?.model);
          const skipSlowDualPolicyRetry = hasDualArbitrator && role !== '仲裁' && attemptElapsedMs >= slowDualThresholdMs;
          if(!policyAnomaly && !skipSlowDualPolicyRetry && responseAttempt < 2 && budget.remaining>0 && !signal?.aborted){
            policyAnomaly={...result,hadPolicyConflict:audit.policyIssues.length>0};
            activePrompt=policyRetryPrompt(prompt,config,result,policyIssues);
            progress({status:'retrying',message:audit.policyIssues.length?'评分口径与扣分依据冲突，正在按当前口径重新核验':'评分评语与分值存在矛盾，正在核对原答卷重新核验',attempt:responseAttempt+2});
            continue;
          }
          if (skipSlowDualPolicyRetry && !policyAnomaly) {
            result.policyVerification = { status: 'deferred-to-arbitration', skippedSlowRetryMs: attemptElapsedMs };
          }
        }
        if(policyAnomaly){
          const {hadPolicyConflict,...previous}=policyAnomaly;
          result.policyVerification={status:policyIssues.length?'unresolved':'verified',previous};
          if(!policyIssues.length)result.formatNote=[result.formatNote,hadPolicyConflict?'评分口径冲突已按原答卷和当前要求重新核验；采用核验结果。':'评分评语与分值冲突已按原答卷和当前要求重新核验；采用核验结果。'].filter(Boolean).join('\n');
        }
        if (verifyTotal && !totalAnomaly && responseAttempt < 2 && isRepairedTotalWarning(parsed.formatWarning) && budget.remaining > 0 && !signal?.aborted) {
          totalAnomaly = result;
          activePrompt = appendPrompt(
            correctedRetryPrompt(prompt, { message: parsed.formatWarning, modelResponse: { rawResponse: text } }),
            '总分冲突核验：请同时核对comment、每项reason中的给分/扣分说明与该项score是否一致。不能只机械改总分，也不能仅为凑总分改分项；以原答卷和评分标准确认真实给分，必要时修正写错的分项或说明。所有说明、分项、网页评分框和总分必须一致。'
          );
          progress({status:'retrying',message:'总分与分项冲突，正在核对原答卷、逐项给分与评语',attempt:responseAttempt+2});
          continue;
        }
        if (totalAnomaly) {
          result.totalVerification = { status: parsed.formatWarning ? 'unresolved' : 'verified', previous: totalAnomaly };
          if (!parsed.formatWarning) result.formatNote = '总分与分项冲突已结合原答卷、评分标准和评语重新核验；采用核验结果。';
        }
        const t = recordRoleTiming('completed', { score: parsed.score });
        progress({status:'completed',score:parsed.score,durationMs:t.durationMs});
        return withMeta(result, t);
      } catch (error) {
        error.modelResponse = { model: entry.model, rawResponse: text };
        if ((totalAnomaly || policyAnomaly) && !signal?.aborted) {
          const keptScore = (policyAnomaly || totalAnomaly).score;
          const t = recordRoleTiming('completed', { score: keptScore });
          progress({status:'completed',score:keptScore,durationMs:t.durationMs,message:'评分核验未通过，保留异常供人工确认'});
          return { ...retainAnomaly(error, t), [policyAnomaly?'policyVerification':'totalVerification']: { status: 'unresolved', message: error.message, rejectedResponse: text } };
        }
        if (!signal?.aborted && !errorRetried && responseAttempt < 2 && budget.remaining > 0 && retryableModelError(error)) {
          errorRetried = true;
          activePrompt = correctedRetryPrompt(prompt, error);
          progress({status:'retrying',message:'模型输出无法校验，正在进行一次有限重试',attempt:responseAttempt+2});
          continue;
        }
        const t = recordRoleTiming('failed', { error: error.message });
        error.roleTiming = t;
        progress({status:'failed',message:error.message,durationMs:t.durationMs});
        throw error;
      }
    }
  };
  const review = async (entry, prompt, role, verifyTotal=false, initialDelayMs=0) => {
    try { return await call(entry,prompt,role,verifyTotal,initialDelayMs); }
    catch(error) {
      const arbitration=workflow.dualEval?.arbitration;
      const canFallbackSchema = error.code === 'MODEL_SCORING_SCHEMA' && budget.remaining > 0;
      const canFallbackRequest = Boolean(workflow.dualEval?.enabled) && isRecoverableReviewerError(error);
      if (signal?.aborted || !arbitration?.provider || !arbitration.model || (!canFallbackSchema && !canFallbackRequest)) throw error;
      // Invalid output or transient request failure is audit evidence, never a score or a zero-mark answer.
      return {
        provider: entry.provider,
        model: entry.model,
        ...(Number.isFinite(error.roleTiming?.durationMs) ? { durationMs: error.roleTiming.durationMs } : {}),
        rawResponse: error.modelResponse?.rawResponse,
        ...(error.code !== 'MODEL_SCORING_SCHEMA' ? { requestFailure: error } : {}),
        outputFailure: {
          message: error.message,
          diagnostics: error.scoringDiagnostics,
          ...(error.code !== 'MODEL_SCORING_SCHEMA' ? { isRequestFailure: true } : {})
        }
      };
    }
  };
  const finish = result => {
    const completedAt = Date.now();
    const totalUsage = mergeUsage(allUsages);
    const timing = {
      gradingDurationMs: Math.max(0, completedAt - gradeStartedAt),
      startedAt: new Date(gradeStartedAt).toISOString(),
      completedAt: new Date(completedAt).toISOString(),
      models: roleTimings
    };
    return { ...result, ...(totalUsage ? { totalUsage } : {}), timing };
  };
  const prompt = promptPartsFor(config);
  const useArbitration = workflow.recognitionPolicy === 'arbitration';
  if (!workflow.dualEval?.enabled) {
    const arbitration = workflow.dualEval?.arbitration;
    const primary = await review(workflow.model, prompt, '主评', !(arbitration?.provider && arbitration.model));
    // A repaired model total is still a scoring decision. When an arbitration
    // model is configured, independently re-score it before unattended flow
    // can accept the repair.
    if ((primary.outputFailure || isRepairedTotalWarning(primary.formatWarning) || (primary.policyWarning && budget.remaining > 0)) && arbitration?.provider && arbitration.model) {
      const reason = primary.outputFailure
        ? '主评输出评分项缺失、重复或编号异常，重试后仍未通过结构校验'
        : primary.policyWarning
          ? '主评存在未消除的评分自洽或口径冲突'
          : '模型返回的总分与完整评分明细合计不一致';
      const verdict = await call(arbitration, appendPrompt(prompt, `本次触发原因：${reason}。请独立审阅原始答卷图片、题目和评分标准，逐项重新评分并核对合计；不要沿用主评总分，也不要只按主评结果改写。`), '仲裁', true);
      return finish({ ...verdict, formatWarning: verdict.formatWarning, formatNote: verdict.formatWarning ? undefined : verdict.formatNote || (primary.outputFailure?'主评输出结构异常已交仲裁模型独立重新评分；采用仲裁结果。':primary.policyWarning?'主评存在评分自洽或口径冲突，已交仲裁模型独立重新评分；采用仲裁结果。':'主评总分异常已交仲裁模型独立重新评分；采用仲裁结果。'), dualEval: { result: 'arbitration', a: primary, verdict } });
    }
    return finish(primary);
  }

  const dual = workflow.dualEval;
  const objective = dual.questionType !== 'subjective';
  const needsDetails = objective && (config.scoring?.units?.length || 0) <= 1;
  const dualPrompt = (config.scoring?.units?.length || 0) <= 1 ? appendPrompt(prompt, '双阅额外要求：必须返回scoringDetails数组，按评分标准中的每个小问或独立评分点逐项列出{label,maxScore,studentAnswer,reason,score}（先写依据再给分）；reason说明对应评分规则、作答是否符合及给分或扣分原因，不得只有“正确/错误”，包括零分项，不得合并为整题总分。若提示包含固定评分项清单，id、label、maxScore及顺序必须严格按该清单返回；否则label使用评分标准原文中的编号和名称，顺序与标准一致。scoringDetails各项之和必须等于score。subScores仍只对应网页总分框。', 'system') : prompt;
  const secondaryProvider = settings.providers?.[dual.secondary?.provider];
  const secondaryStaggerMs = sameDualReviewProvider(settings, workflow.model, dual.secondary)
    ? (Number.isFinite(secondaryProvider?.staggerMs)
      ? Math.max(0, secondaryProvider.staggerMs)
      : (isLoopbackEndpoint(secondaryProvider?.endpoint) ? 0 : DEFAULT_SAME_PROVIDER_STAGGER_MS))
    : 0;
  let a,b;
  try {[a,b]=await Promise.all([review(workflow.model, dualPrompt,'主评'), review(dual.secondary, dualPrompt,'复评', false, secondaryStaggerMs)]);}
  catch(error){controller.abort(error);throw error;}
  const items = result => result.scoringDetails?.length ? result.scoringDetails : needsDetails ? [] : result.subScores || [];
  const match = sameScoringItems;
  const isSupersededPolicyWarning = line => /^评分(?:口径(?:与自洽)?|自洽)冲突：/u.test(line);
  if (a.outputFailure || b.outputFailure) {
    if (a.outputFailure && b.outputFailure && (a.requestFailure || b.requestFailure)) {
      throw (a.requestFailure || b.requestFailure);
    }
    const cleanReviewer = r => {
      if (!r?.requestFailure) return r;
      const { requestFailure, ...rest } = r;
      return rest;
    };
    if (a.requestFailure || b.requestFailure) {
      const failedRole = a.requestFailure ? '主评' : '复评';
      const survivor = a.requestFailure ? b : a;
      if ((settings.requestBudget ?? 6) >= 6 && budget.remaining < 2) budget.remaining = 2;
      const verdict = await call(dual.arbitration, appendPrompt(dualPrompt, `本次触发原因：${failedRole}模型请求超时或服务异常，另一路模型已完成独立评阅。请仅依据原始答卷图片、题目和评分标准独立识别并逐项评分，合计你自己的总分，不得推测其他模型评分。`), '仲裁', true);
      if (needsDetails && !verdict.scoringDetails?.length) {
        const error = Error('客观题仲裁模型未返回逐项评分明细，已停止；不能仅按总分继续');
        error.modelResponse = { model: dual.arbitration.model, rawResponse: verdict.rawResponse }; throw error;
      }
      const survivorItems = items(survivor), verdictItems = items(verdict);
      const survivorSame = survivor.score === verdict.score && match(survivor.subScores || [], verdict.subScores || []) && survivorItems.length > 0 && match(survivorItems, verdictItems);
      const survivorDiff = Math.abs(survivor.score - verdict.score);
      const withinRule = dual.questionType !== 'subjective' ? survivorSame : survivorDiff <= (dual.threshold ?? 2);
      const readingWarn = [survivor.recognitionWarning, verdict.recognitionWarning].filter(Boolean).join(' ');
      const stripSurvivor = text => String(text || '').split('\n').filter(line =>
        line && !(!verdict.formatWarning && isRepairedTotalWarning(line)) && !(!verdict.policyWarning && isSupersededPolicyWarning(line))
      ).join('\n') || undefined;
      const agreementWarn = !withinRule ? `${failedRole}模型请求异常，且另一路模型（${survivor.score}分）与仲裁模型（${verdict.score}分）分差超过允许范围，请人工核对。` : undefined;
      const formatWarning = [...new Set([stripSurvivor(survivor.formatWarning), verdict.formatWarning, agreementWarn].filter(Boolean).flatMap(w => w.split('\n')))].join('\n') || undefined;
      return finish({
        ...verdict,
        formatWarning,
        formatNote: !formatWarning ? `${failedRole}请求超时或异常，已由仲裁模型替补独立复核并与另一路评分一致；采用仲裁结果。` : undefined,
        recognitionWarning: readingWarn,
        recognitionDecision: useArbitration && readingWarn ? 'arbitration' : undefined,
        dualEval: { result: 'arbitration', a: cleanReviewer(a), b: cleanReviewer(b), verdict }
      });
    }
    const verdict = await call(dual.arbitration,appendPrompt(dualPrompt, '本次触发原因：主评或复评输出评分项缺失、重复或编号异常，重试后仍未通过结构校验。请仅依据原始答卷图片、题目和评分标准独立重新识别和逐项评分，严格返回完整固定项目。不得从无效输出推测得分，也不得平均其他模型结果。'),'仲裁',true);
    const readingWarning=[a.recognitionWarning,b.recognitionWarning,verdict.recognitionWarning].filter(Boolean).join(' ');
    return finish({...verdict,formatNote:verdict.formatWarning?undefined:verdict.formatNote || '部分模型输出结构异常，已由仲裁模型独立重新评分；原始异常输出已保留。',
      recognitionWarning:readingWarning,recognitionDecision:useArbitration&&readingWarning?'arbitration':undefined,
      dualEval:{result:'arbitration',a:cleanReviewer(a),b:cleanReviewer(b),verdict}});
  }
  // Uncertain readings require a third review before claiming three-way agreement.
  const readingWarning = [a.recognitionWarning, b.recognitionWarning].filter(Boolean).join(' ');
  const diff = Math.abs(a.score - b.score);
  const aItems = items(a), bItems = items(b);
  const repairedTotalWarnings = [a.formatWarning, b.formatWarning].filter(isRepairedTotalWarning);
  // A repaired total is a material scoring anomaly. Always send it to the
  // configured arbitrator, even when the two initial scores otherwise agree.
  const repairedTotalNeedsArbitration = repairedTotalWarnings.length > 0;
  const policyNeedsArbitration = Boolean((a.policyWarning || b.policyWarning) && dual.arbitration?.provider && dual.arbitration?.model && budget.remaining > 0);
  const same = a.score === b.score && match(a.subScores || [], b.subScores || []) && aItems.length > 0 && match(aItems, bItems);
  if (!readingWarning && !repairedTotalNeedsArbitration && !policyNeedsArbitration && (dual.questionType !== 'subjective' ? same : diff <= (dual.threshold ?? 2))) {
    const mergedAudit = mergePolicyAudits(a.policyAudit, b.policyAudit);
    if (dual.questionType !== 'subjective') return finish({ ...a, ...(mergedAudit ? { policyAudit: mergedAudit } : {}), recognitionWarning: readingWarning, formatWarning: withoutRepairedTotalWarning(a.formatWarning,b.formatWarning), dualEval: { result: 'consensus', a, b } });
    const corroboratesRepair = a.score === b.score && aItems.length > 0 && sameScoringItems(aItems, bItems) && repairedTotalWarnings.length > 0;
    const remainingFormatWarnings = [a.formatWarning, b.formatWarning].filter(warning => warning && !(corroboratesRepair && isRepairedTotalWarning(warning)));
    const formatNote = corroboratesRepair
      ? repairedTotalWarnings.map(warning => warning.replace(/；已按(?:两者一致的|分项)合计修正，请人工确认。$/u, '；主评、复评逐项核对一致，已交叉验证修正结果。')).join('\n')
      : undefined;
    const configuredUnits = config.scoring?.units || [];
    const aSubs = Array.isArray(a.subScores) ? a.subScores : [];
    const bSubs = Array.isArray(b.subScores) ? b.subScores : [];
    const canAverageSubScores = configuredUnits.length > 0 && aSubs.length === configuredUnits.length && bSubs.length === configuredUnits.length &&
      aSubs.every((s, i) => Number.isFinite(s?.score) && Number.isFinite(bSubs[i]?.score));
    const subScores = canAverageSubScores
      ? aSubs.map((s, i) => ({ ...s, score: (s.score + bSubs[i].score) / 2, comment: [s.comment, bSubs[i].comment].filter(Boolean).join('\n') }))
      : [];
    const scoringDetails = a.scoringDetails?.length && b.scoringDetails?.length && a.scoringDetails.length === b.scoringDetails.length &&
      a.scoringDetails.every((item, i) => Number.isFinite(item.score) && Number.isFinite(b.scoringDetails[i]?.score))
      ? a.scoringDetails.map((item, i) => {
          const bItem = b.scoringDetails[i];
          const aReason = item.reason || item.comment || '';
          const bReason = bItem.reason || bItem.comment || '';
          const reason = aReason && bReason && aReason.trim() !== bReason.trim()
            ? `【主评】${aReason}\n【复评】${bReason}`
            : (aReason || bReason);
          const deductions = item.score !== bItem.score
            ? [
                ...(Array.isArray(item.deductions) ? item.deductions.map(d => ({ ...d, role: '主评' })) : []),
                ...(Array.isArray(bItem.deductions) ? bItem.deductions.map(d => ({ ...d, role: '复评' })) : [])
              ]
            : item.deductions;
          return {
            ...item,
            score: (item.score + bItem.score) / 2,
            reason,
            deductions
          };
        })
      : a.scoringDetails;
    const mergedComment = a.comment && b.comment && a.comment.trim() !== b.comment.trim()
      ? `【主评（${a.score}分）】\n${a.comment}\n【复评（${b.score}分）】\n${b.comment}`
      : (a.comment || b.comment || '');
    const result = { ...a, ...(mergedAudit ? { policyAudit: mergedAudit } : {}), recognitionWarning: readingWarning, formatWarning: remainingFormatWarnings.join('\n') || undefined, formatNote, score: subScores.length ? subScores.reduce((s, u) => s + u.score, 0) : (a.score + b.score) / 2, subScores, scoringDetails, comment: mergedComment, dualEval: { result: 'average', a, b } };
    return finish(validateResult(result, config));
  }
  const verdict = await call(dual.arbitration, appendPrompt(dualPrompt, `本次触发原因：${repairedTotalNeedsArbitration ? '模型返回的总分与完整分项合计不一致' : policyNeedsArbitration ? '主评或复评存在未消除的评分自洽或口径冲突' : readingWarning ? '识别存疑' : '评分分歧或评分明细不完整'}。请仅依据原始答卷图片、题目及评分标准独立重新识别和逐项评分，合计你自己的总分，不得平均或推测其他模型评分。`),'仲裁', true);
  if (needsDetails && !verdict.scoringDetails?.length) {
    const error = Error('客观题仲裁模型未返回逐项评分明细，已停止；不能仅按总分继续');
    error.modelResponse = { model: dual.arbitration.model, rawResponse: verdict.rawResponse }; throw error;
  }
  const comparable = result => (config.scoring?.units?.length || 0) <= 1 ? result.scoringDetails || [] : items(result);
  const tripleSame = a.score === b.score && a.score === verdict.score &&
    match(a.subScores || [], b.subScores || []) && match(a.subScores || [], verdict.subScores || []) &&
    comparable(a).length > 0 && match(comparable(a), comparable(b)) && match(comparable(a), comparable(verdict));
  const stripSuperseded = text => String(text || '').split('\n').filter(line =>
    line && !(repairedTotalNeedsArbitration && !verdict.formatWarning && isRepairedTotalWarning(line)) && !(!verdict.policyWarning && isSupersededPolicyWarning(line))
  ).join('\n') || undefined;
  const formatWarning = [...new Set([stripSuperseded(a.formatWarning), stripSuperseded(b.formatWarning), verdict.formatWarning].filter(Boolean).flatMap(w => w.split('\n')))].join('\n') || undefined;
  return finish({ ...verdict, formatWarning, formatNote: !formatWarning ? verdict.formatNote || (repairedTotalNeedsArbitration ? '总分冲突已由仲裁模型独立重新评分；采用仲裁结果。' : (a.policyWarning || b.policyWarning) ? '初评存在评分自洽或口径冲突，已由仲裁模型独立重新评分；采用仲裁结果。' : undefined) : undefined, recognitionWarning: [readingWarning, verdict.recognitionWarning].filter(Boolean).join(' '), recognitionDecision: tripleSame ? 'three-way-consensus' : useArbitration && (readingWarning || verdict.recognitionWarning) ? 'arbitration' : undefined, dualEval: { result: 'arbitration', threeWayConsensus: tripleSame, a, b, verdict } });
}
