import assert from 'node:assert/strict';
import { MODEL_SELECTION_MODES, MODEL_STAGES, resolveBestModel, resolveModelPool } from './modelSelection.js';

const models = [
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', textGeneration: true, structuredJson: true, supportsThinking: true, supportsSearchGrounding: true, inputTokenLimit: 100000, outputTokenLimit: 8192, priority: 99, accessibility: 'failed-quota' },
  { id: 'gemini-3.6-flash', displayName: 'Gemini 3.6 Flash', textGeneration: true, structuredJson: true, supportsThinking: true, supportsSearchGrounding: true, inputTokenLimit: 100000, outputTokenLimit: 8192, priority: 80, historicalSupport: true },
  { id: 'gemini-flash-lite', displayName: 'Gemini Flash Lite', textGeneration: true, structuredJson: true, supportsThinking: true, supportsSearchGrounding: false, inputTokenLimit: 32000, outputTokenLimit: 8192, priority: 70 },
];

const pool = resolveModelPool({ stage: MODEL_STAGES.GENERATION, availableModels: models });
assert.equal(pool.bestPossible.id, 'gemini-2.5-pro', 'best possible preserves original global ranking even when unusable');
assert.equal(pool.bestUsable.id, 'gemini-3.6-flash', 'best usable skips quota-failed candidate');
assert.deepEqual(pool.candidates.map((m) => m.id), ['gemini-3.6-flash', 'gemini-flash-lite']);
assert.equal(resolveBestModel({ stage: MODEL_STAGES.GENERATION, availableModels: models }).id, 'gemini-3.6-flash');
assert.equal(resolveBestModel({ stage: MODEL_STAGES.RESEARCH, availableModels: models }).id, 'gemini-3.6-flash');
assert.equal(resolveBestModel({ stage: MODEL_STAGES.RESEARCH, availableModels: models, manualModelId: 'gemini-flash-lite', modelMode: MODEL_SELECTION_MODES.MANUAL }), null);
assert.equal(resolveBestModel({ stage: MODEL_STAGES.GENERATION, availableModels: models, modelMode: MODEL_SELECTION_MODES.MANUAL }), null);
console.log('modelSelection resolver tests passed');
