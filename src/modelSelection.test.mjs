import assert from 'node:assert/strict';
import { MODEL_STAGES, resolveBestModel } from './modelSelection.js';

const models = [
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', textGeneration: true, structuredJson: true, supportsThinking: true, supportsSearchGrounding: true, inputTokenLimit: 100000, outputTokenLimit: 8192, priority: 99, accessibility: 'failed-quota' },
  { id: 'gemini-3.6-flash', displayName: 'Gemini 3.6 Flash', textGeneration: true, structuredJson: true, supportsThinking: true, supportsSearchGrounding: true, inputTokenLimit: 100000, outputTokenLimit: 8192, priority: 80, historicalSupport: true },
  { id: 'gemini-flash-lite', displayName: 'Gemini Flash Lite', textGeneration: true, structuredJson: true, supportsThinking: true, supportsSearchGrounding: false, inputTokenLimit: 32000, outputTokenLimit: 8192, priority: 70 },
];

assert.equal(resolveBestModel({ stage: MODEL_STAGES.GENERATION, availableModels: models }).id, 'gemini-3.6-flash');
assert.equal(resolveBestModel({ stage: MODEL_STAGES.RESEARCH, availableModels: models }).id, 'gemini-3.6-flash');
assert.equal(resolveBestModel({ stage: MODEL_STAGES.RESEARCH, availableModels: models, manualModelId: 'gemini-flash-lite', modelMode: 'manual' }), null);
console.log('modelSelection resolver tests passed');
