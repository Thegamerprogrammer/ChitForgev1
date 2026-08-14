import assert from 'node:assert/strict';
import { callGemini, MODEL_SELECTION_MODES } from './gemini.js';
import { MODEL_STAGES } from './modelSelection.js';
import { startGeminiMissionTrace, getGeminiMissionTrace } from './geminiTrace.js';

const listedModels = [
  { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 100000, outputTokenLimit: 8192 },
  { name: 'models/gemini-3.6-flash', displayName: 'Gemini 3.6 Flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 100000, outputTokenLimit: 8192 },
  { name: 'models/gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 100000, outputTokenLimit: 8192 },
];

let requestedUrls = [];
globalThis.fetch = async (url) => {
  if (String(url).endsWith('/v1beta/models')) return new Response(JSON.stringify({ models: listedModels }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  requestedUrls.push(String(url));
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"pois":[]}' }] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

startGeminiMissionTrace('routing-test');
await callGemini('test-key', 'tiny', { modelMode: MODEL_SELECTION_MODES.MANUAL, manualModelId: 'gemini-3.6-flash', stage: MODEL_STAGES.GENERATION });
assert.match(requestedUrls.at(-1), /gemini-3\.6-flash:generateContent$/);
assert.equal(getGeminiMissionTrace().requests.at(-1).actualModelId, 'gemini-3.6-flash');

await callGemini('test-key', 'tiny', { modelMode: MODEL_SELECTION_MODES.MANUAL, manualModelId: 'gemini-3.5-flash-lite', stage: MODEL_STAGES.GENERATION });
assert.match(requestedUrls.at(-1), /gemini-3\.5-flash-lite:generateContent$/);
assert.equal(getGeminiMissionTrace().requests.at(-1).actualModelId, 'gemini-3.5-flash-lite');

requestedUrls = [];
globalThis.fetch = async (url) => {
  if (String(url).endsWith('/v1beta/models')) return new Response(JSON.stringify({ models: listedModels }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  requestedUrls.push(String(url));
  return new Response(JSON.stringify({ error: { code: 429, message: 'quota exceeded', status: 'RESOURCE_EXHAUSTED' } }), { status: 429, headers: { 'Content-Type': 'application/json' } });
};
await assert.rejects(() => callGemini('test-key', 'tiny', { modelMode: MODEL_SELECTION_MODES.MANUAL, manualModelId: 'gemini-3.6-flash', stage: MODEL_STAGES.GENERATION }), /quota|rate limit/i);
assert.equal(requestedUrls.length, 1, 'manual quota failure must not retry or fall back to 2.5 Pro');
assert.match(requestedUrls[0], /gemini-3\.6-flash:generateContent$/);
console.log('model routing tests passed');
