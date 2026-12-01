import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_REQUEST_TIMEOUT_MS = 240000;

async function retryDelay(ms, signal) {
  try { await delay(ms, undefined, { signal }); } catch (error) { signal?.throwIfAborted(); throw error; }
}

export function endpoint(provider) {
  const url = provider.endpoint.trim().replace(/\/+$/, '');
  if (provider.protocol === 'gemini') return url.replace(/\/models(?:\/[^/]+:generateContent)?$/, '');
  const tail = provider.protocol === 'responses' ? 'responses' : 'chat/completions';
  if (/\/(chat\/completions|responses)$/.test(url)) return url.replace(/\/(chat\/completions|responses)$/, '/'+tail);
  return `${url}${new URL(url).pathname.replace(/\/$/,'') ? '' : '/v1'}/${tail}`;
}
export function modelListEndpoint(provider) {
  if(provider.modelsEndpoint?.trim())return provider.modelsEndpoint.trim();
  const url=endpoint(provider);
  return provider.protocol==='gemini' ? url+'/models' : url.replace(/\/(chat\/completions|responses)$/, '/models');
}
export async function listModels(provider,signal) {
  const key=provider.apiKey || process.env[provider.apiKeyEnv || ''];
  if(!key)throw Error('请先保存接口密钥');
  const address=new URL(modelListEndpoint(provider)),found=[],seenPages=new Set();
  const combined=AbortSignal.any([signal || new AbortController().signal,AbortSignal.timeout(30000)]);
  for(let page=0;page<20;page++){
    const response=await fetch(address,{headers:provider.protocol==='gemini'?{'x-goog-api-key':key}:{Authorization:`Bearer ${key}`},signal:combined});
    if(!response.ok)throw Error(`模型目录请求失败（${response.status}）`);
    let value;try{value=await response.json();}catch{throw Error('模型目录接口返回的不是JSON');}
    if(value.error)throw Error(value.error.message || '模型目录服务返回错误');
    const rows=provider.protocol==='gemini'?value.models:Array.isArray(value)?value:value.data;
    if(!Array.isArray(rows))throw Error('模型目录响应格式无法识别，已保留原目录；可手动添加模型');
    found.push(...rows.map(m=>typeof m==='string'?m:provider.protocol==='gemini'?m.name?.replace(/^models\//,''):m.id).filter(id=>typeof id==='string'&&id.trim()).map(id=>id.trim()));
    if(provider.protocol!=='gemini'||!value.nextPageToken)return [...new Set(found)];
    if(seenPages.has(value.nextPageToken))throw Error('模型目录分页重复，已保留原目录');
    seenPages.add(value.nextPageToken);address.searchParams.set('pageToken',value.nextPageToken);
  }
  throw Error('模型目录分页过多，已保留原目录');
}
function imageData(value) {
  if (value.startsWith('data:')) return value;
  return `data:image/png;base64,${value}`;
}
const finiteNonNeg = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export function extractUsage(json, protocol = 'chat') {
  if (!json || typeof json !== 'object') return null;
  let inputTokens = null;
  let outputTokens = null;
  let totalTokens = null;
  let cachedTokens = null;
  let reasoningTokens = null;

  if (protocol === 'gemini') {
    const meta = json.usageMetadata;
    if (!meta || typeof meta !== 'object') return null;
    inputTokens = finiteNonNeg(meta.promptTokenCount);
    outputTokens = finiteNonNeg(meta.candidatesTokenCount);
    totalTokens = finiteNonNeg(meta.totalTokenCount);
    cachedTokens = finiteNonNeg(meta.cachedContentTokenCount);
    reasoningTokens = finiteNonNeg(meta.thoughtsTokenCount);
  } else if (protocol === 'responses') {
    const u = json.usage;
    if (!u || typeof u !== 'object') return null;
    inputTokens = finiteNonNeg(u.input_tokens);
    outputTokens = finiteNonNeg(u.output_tokens);
    totalTokens = finiteNonNeg(u.total_tokens);
    cachedTokens = finiteNonNeg(u.input_tokens_details?.cached_tokens);
    reasoningTokens = finiteNonNeg(u.output_tokens_details?.reasoning_tokens);
  } else {
    const u = json.usage;
    if (!u || typeof u !== 'object') return null;
    inputTokens = finiteNonNeg(u.prompt_tokens);
    outputTokens = finiteNonNeg(u.completion_tokens);
    totalTokens = finiteNonNeg(u.total_tokens);
    cachedTokens = finiteNonNeg(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens);
    reasoningTokens = finiteNonNeg(u.completion_tokens_details?.reasoning_tokens);
  }

  if ([inputTokens, outputTokens, totalTokens, cachedTokens, reasoningTokens].every(v => v === null)) return null;
  const input = inputTokens ?? 0;
  const output = outputTokens ?? 0;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: totalTokens ?? (input + output),
    cachedTokens: cachedTokens ?? 0,
    reasoningTokens: reasoningTokens ?? 0
  };
}

export function extractResponse(json, protocol) {
  if (json.error) throw Error(json.error.message || '模型服务返回错误');
  if (protocol === 'gemini') {
    const candidate = json.candidates?.[0];
    if(candidate?.finishReason==='MAX_TOKENS'){const error=Error('Gemini响应截断，结果不完整');error.code='OUTPUT_TRUNCATED';throw error;}
    if (candidate?.finishReason !== 'STOP') throw Error('Gemini结果未正常结束');
    return candidate.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('') || '';
  }
  if (protocol === 'responses') {
    if(json.incomplete_details?.reason==='max_output_tokens'){const error=Error('Responses响应截断，结果不完整');error.code='OUTPUT_TRUNCATED';throw error;}
    if (json.status !== 'completed' || json.incomplete_details) throw Error('Responses结果未完整结束');
    return json.output_text || (json.output || []).filter(o => o.type === 'message').flatMap(o => o.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('');
  }
  const choice = json.choices?.[0];
  if (choice?.finish_reason === 'length') {const error=Error('模型响应截断，结果不完整');error.code='OUTPUT_TRUNCATED';throw error;}
  if (choice?.finish_reason !== 'stop') throw Error('模型响应截断或未正常结束');
  const content = choice.message?.content;
  return typeof content === 'string' ? content : Array.isArray(content) ? content.map(c => c.text || '').join('') : '';
}

function parseSseEvents(rawText) {
  const events = [];
  let dataLines = [];
  const flush = () => {
    if (!dataLines.length) return;
    events.push(dataLines.join('\n'));
    dataLines = [];
  };
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    if (rawLine === '') { flush(); continue; }
    if (rawLine.startsWith(':')) continue;
    if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).replace(/^ /, ''));
  }
  flush();
  return events;
}

function parseSseStream(rawText, protocol) {
  const payloads = parseSseEvents(rawText);
  if (protocol === 'responses') {
    let sawDone = false, completedResponse = null, lastUsage = null, doneText = '';
    const deltaParts = [];
    for (const payload of payloads) {
      if (payload.trim() === '[DONE]') { sawDone = true; continue; }
      let evt;
      try { evt = JSON.parse(payload); } catch { continue; }
      if (evt?.type === 'error' || evt?.error) {
        throw Error(evt.error?.message || evt.message || (typeof evt.error === 'string' ? evt.error : '模型服务返回错误'));
      }
      if (evt?.type === 'response.failed') {
        throw Error(evt.response?.error?.message || 'Responses结果未完整结束');
      }
      if (evt?.type === 'response.incomplete' || evt?.response?.incomplete_details) {
        const reason = evt.response?.incomplete_details?.reason || evt.incomplete_details?.reason;
        if (reason === 'max_output_tokens') {
          const error = Error('Responses响应截断，结果不完整');
          error.code = 'OUTPUT_TRUNCATED';
          throw error;
        }
        throw Error('Responses结果未完整结束');
      }
      if (evt?.type === 'response.output_text.delta' && typeof evt.delta === 'string') deltaParts.push(evt.delta);
      else if (evt?.type === 'response.output_text.done' && typeof evt.text === 'string') doneText = evt.text;
      else if (evt?.type === 'response.completed' || evt?.status === 'completed') completedResponse = evt.response || evt;
      else if (evt?.usage) lastUsage = evt.usage;
    }
    if (completedResponse) {
      const extracted = extractResponse(completedResponse, 'responses');
      const text = extracted || deltaParts.join('') || doneText;
      const usage = extractUsage(completedResponse, 'responses') || (lastUsage ? extractUsage({ usage: lastUsage }, 'responses') : null);
      return { text, usage };
    }
    if (sawDone && (deltaParts.length || doneText)) {
      return { text: deltaParts.join('') || doneText, usage: lastUsage ? extractUsage({ usage: lastUsage }, 'responses') : null };
    }
    throw Error('Responses结果未完整结束');
  }

  let sawDone = false, finishReason = null, lastUsage = null;
  const contentParts = [];
  for (const payload of payloads) {
    if (payload.trim() === '[DONE]') { sawDone = true; continue; }
    let evt;
    try { evt = JSON.parse(payload); } catch { continue; }
    if (evt?.error) {
      throw Error(evt.error.message || (typeof evt.error === 'string' ? evt.error : '模型服务返回错误'));
    }
    if (evt?.usage) lastUsage = evt.usage;
    const choice = evt?.choices?.[0];
    if (choice) {
      const content = choice.delta?.content ?? choice.message?.content;
      if (typeof content === 'string') contentParts.push(content);
      else if (Array.isArray(content)) contentParts.push(content.map(c => c?.text || '').join(''));
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
  }
  if (finishReason === 'length') {
    const error = Error('模型响应截断，结果不完整');
    error.code = 'OUTPUT_TRUNCATED';
    throw error;
  }
  if (finishReason && finishReason !== 'stop') throw Error('模型响应截断或未正常结束');
  if (!finishReason && !sawDone) throw Error('模型响应截断或未正常结束');
  return { text: contentParts.join(''), usage: lastUsage ? extractUsage({ usage: lastUsage }, 'chat') : null };
}

export const THINKING_BUDGET_BY_EFFORT = Object.freeze({
  none: 0,
  minimal: 512,
  low: 1024,
  medium: 2048,
  high: 4096,
  xhigh: 8192
});

function isDashScopeOrQwenTarget(endpointUrl, model) {
  return /(?:qianwen|dashscope|aliyuncs)/iu.test(String(endpointUrl || ''))
    || /(?:^|\/)(?:cmaas-)?qwen/iu.test(String(model || ''));
}

function isZhipuGlmThinkingModel(endpointUrl, model) {
  if (isDashScopeOrQwenTarget(endpointUrl, model)) return false;
  return /(?:^|\/)(?:cmaas-)?glm-(?:4\.[5-9]|5)/iu.test(String(model || ''));
}

function buildGeminiThinkingConfig(model, effort) {
  const m = String(model || '');
  if (/gemini-2\.5/iu.test(m)) {
    return { thinkingBudget: THINKING_BUDGET_BY_EFFORT[effort] ?? 1024 };
  }
  const isGen4Plus = /gemini-(?:[4-9]|\d{2})/iu.test(m);
  const levelMap = {
    none: isGen4Plus ? 'LOW' : 'MINIMAL',
    minimal: isGen4Plus ? 'LOW' : 'MINIMAL',
    low: 'LOW',
    medium: 'MEDIUM',
    high: 'HIGH',
    xhigh: 'HIGH'
  };
  return { thinkingLevel: levelMap[effort] || 'LOW' };
}

function buildRequestBody({
  protocol,
  model,
  endpointUrl = '',
  prompt,
  urls,
  maxOutputTokens,
  reasoningEffort,
  useReasoningEffort = true,
  useVendorThinking = true,
  jsonMode,
  mergeSystemPrompt,
  temperature,
  stream = false
}) {
  const isStructured = Boolean(prompt && typeof prompt === 'object');
  const rawSystem = isStructured ? String(prompt.system || '') : '';
  const rawUser = isStructured ? String(prompt.user || '') : String(prompt ?? '');
  const useMerged = !isStructured || !rawSystem || mergeSystemPrompt;
  const userText = useMerged && rawSystem ? `${rawSystem}\n\n${rawUser}` : rawUser;
  const systemText = useMerged ? '' : rawSystem;
  const hasTemperature = Number.isFinite(temperature);

  if (protocol === 'gemini') {
    const imageParts = urls.map(u => {
      const m = u.match(/^data:([^;]+);base64,(.+)$/s);
      if (!m) throw Error('图片数据无效');
      return { inlineData: { mimeType: m[1], data: m[2] } };
    });
    const generationConfig = {
      ...(jsonMode === false ? {} : { responseMimeType: 'application/json' }),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(hasTemperature ? { temperature } : {}),
      ...(reasoningEffort && useReasoningEffort ? { thinkingConfig: buildGeminiThinkingConfig(model, reasoningEffort) } : {})
    };
    return {
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents: [{ role: 'user', parts: [{ text: userText }, ...imageParts] }],
      ...(Object.keys(generationConfig).length ? { generationConfig } : {})
    };
  }

  let body;
  if (protocol === 'responses') {
    body = {
      model,
      stream: Boolean(stream),
      ...(systemText ? { instructions: systemText } : {}),
      input: [{ role: 'user', content: [{ type: 'input_text', text: userText }, ...urls.map(u => ({ type: 'input_image', image_url: u }))] }]
    };
    if (jsonMode === true) body.text = { format: { type: 'json_object' } };
  } else {
    const messages = [];
    if (systemText) messages.push({ role: 'system', content: systemText });
    messages.push({ role: 'user', content: [{ type: 'text', text: userText }, ...urls.map(u => ({ type: 'image_url', image_url: { url: u } }))] });
    body = { model, stream: Boolean(stream), messages };
    if (jsonMode === true) body.response_format = { type: 'json_object' };
  }
  if (maxOutputTokens) body[protocol === 'responses' ? 'max_output_tokens' : 'max_tokens'] = maxOutputTokens;
  if (hasTemperature) body.temperature = temperature;
  if (reasoningEffort) {
    if (protocol === 'responses') {
      if (useReasoningEffort) body.reasoning = { effort: reasoningEffort };
    } else {
      if (useReasoningEffort) body.reasoning_effort = reasoningEffort;
      if (useVendorThinking) {
        if (isDashScopeOrQwenTarget(endpointUrl, model)) {
          if (reasoningEffort === 'none') {
            body.enable_thinking = false;
          } else if (Object.hasOwn(THINKING_BUDGET_BY_EFFORT, reasoningEffort)) {
            body.enable_thinking = true;
            body.thinking_budget = THINKING_BUDGET_BY_EFFORT[reasoningEffort];
          }
        } else if (isZhipuGlmThinkingModel(endpointUrl, model) && reasoningEffort === 'none') {
          body.thinking = { type: 'disabled' };
        }
      }
    }
  }
  return body;
}

const MAX_CAPABILITY_CACHE_SIZE = 500;
const capabilityCache = new Map();
const providerCooldown = new Map();

export const DEFAULT_RATE_LIMIT_BACKOFF_MS = [3000, 8000, 15000, 30000];
export const DEFAULT_SERVER_ERROR_BACKOFF_MS = [1000, 4000, 10000];

export function isLoopbackEndpoint(rawUrl) {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/iu.test(String(rawUrl || '').trim());
}

export function resetModelCapabilityCache() {
  capabilityCache.clear();
  providerCooldown.clear();
}

function capabilityKey(provider, model) {
  return `${provider.protocol || 'chat'}\0${endpoint(provider)}\0${model}`;
}

function providerCooldownKey(provider, apiKey) {
  if (provider.disableCooldownGate) return '';
  return `${endpoint(provider)}\0${apiKey || ''}`;
}

function getCooldownEntry(key) {
  let entry = providerCooldown.get(key);
  if (!entry) {
    if (providerCooldown.size >= MAX_CAPABILITY_CACHE_SIZE) {
      providerCooldown.delete(providerCooldown.keys().next().value);
    }
    entry = { blockedUntil: 0, nextSlotAt: 0 };
    providerCooldown.set(key, entry);
  }
  return entry;
}

function reserveRetryCooldownWaitMs(key, rawWaitMs, spacingMs = 0) {
  if (!key || !(rawWaitMs > 0)) return rawWaitMs;
  const now = Date.now();
  const entry = getCooldownEntry(key);
  entry.blockedUntil = Math.max(entry.blockedUntil, now + rawWaitMs);
  const sendAt = Math.max(entry.blockedUntil, entry.nextSlotAt);
  entry.nextSlotAt = sendAt + Math.max(0, spacingMs);
  return Math.max(50, sendAt - now);
}

function reserveActiveCooldownWaitMs(key, spacingMs = 0) {
  if (!key) return 0;
  const entry = providerCooldown.get(key);
  if (!entry) return 0;
  const now = Date.now();
  if (entry.blockedUntil <= now && entry.nextSlotAt <= now) {
    providerCooldown.delete(key);
    return 0;
  }
  const sendAt = Math.max(now, entry.blockedUntil, entry.nextSlotAt);
  entry.nextSlotAt = sendAt + Math.max(0, spacingMs);
  return Math.max(0, sendAt - now);
}

function remainingBlockedMs(key) {
  if (!key) return 0;
  const entry = providerCooldown.get(key);
  if (!entry) return 0;
  const delta = entry.blockedUntil - Date.now();
  return delta > 300 ? delta : 0;
}

function withBackoffJitter(baseMs, allowJitter) {
  if (!allowJitter || baseMs < 500) return baseMs;
  const maxJitter = Math.min(500, Math.floor(baseMs * 0.15));
  return baseMs + Math.floor(Math.random() * (maxJitter + 1));
}

function updateCapabilityCache(key, patch) {
  const existing = capabilityCache.get(key) || {};
  capabilityCache.delete(key);
  if (capabilityCache.size >= MAX_CAPABILITY_CACHE_SIZE) {
    capabilityCache.delete(capabilityCache.keys().next().value);
  }
  capabilityCache.set(key, { ...existing, ...patch });
}

export function parseRetryAfterMs(header, maxMs = 15000) {
  if (typeof header !== 'string' || !header.trim()) return null;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000);
    return Number.isFinite(ms) ? Math.min(maxMs, Math.max(50, ms)) : null;
  }
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return null;
  const delta = ts - Date.now();
  return Math.min(maxMs, Math.max(50, delta));
}

export function extractHttpErrorSummary(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const trimmed = text.trim();
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return '';
  let message = '';
  try {
    const parsed = JSON.parse(trimmed);
    const candidate = parsed?.error?.message || parsed?.error?.msg || parsed?.message || parsed?.msg || parsed?.detail || (typeof parsed?.error === 'string' ? parsed.error : '');
    if (typeof candidate === 'string') message = candidate;
  } catch {
    if (!trimmed.startsWith('<')) message = trimmed;
  }
  const sanitized = message
    .replace(/\s+/gu, ' ')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/giu, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, 'sk-[redacted]')
    .replace(/([?&](?:api_?key|key|token|secret)=)[^&\s"']+/giu, '$1[redacted]')
    .trim();
  if (!sanitized) return '';
  return sanitized.length > 180 ? `${sanitized.slice(0, 180)}…` : sanitized;
}

async function fetchTextWithIdleTimeout(url, init, outerSignal, idleMs) {
  const timeoutController = new AbortController();
  const combinedSignal = outerSignal
    ? AbortSignal.any([outerSignal, timeoutController.signal])
    : timeoutController.signal;
  const triggerTimeout = () => timeoutController.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  let timer = setTimeout(triggerTimeout, idleMs);
  const resetTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(triggerTimeout, idleMs);
  };
  try {
    const response = await fetch(url, { ...init, signal: combinedSignal });
    resetTimer();
    if (!response.body) return { response, text: '' };
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of response.body) {
      if (chunk?.length) resetTimer();
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
    return { response, text };
  } finally {
    clearTimeout(timer);
  }
}

function isQuotaExhaustedError(text) {
  return /企业总额度已全部用尽|额度已用尽|余额不足|insufficient[_\s-]*quota|exceeded your current quota|out of credits|credit balance is too low|\bbilling\b/iu.test(String(text || ''));
}

function isTransientStreamOrUpstreamError(error) {
  const message = String(error?.message || '');
  if (!message || isQuotaExhaustedError(message)) return false;
  if (/invalid[_\s-]*api[_\s-]*key|unauthorized|forbidden|authentication|permission|invalid.*model|model.*not.*found|does not exist|context.*length|maximum context|too many tokens|\b(?:401|403|404)\b/iu.test(message)) {
    return false;
  }
  return /upstream|http\/2|stream\s*(?:failed|error|closed|reset|aborted)|bad\s*gateway|gateway\s*timeout|overloaded|rate\s*limit|too\s*many\s*requests|try\s*again|temporarily\s*unavailable|service\s*unavailable|connection\s*(?:reset|closed|aborted)|socket\s*hang\s*up|internal\s*server\s*error|server\s*error|econnreset|epipe|etimedout|模型流式响应未正常结束|模型服务返回错误/iu.test(message);
}

export async function requestModel(provider, model, prompt, images, signal, budget = { remaining: 3 }) {
  const protocol = provider.protocol || 'chat';
  const apiKey = provider.apiKey || process.env[provider.apiKeyEnv || ''];
  if (!apiKey) throw Error('供应商接口密钥未配置');
  const urls = images.map(imageData);
  let url = endpoint(provider);
  const headers = { 'Content-Type': 'application/json' };
  if (protocol === 'gemini') {
    url = `${url}/models/${encodeURIComponent(model)}:generateContent`;
    headers['x-goog-api-key'] = apiKey;
  } else {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const hasStructuredSystem = Boolean(prompt && typeof prompt === 'object' && prompt.system);
  const capKey = provider.disableCapabilityCache ? '' : capabilityKey(provider, model);
  const cached = capKey ? capabilityCache.get(capKey) : undefined;
  const loopback = isLoopbackEndpoint(url);
  const cooldownKey = providerCooldownKey(provider, apiKey);
  const cooldownSpacingMs = Number.isFinite(provider.cooldownSpacingMs) ? provider.cooldownSpacingMs : (loopback ? 0 : 1200);
  const rateLimitBackoff = Array.isArray(provider.rateLimitBackoffMs) && provider.rateLimitBackoffMs.length
    ? provider.rateLimitBackoffMs
    : DEFAULT_RATE_LIMIT_BACKOFF_MS;
  const serverErrorBackoff = Array.isArray(provider.serverErrorBackoffMs) && provider.serverErrorBackoffMs.length
    ? provider.serverErrorBackoffMs
    : DEFAULT_SERVER_ERROR_BACKOFF_MS;
  const allowJitter = provider.disableBackoffJitter ? false : !loopback;
  let useJsonMode = cached?.jsonModeUnsupported ? false : (protocol === 'gemini' ? provider.jsonMode !== false : provider.jsonMode === true);
  let mergeSystem = !!provider.mergeSystemPrompt || !!cached?.systemUnsupported;
  let useStream = protocol !== 'gemini' && provider.stream !== false && !cached?.streamUnsupported;
  let upgraded = false;
  let downgradedJson = !!cached?.jsonModeUnsupported;
  let downgradedSystem = !!cached?.systemUnsupported;
  let downgradedStream = !!cached?.streamUnsupported;
  let useTemperature = Number.isFinite(provider.temperature) && !cached?.temperatureUnsupported;
  let activeReasoningEffort = cached?.downgradedEffort?.[provider.reasoningEffort] || provider.reasoningEffort;
  let useReasoningEffort = Boolean(activeReasoningEffort) && !cached?.reasoningUnsupported;
  let useVendorThinking = Boolean(activeReasoningEffort) && protocol === 'chat' && !cached?.vendorThinkingUnsupported;
  let downgradedVendorThinking = !!cached?.vendorThinkingUnsupported;
  let downgradedReasoning = !!cached?.reasoningUnsupported;
  let downgradedEffortLevel = Boolean(cached?.downgradedEffort?.[provider.reasoningEffort]);
  let rateLimitRetries = 0;
  let serverErrorRetries = 0;
  let retriedTransient = false;
  let retriedOpaque400 = false;
  let reservedCooldownSlot = false;

  for (let attempt = 0; attempt < 12; attempt++) {
    signal?.throwIfAborted();
    if (budget.remaining-- <= 0) throw Error('本份答卷模型请求预算用尽');
    if (reservedCooldownSlot) {
      reservedCooldownSlot = false;
      const extraWaitMs = remainingBlockedMs(cooldownKey);
      if (extraWaitMs > 0) await retryDelay(extraWaitMs, signal);
    } else {
      const gateWaitMs = reserveActiveCooldownWaitMs(cooldownKey, cooldownSpacingMs);
      if (gateWaitMs > 0) {
        budget.onProgress?.({ status: 'retrying', model, message: `同供应商接口限流冷却中，${gateWaitMs}ms后发送请求` });
        await retryDelay(gateWaitMs, signal);
      }
    }
    const body = buildRequestBody({
      protocol,
      model,
      endpointUrl: url,
      prompt,
      urls,
      maxOutputTokens: upgraded ? undefined : provider.maxOutputTokens,
      reasoningEffort: activeReasoningEffort,
      useReasoningEffort,
      useVendorThinking,
      jsonMode: useJsonMode,
      mergeSystemPrompt: mergeSystem,
      temperature: useTemperature ? provider.temperature : undefined,
      stream: useStream
    });
    const reqHeaders = useStream ? { ...headers, Accept: 'text/event-stream, application/json' } : headers;
    let response, text;
    budget.onProgress?.({status:attempt ? 'retrying':'requesting',model,attempt:attempt+1});
    try {
      ({ response, text } = await fetchTextWithIdleTimeout(
        url,
        { method: 'POST', headers: reqHeaders, body: JSON.stringify(body) },
        signal,
        provider.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS
      ));
    } catch (cause) {
      signal?.throwIfAborted();
      const code = cause?.cause?.code || cause?.code || '';
      const causeMessage = cause?.cause?.message || cause?.message || '';
      const temporary = cause?.name === 'TimeoutError'
        || ['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EAI_AGAIN','ENETUNREACH','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET','UND_ERR_BODY_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_CLOSED','EPIPE','ECONNABORTED','ERR_HTTP2_STREAM_ERROR','ERR_HTTP2_SESSION_ERROR'].includes(code)
        || /terminated|other side closed|socket hang up|stream.*(?:closed|failed|reset)/iu.test(causeMessage);
      if (temporary && cause?.name !== 'TimeoutError' && !retriedTransient && budget.remaining > 0) {
        retriedTransient = true;
        await retryDelay(700, signal); continue;
      }
      const reason = cause?.name === 'TimeoutError' || /TIMEOUT|TIMEDOUT/.test(code) ? '请求超时' : /CERT|TLS|SSL/.test(code) ? '证书或安全连接失败' : code === 'ENOTFOUND' ? '接口域名无法解析' : temporary ? '网络连接中断或接口暂时不可达' : '网络请求失败';
      const error = Error(`模型${model}：${reason}${temporary && attempt > 0 ? '，重试后仍失败' : ''}；已暂停，请检查网络或接口后重新开始。`);
      error.modelRequestFailure = { model, type: reason, code, attempts: attempt + 1 }; throw error;
    }
    if (!response.ok) {
      if (response.status === 429 && !isQuotaExhaustedError(text) && rateLimitRetries < rateLimitBackoff.length) {
        rateLimitRetries++;
        budget.remaining++;
        const retryAfter = parseRetryAfterMs(response.headers?.get?.('retry-after'), 60000);
        const rawWaitMs = retryAfter ?? withBackoffJitter(rateLimitBackoff[rateLimitRetries - 1], allowJitter);
        const waitMs = reserveRetryCooldownWaitMs(cooldownKey, rawWaitMs, retryAfter !== null && retryAfter <= 100 ? 0 : cooldownSpacingMs);
        reservedCooldownSlot = true;
        budget.onProgress?.({ status: 'retrying', model, message: `接口限流(429)，${waitMs}ms后重试（第${rateLimitRetries}/${rateLimitBackoff.length}次）` });
        await retryDelay(waitMs, signal);
        continue;
      }
      if (serverErrorRetries < serverErrorBackoff.length && response.status >= 500) {
        serverErrorRetries++;
        budget.remaining++;
        const retryAfter = parseRetryAfterMs(response.headers?.get?.('retry-after'), 60000);
        const rawWaitMs = retryAfter ?? withBackoffJitter(serverErrorBackoff[serverErrorRetries - 1], allowJitter);
        const waitMs = response.status === 503
          ? reserveRetryCooldownWaitMs(cooldownKey, rawWaitMs, retryAfter !== null && retryAfter <= 100 ? 0 : Math.min(cooldownSpacingMs, 800))
          : rawWaitMs;
        if (response.status === 503) reservedCooldownSlot = true;
        budget.onProgress?.({ status: 'retrying', model, message: `模型服务繁忙(${response.status})，${waitMs}ms后重试（第${serverErrorRetries}/${serverErrorBackoff.length}次）` });
        await retryDelay(waitMs, signal);
        continue;
      }
      if (response.status === 400 || response.status === 422) {
        if (useTemperature && /temperature/iu.test(text)) {
          useTemperature = false;
          budget.remaining++;
          if (capKey) updateCapabilityCache(capKey, { temperatureUnsupported: true });
          budget.onProgress?.({ status: 'retrying', model, message: '接口不支持自定义temperature，正在使用接口默认值重试' });
          continue;
        }
        const vendorThinkingSent = useVendorThinking && (isDashScopeOrQwenTarget(url, model) || (isZhipuGlmThinkingModel(url, model) && activeReasoningEffort === 'none'));
        if (vendorThinkingSent && !downgradedVendorThinking && /enable_thinking|thinking_budget|(?:unknown|extra|invalid|unsupported).*\bthinking\b|\bthinking\b.*(?:not\s+supported|invalid|unrecognized|extra)/iu.test(text)) {
          useVendorThinking = false;
          downgradedVendorThinking = true;
          budget.remaining++;
          if (capKey) updateCapabilityCache(capKey, { vendorThinkingUnsupported: true });
          budget.onProgress?.({ status: 'retrying', model, message: '接口不支持扩展思考预算字段，正在回退标准参数重试' });
          continue;
        }
        if (activeReasoningEffort && useReasoningEffort && !downgradedEffortLevel && ['none', 'minimal', 'xhigh'].includes(activeReasoningEffort) && /reasoning_effort|reasoning\.effort|thinking_level|thinkinglevel|\beffort\b/iu.test(text) && /invalid|unsupported|must\s+be|allowed|enum|supported\s+values|low|medium|high/iu.test(text) && !/unknown\s+(?:parameter|field)|unrecognized\s+field|extra\s+inputs|parameter.*not\s+supported/iu.test(text)) {
          const fallbackEffort = activeReasoningEffort === 'xhigh' ? 'high' : 'low';
          const prevEffort = provider.reasoningEffort;
          activeReasoningEffort = fallbackEffort;
          downgradedEffortLevel = true;
          budget.remaining++;
          if (capKey && prevEffort) {
            const existingMap = capabilityCache.get(capKey)?.downgradedEffort || {};
            updateCapabilityCache(capKey, { downgradedEffort: { ...existingMap, [prevEffort]: fallbackEffort } });
          }
          budget.onProgress?.({ status: 'retrying', model, message: `接口不支持思考档位(${prevEffort})，正在降级为${fallbackEffort}重试` });
          continue;
        }
        if (activeReasoningEffort && (useReasoningEffort || vendorThinkingSent) && !downgradedReasoning && /reasoning_effort|reasoning\.effort|thinking_config|thinkingconfig|thinking_level|thinkinglevel|thinking_budget|thinkingbudget|enable_thinking|\breasoning\b|\bthinking\b/iu.test(text)) {
          useReasoningEffort = false;
          useVendorThinking = false;
          downgradedReasoning = true;
          downgradedVendorThinking = true;
          budget.remaining++;
          if (capKey) updateCapabilityCache(capKey, { reasoningUnsupported: true, vendorThinkingUnsupported: true });
          budget.onProgress?.({ status: 'retrying', model, message: '接口不支持思考深度参数，正在使用模型默认思考重试' });
          continue;
        }
        const jsonRejected = useJsonMode && !downgradedJson && /response_format|json_object|text\.format|responsemimetype|structured|json mode|unsupported.*format|invalid.*format/iu.test(text);
        const systemRejected = hasStructuredSystem && !mergeSystem && !downgradedSystem && /\bsystem\b|systeminstruction|instructions|role.*not.*support|developer.*role|first message.*user/iu.test(text);
        const streamRejected = useStream && !downgradedStream && /\bstream\b|streaming/iu.test(text);
        if (jsonRejected || systemRejected || streamRejected) {
          if (jsonRejected) { useJsonMode = false; downgradedJson = true; }
          if (systemRejected) { mergeSystem = true; downgradedSystem = true; }
          if (streamRejected) { useStream = false; downgradedStream = true; }
          budget.remaining++;
          if (capKey) {
            updateCapabilityCache(capKey, {
              ...(jsonRejected ? { jsonModeUnsupported: true } : {}),
              ...(systemRejected ? { systemUnsupported: true } : {}),
              ...(streamRejected ? { streamUnsupported: true } : {})
            });
          }
          const reasons = [jsonRejected ? '接口不支持原生JSON格式' : '', systemRejected ? '接口不支持独立system提示' : '', streamRejected ? '接口不支持流式输出' : ''].filter(Boolean).join('、');
          budget.onProgress?.({ status: 'retrying', model, message: `${reasons}，正在自动兼容降级重试` });
          continue;
        }
        const opaqueParamRejected = !retriedOpaque400 &&
          !/model\s*not\s*found|unknown\s*model|does\s*not\s*exist|invalid[_\s-]*api[_\s-]*key|unauthorized|insufficient[_\s-]*quota/iu.test(text) &&
          /invalid\s+(?:request\s+)?param|bad\s+(?:request\s+)?param|illegal\s+param|unsupported\s+param|parameter.*invalid|upstream\s+400|InferHub/iu.test(text);
        if (opaqueParamRejected) {
          retriedOpaque400 = true;
          useTemperature = false;
          useJsonMode = false;
          useReasoningEffort = false;
          useVendorThinking = false;
          downgradedJson = true;
          downgradedReasoning = true;
          downgradedVendorThinking = true;
          if (hasStructuredSystem) { mergeSystem = true; downgradedSystem = true; }
          budget.remaining++;
          budget.onProgress?.({ status: 'retrying', model, message: '上游节点参数不兼容(400)，正在精简参数重试' });
          await retryDelay(300, signal);
          continue;
        }
      }
      const summary = extractHttpErrorSummary(text);
      throw Error(summary ? `模型服务HTTP ${response.status}：${summary}` : `模型服务HTTP ${response.status}`);
    }
    const contentType = response.headers?.get?.('content-type') || '';
    const trimmed = text.trim();
    const isSse = /text\/event-stream/i.test(contentType) || (!trimmed.startsWith('{') && !trimmed.startsWith('[') && /^(?:data:|event:)/m.test(trimmed));
    let result, usage, json;
    if (!isSse) {
      try { json = JSON.parse(text); } catch { throw Error('模型接口返回HTML或无效JSON'); }
    }
    try {
      if (isSse) {
        ({ text: result, usage } = parseSseStream(text, protocol));
      } else {
        result = extractResponse(json, protocol);
        usage = extractUsage(json, protocol);
      }
    } catch (error) {
      if (error.code === 'OUTPUT_TRUNCATED' && !upgraded && provider.maxOutputTokens && budget.remaining > 0) {
        upgraded = true;
        budget.onProgress?.({ status: 'retrying', model, message: '回答达到输出上限，正在使用接口默认额度重新评分' });
        continue;
      }
      if (serverErrorRetries < serverErrorBackoff.length && isTransientStreamOrUpstreamError(error)) {
        serverErrorRetries++;
        budget.remaining++;
        const fallbackToNonStream = isSse && serverErrorRetries >= 2 && useStream;
        if (fallbackToNonStream) useStream = false;
        const waitMs = withBackoffJitter(serverErrorBackoff[serverErrorRetries - 1], allowJitter);
        budget.onProgress?.({
          status: 'retrying',
          model,
          message: fallbackToNonStream ? '流式响应多次中断，正在切换非流式模式重试' : '模型上游响应异常，正在重试',
        });
        await retryDelay(waitMs, signal);
        continue;
      }
      throw error;
    }
    if (!result.trim()) throw Error('模型返回空正文');
    if (usage) budget.onUsage?.(usage);
    return result;
  }
  throw Error(`模型${model}：多次重试后仍未获得有效响应`);
}
