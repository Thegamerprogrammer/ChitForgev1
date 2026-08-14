import { extractGeminiText } from './responseParser.js';
import { createRequestRecord, finishRequestRecord, requestSizeOf, classifyGeminiError, isModelQuarantined, getGeminiMissionTrace } from './geminiTrace.js';
import { CHITFORGE_RESPONSE_SCHEMA, FOLLOW_UP_RESPONSE_SCHEMA, FACT_CHECK_RESPONSE_SCHEMA, classifyDiscoveredModel, compatibleModels, rankModels, selectBest, MODEL_SELECTION_MODES, MODEL_STAGES, resolveBestModel, resolveModelPool, isRecoverableModelAccessError } from './modelSelection.js';

const API_VERSION = 'v1beta';
const BASE_URL = 'https://generativelanguage.googleapis.com';
const cache = new Map();

export class GeminiError extends Error {
  constructor(message, { category, status, reason, diagnostic, cause, fallbackLog, model, rawText } = {}) {
    super(message, { cause }); this.name = 'GeminiError'; this.category = category; this.status = status; this.reason = reason; this.diagnostic = diagnostic; this.fallbackLog = fallbackLog || []; this.model = model; this.rawText = rawText;
  }
}

const endpoint = (_key, id) => `${BASE_URL}/${API_VERSION}/models/${id}:generateContent`;
const listEndpoint = () => `${BASE_URL}/${API_VERSION}/models`;
const redact = (value) => value ? `${value.slice(0, 4)}…${value.slice(-4)}` : '';
const cacheKey = (apiKey) => redact(apiKey);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function retryDelay(attempt, res) {
  const retryAfter = res?.headers?.get?.('Retry-After');
  const parsed = Number(retryAfter);
  if (Number.isFinite(parsed) && parsed > 0) return Math.min(parsed * 1000, 30000);
  return Math.min(30000, 800 * (2 ** attempt)) + Math.round(Math.random() * 350);
}

function userMessageForStatus(status, reason) {
  if (status === 400 && /api[_ ]?key|key not valid|API_KEY_INVALID/i.test(reason || '')) return 'Your Gemini API key was rejected. Check the key and API access.';
  if (status === 401) return 'Invalid Gemini API key.';
  if (status === 403) return 'API access denied for this Gemini key.';
  if (status === 404) return 'The selected Gemini model is unavailable.';
  if (status === 429 && /quota|RESOURCE_EXHAUSTED|exceeded/i.test(reason || '')) return 'Gemini quota or rate limit was exhausted for the actual request model.';
  if (status === 429) return 'Gemini rate limit reached.';
  if (status === 500) return 'Gemini server error.';
  if (status === 503) return 'Gemini is temporarily unavailable.';
  return reason ? `Gemini request failed (${status}): ${reason}` : `Gemini request failed with HTTP ${status}.`;
}
async function parseErrorResponse(res) { try { const p = await res.json(); return [p.error?.message, p.error?.status, p.error?.details?.find?.((d) => d.reason)?.reason].filter(Boolean).join(' — ') || res.statusText; } catch { return (await res.text().catch(() => '')).slice(0, 240) || res.statusText; } }
function debugDiagnostic({ status, reason, category, model, trace }) { if (!import.meta.env?.DEV) return undefined; return [`GEMINI ERROR`, `MODEL: ${model || 'n/a'}`, `HTTP STATUS: ${status || 'n/a'}`, `FAILURE STAGE: ${category}`, `REASON: ${reason || 'n/a'}`, `TRACE: ${JSON.stringify(trace || getGeminiMissionTrace(), null, 2)}`].join('\n'); }

export async function discoverGeminiModels(apiKey, { force = false } = {}) {
  if (!apiKey?.trim()) throw new GeminiError('Missing Gemini API key. Enter your key and try again.', { category: 'missing-api-key' });
  const key = cacheKey(apiKey);
  if (!force && cache.has(key)) return cache.get(key);
  const res = await fetch(listEndpoint(), { headers: { 'x-goog-api-key': apiKey } });
  if (!res.ok) {
    const reason = await parseErrorResponse(res); const category = (res.status === 401 || res.status === 403 || /api[_ ]?key|key not valid|API_KEY_INVALID/i.test(reason)) ? 'invalid-api-key' : 'model-discovery';
    throw new GeminiError(category === 'invalid-api-key' ? 'Your Gemini API key was rejected. Check the key and API access.' : 'Could not retrieve Gemini model availability.', { category, status: res.status, reason, diagnostic: debugDiagnostic({ status: res.status, reason, category }) });
  }
  const payload = await res.json();
  const models = rankModels((payload.models || []).map((m) => classifyDiscoveredModel(m)));
  const result = { fetchedAt: Date.now(), all: models, compatible: compatibleModels(models) };
  cache.set(key, result);
  return result;
}

function buildBody(prompt, schema, model, { nativeJson = true, thinking, maxOutputTokens } = {}) {
  const generationConfig = { temperature: 0.25 };
  if (nativeJson) { generationConfig.responseMimeType = 'application/json'; generationConfig.responseSchema = schema; }
  generationConfig.maxOutputTokens = Math.min(model?.outputTokenLimit || 8192, maxOutputTokens || 4096);
  if (thinking && model?.supportsThinking) generationConfig.thinkingConfig = thinking;
  return { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig };
}

async function rawGenerate(apiKey, model, prompt, schema, { timeoutMs = 70000, nativeJson = true, thinking, stage = MODEL_STAGES.GENERATION, requestedModelId, resolvedModelId, maxOutputTokens, operation = 'generateContent' } = {}) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const body = buildBody(prompt, schema, model, { nativeJson, thinking, maxOutputTokens });
      const record = createRequestRecord({ stage, operation, requestedModelId, resolvedModelId, actualModelId: model.id, cache: 'MISS', attempt: attempt + 1, inputSize: requestSizeOf(prompt), maxOutputTokens: body.generationConfig.maxOutputTokens, usesSearchGrounding: false });
      res = await fetch(endpoint(apiKey, model.id), { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, signal: controller.signal, body: JSON.stringify(body) });
      if (res.ok) finishRequestRecord(record, { ok: true, status: res.status }); else finishRequestRecord(record, { ok: false, status: res.status, reason: await res.clone().text().catch(() => ''), failureCategory: classifyGeminiError({ status: res.status }, '') });
      if (res.ok || ![429, 500, 503].includes(res.status) || attempt === 3) break;
      if (res.status === 429) {
        const retryReason = await res.clone().text().catch(() => '');
        if (/quota|RESOURCE_EXHAUSTED|exceeded/i.test(retryReason)) break;
      }
      await sleep(retryDelay(attempt, res));
    }
    if (!res.ok) { const reason = await parseErrorResponse(res); const category = (res.status === 401 || /api[_ ]?key|key not valid|API_KEY_INVALID/i.test(reason)) ? 'invalid-api-key' : res.status === 403 ? 'model-unavailable' : res.status === 404 ? 'model-unavailable' : (res.status === 400 && /model|not found|not supported/i.test(reason)) ? 'invalid-model' : (res.status === 429 && /quota|RESOURCE_EXHAUSTED|exceeded/i.test(reason)) ? 'model-quota-exhausted' : [429, 500, 503].includes(res.status) ? 'transient-model-failure' : `http-${res.status}`; throw new GeminiError(userMessageForStatus(res.status, reason), { category, status: res.status, reason, model: model.displayName, diagnostic: debugDiagnostic({ status: res.status, reason, category, model: model.id }) }); }
    const data = await res.json();
    if (data.promptFeedback?.blockReason) throw new GeminiError(`Gemini blocked the request for safety reasons: ${data.promptFeedback.blockReason}.`, { category: 'safety-filter', reason: data.promptFeedback.blockReason, model: model.displayName });
    const text = extractGeminiText(data).trim();
    if (!text) throw new GeminiError('Gemini returned an empty response. Try generating again.', { category: 'empty-response', model: model.displayName, diagnostic: import.meta.env?.DEV ? `MODEL: ${model.displayName}\nHTTP STATUS: ${res.status}\nRAW RESPONSE LENGTH: ${JSON.stringify(data).length}\nEXTRACTED TEXT LENGTH: 0` : undefined });
    return text;
  } catch (error) { if (error instanceof GeminiError) throw error; if (error.name === 'AbortError') throw new GeminiError('Request timed out.', { category: 'timeout', cause: error, model: model.displayName }); throw new GeminiError('Could not reach Gemini.', { category: 'network', cause: error, model: model.displayName }); } finally { clearTimeout(timer); }
}

export async function refreshModelCapabilities(apiKey, { force = true } = {}) { return discoverGeminiModels(apiKey, { force }); }

export function pickModel(models, modelMode, manualModelId, stage = MODEL_STAGES.GENERATION, avoidModelIds = []) {
  const resolved = resolveBestModel({ stage, availableModels: models, modelMode, manualModelId, avoidModelIds });
  if (modelMode === MODEL_SELECTION_MODES.MANUAL) return resolved;
  return resolved || selectBest(models.filter((m) => !avoidModelIds.includes(m.id) && !isModelQuarantined(m.id)));
}

export async function callGemini(apiKey, prompt, { modelMode = MODEL_SELECTION_MODES.BEST, manualModelId, stage = MODEL_STAGES.GENERATION, schema = CHITFORGE_RESPONSE_SCHEMA, timeoutMs = 70000, thinking, onModelStatus, requestedModelId = manualModelId, maxOutputTokens, operation = 'generateContent' } = {}) {
  const discovered = await discoverGeminiModels(apiKey);
  const avoidModelIds = modelMode === MODEL_SELECTION_MODES.MANUAL ? [] : discovered.compatible.filter((m) => isModelQuarantined(m.id)).map((m) => m.id);
  const pool = resolveModelPool({ stage, availableModels: discovered.compatible, avoidModelIds });
  const ranked = modelMode === MODEL_SELECTION_MODES.MANUAL ? pool.candidates : pool.candidates.filter((m) => !isModelQuarantined(m.id));
  if (!ranked.length) throw new GeminiError('No Gemini text-generation models were returned for this API key. Refresh models or check Gemini API access.', { category: 'no-generation-models' });
  const selected = pickModel(ranked, modelMode, manualModelId, stage);
  if (!selected) throw new GeminiError(modelMode === MODEL_SELECTION_MODES.MANUAL ? `Selected Gemini model ${manualModelId} is not compatible with ${stage} or is not currently discovered for this API key.` : 'No compatible Gemini model is currently usable for this stage.', { category: 'model-unavailable', diagnostic: debugDiagnostic({ category: 'model-unavailable', model: manualModelId, trace: getGeminiMissionTrace() }) });
  const fallbackLog = [];
  const candidates = modelMode === MODEL_SELECTION_MODES.MANUAL ? [selected] : [selected, ...ranked.filter((m) => m.id !== selected.id)];
  for (const model of candidates) {
    onModelStatus?.({ model, mode: modelMode, fallbackLog });
    try {
      try { return { text: await rawGenerate(apiKey, model, prompt, schema, { timeoutMs, nativeJson: true, thinking, stage, requestedModelId, resolvedModelId: selected.id, maxOutputTokens, operation }), model, mode: modelMode, fallbackLog, usedNativeJson: true }; }
      catch (err) {
        if (err.category === 'http-400') { fallbackLog.push({ from: model.displayName, reason: 'structured-json-request-failed; retried plain JSON' }); return { text: await rawGenerate(apiKey, model, prompt, schema, { timeoutMs, nativeJson: false, thinking, stage, requestedModelId, resolvedModelId: selected.id, maxOutputTokens, operation: `${operation}:json-retry` }), model, mode: modelMode, fallbackLog, usedNativeJson: false }; }
        throw err;
      }
    } catch (err) {
      if (err.category === 'invalid-api-key') throw err;
      if (modelMode === MODEL_SELECTION_MODES.MANUAL || !isRecoverableModelAccessError(err)) throw err;
      fallbackLog.push({ from: model.displayName, reason: err.status || err.category });
    }
  }
  throw new GeminiError('Gemini could not produce a response with any currently available generation model.', { category: 'all-models-failed', fallbackLog });
}

export async function repairJsonWithGemini(apiKey, rawText, { modelSelection, schema = CHITFORGE_RESPONSE_SCHEMA } = {}) {
  const prompt = `Convert the following response into valid JSON matching the supplied schema. Do not change factual content. Do not add facts. Do not remove facts. Do not invent sources. Only repair structure and formatting. Return ONLY valid JSON.\n\nRAW RESPONSE:\n${rawText}`;
  return callGemini(apiKey, prompt, { ...(modelSelection || {}), schema, timeoutMs: 35000, operation: 'json-repair' });
}

export async function callFactCheck(apiKey, prompt, { modelSelection } = {}) {
  const manual = modelSelection?.modelMode === MODEL_SELECTION_MODES.MANUAL && modelSelection?.manualModelId;
  const response = await callGemini(apiKey, prompt, { modelMode: modelSelection?.modelMode || MODEL_SELECTION_MODES.BEST, manualModelId: modelSelection?.manualModelId, requestedModelId: manual ? modelSelection.manualModelId : undefined, stage: MODEL_STAGES.REVIEW, schema: FACT_CHECK_RESPONSE_SCHEMA, timeoutMs: 45000, maxOutputTokens: 1536, operation: 'fact-check' });
  return response;
}

export { CHITFORGE_RESPONSE_SCHEMA, FOLLOW_UP_RESPONSE_SCHEMA, FACT_CHECK_RESPONSE_SCHEMA, MODEL_SELECTION_MODES, MODEL_STAGES };
