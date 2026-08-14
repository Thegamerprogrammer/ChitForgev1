import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPoiResearchIntelligence, buildQueryPlan, analyzeBackgroundGuide, runReview } from './researchPipeline.js';

const generationSource = readFileSync(new URL('./generation.js', import.meta.url), 'utf8');
const mainSource = readFileSync(new URL('./main.jsx', import.meta.url), 'utf8');

const researchIndex = generationSource.indexOf('await runResearch(');
const generationIndex = generationSource.indexOf('await callGemini(form.apiKey, prompt');
const reviewIndex = generationSource.indexOf('await runReview(');
assert.ok(researchIndex > -1, 'mission starts with an awaited research phase');
assert.ok(generationIndex > researchIndex, 'POI generation starts after research resolves');
assert.ok(reviewIndex > generationIndex, 'review starts after generation resolves');
for (const line of generationSource.split('\n')) {
  assert.equal(/Promise\.all|Promise\.allSettled|Promise\.race/.test(line) && /runResearch|callGemini|runReview|callFactCheck/.test(line), false, `Gemini stage call is not launched concurrently: ${line}`);
}
assert.match(mainSource, /missionInFlightRef\.current/, 'UI has a synchronous in-flight mission guard');
assert.match(mainSource, /if \(missionInFlightRef\.current\) return;/, 'one Generate action cannot double-start the same mission');
assert.match(mainSource, /researchModelSelection = missionModelSelection/);
assert.match(mainSource, /poiModelSelection = missionModelSelection/);
assert.match(mainSource, /reviewModelSelection = missionModelSelection/);

const intelligence = buildPoiResearchIntelligence({ agenda: 'Debt restructuring', portfolioCountry: 'Indonesia', countries: [{ name: 'France' }], sliders: { aggression: 80, controversy: 70, diplomacy: 40 }, poiTypes: ['LEGAL TRAP', 'VOTING CONTRADICTION'], extensiveLegalities: true });
assert.match(intelligence, /policy-vs-action contradictions/i);
assert.match(intelligence, /treaty\/legal obligations/i);
assert.match(intelligence, /voting records/i);
assert.match(intelligence, /Research for later POI generation, not final POI drafting/i);

const shallow = buildQueryPlan({ agenda: 'Debt', portfolioCountry: 'Indonesia', countries: [{ name: 'France' }], sliders: { controversy: 10, aggression: 10, diplomacy: 10 }, researchMode: 'STANDARD' });
const deep = buildQueryPlan({ agenda: 'Debt', portfolioCountry: 'Indonesia', countries: [{ name: 'France' }], sliders: { controversy: 80, aggression: 80, diplomacy: 10 }, researchMode: 'STANDARD' });
assert.ok(deep.some((task) => /controversy|accountability|contradiction/i.test(task.query)), 'research query plan reuses POI controversy/aggression needs');
assert.ok(deep.length >= shallow.length, 'deeper POI needs do not reduce research coverage');
assert.equal(/tools:\s*\[\{ googleSearch/.test(generationSource), false, 'POI generation/review source file does not independently configure Google Search');
assert.match(generationSource, /perCountryPoiCounts/, 'per-country POI counts remain independent inputs');
const localGuide = await analyzeBackgroundGuide({ notes: { guideText: 'Treaty debt voting implementation failure' } });
assert.equal(localGuide.keyIssues.length > 0, true, 'background guide can be handled locally without Gemini');
let geminiCalled = false;
globalThis.fetch = async () => { geminiCalled = true; throw new Error('unexpected network'); };
const localReview = await runReview({ modelId: 'gemini-test', sources: [{ url: 'https://example.test/source', title: 'Source', domain: 'example.test', verificationStatus: 'RETRIEVED', retrievedText: 'evidence text' }], pois: [{ target: 'France', poi: 'Question?' }], agenda: 'Debt' });
assert.equal(localReview.sources[0].verificationStatus, 'VERIFIED', 'source review can reuse existing evidence locally');
assert.equal(geminiCalled, false, 'optional source-review Gemini pass is disabled by default');
console.log('mission orchestration tests passed');
