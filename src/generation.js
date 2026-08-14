import { callGemini, callFactCheck, repairJsonWithGemini, GeminiError, CHITFORGE_RESPONSE_SCHEMA, FOLLOW_UP_RESPONSE_SCHEMA, discoverGeminiModels, pickModel, MODEL_STAGES } from './gemini.js';
import { runResearch, runReview, thinkingConfig } from './researchPipeline.js';
import { findDuplicatePoiIndexes } from './validation.js';
import { toInternalMission, validateInternalMission, extractJson } from './responseParser.js';
import { CLAIM_STATUSES, applyFactCheckToSources, evidenceLockSupportsPoi, validateSources } from './sourceValidation.js';
import { startGeminiMissionTrace, getGeminiMissionTrace, dedupeInFlight } from './geminiTrace.js';

export async function generateMission({ form, sliders, selectedTargets, targetingMode, includeFollowUp, poiCount, poiTypes = ['AUTO'], researchNotes = {}, perCountryPoiCounts = null, onProgress, modelSelection, researchModelSelection, reviewModelSelection, researchMode = 'STANDARD', researchThinking = 'AUTO', poiThinking = 'AUTO', reviewThinking = 'AUTO', extensiveLegalities = false }) {
  startGeminiMissionTrace('mission');
  onProgress?.({ stage: 'INITIALIZING', detail: 'Initializing ChitForge synthesis engine.', done: 0, total: poiCount });
  onProgress?.({ stage: 'READING AGENDA', detail: 'Reading committee, agenda and portfolio inputs.', done: 0, total: poiCount });
  const discovered = await discoverGeminiModels(form.apiKey);
  const researchModel = pickModel(discovered.compatible, researchModelSelection?.modelMode, researchModelSelection?.manualModelId, MODEL_STAGES.RESEARCH);
  const reviewModel = pickModel(discovered.compatible, reviewModelSelection?.modelMode, reviewModelSelection?.manualModelId, MODEL_STAGES.REVIEW);
  if (!researchModel) throw new GeminiError(`Selected Research AI model ${researchModelSelection?.manualModelId || 'automatic'} is not compatible or currently usable.`, { category: 'model-unavailable' });
  if (!reviewModel) throw new GeminiError(`Selected Review AI model ${reviewModelSelection?.manualModelId || 'automatic'} is not compatible or currently usable.`, { category: 'model-unavailable' });
  onProgress?.({ stage: 'PHASE 1 — RESEARCH', detail: 'Research phase started. Generation and review are waiting.', done: 0, total: 1 });
  const research = await runResearch({ apiKey: form.apiKey, modelId: researchModel?.id, agenda: form.agenda, portfolioCountry: form.portfolio, countries: selectedTargets, notes: researchNotes, researchMode, thinking: researchThinking, extensiveLegalities, sliders, poiTypes, onProgress });
  onProgress?.({ stage: 'PHASE 1 — RESEARCH COMPLETE', detail: 'Research packet and evidence lock complete. Starting POI generation.', done: 1, total: 1 });
  const batchSize = Math.min(25, poiCount);
  const prompt = buildMissionPrompt({ form, sliders, selectedTargets, targetingMode, includeFollowUp, poiCount: batchSize, poiTypes, researchNotes, perCountryPoiCounts, batchContext: poiCount > batchSize ? `Batch 1 requesting ${batchSize} of global cap ${poiCount}.` : '', research });
  onProgress?.({ stage: 'ANALYZING PORTFOLIO', detail: 'Analyzing portfolio foreign-policy interests.', done: 0, total: poiCount });
  onProgress?.({ stage: 'ANALYZING FOREIGN POLICY', detail: 'Mapping foreign-policy alignment and constraints.', done: 0, total: poiCount });
  onProgress?.({ stage: 'MAPPING TARGETS', detail: 'Mapping selected and global target opportunities.', done: 0, total: poiCount });
  onProgress?.({ stage: 'RESEARCHING EVIDENCE', detail: 'Requesting traceable source-backed evidence.', done: 0, total: poiCount });
  onProgress?.({ stage: 'ANALYZING LEGAL FRAMEWORKS', detail: 'Separating legal obligations from political commitments.', done: 0, total: poiCount });
  onProgress?.({ stage: 'PHASE 2 — POI GENERATION', detail: 'Generating POIs from completed research packet.', done: 0, total: poiCount });
  let response = await callGemini(form.apiKey, prompt, { ...modelSelection, stage: MODEL_STAGES.GENERATION, schema: CHITFORGE_RESPONSE_SCHEMA, thinking: thinkingConfig(poiThinking), maxOutputTokens: estimatePoiOutputTokens(batchSize, sliders.length), requestedModelId: modelSelection?.manualModelId, operation: 'poi-generation', onModelStatus: (status) => onProgress?.({ stage: 'GENERATING POIs', detail: `Using ${status.model.displayName} for ${status.mode}.`, done: 0, total: poiCount }) });
  let text = response.text;
  let mission = await recoverMission({ apiKey: form.apiKey, text, ctx: { form, sliders, includeFollowUp, poiCount, targetingMode, poiTypes, lengthInfo: lengthInfo(sliders.length) }, modelSelection, modelInfo: { primaryModel: response.model.displayName } });
  const duplicates = findDuplicatePoiIndexes(mission.chits);
  if (duplicates.length) {
    onProgress?.({ stage: 'GENERATING POIs', detail: `Replacing ${duplicates.length} duplicate POI(s)...`, done: mission.chits.length - duplicates.length, total: poiCount });
    mission = await replaceDuplicatePois({ form, sliders, includeFollowUp, mission, duplicates, poiCount, modelSelection });
  }
  while (mission.chits.length < poiCount) {
    const missing = poiCount - mission.chits.length;
    const nextBatch = Math.min(25, missing);
    onProgress?.({ stage: 'GENERATING POIs', detail: `Batching ${nextBatch} additional POI(s); ${mission.chits.length}/${poiCount} complete.`, done: mission.chits.length, total: poiCount });
    const before = mission.chits.length;
    mission = await generateMissingPois({ form, sliders, selectedTargets, targetingMode, includeFollowUp, mission, missing: nextBatch, poiCount, poiTypes, researchNotes, perCountryPoiCounts, modelSelection, research });
    const dupes = findDuplicatePoiIndexes(mission.chits);
    if (dupes.length) mission.chits = mission.chits.filter((_, index) => !dupes.includes(index));
    if (mission.chits.length <= before) break;
  }
  onProgress?.({ stage: 'PHASE 2 — POI GENERATION COMPLETE', detail: 'All POI generation batches finished. Starting review.', done: mission.chits.length, total: poiCount });
  onProgress?.({ stage: 'VALIDATING STRUCTURE', detail: `${mission.chits.length}/${poiCount} usable POIs normalized. Validating source structures...`, done: mission.chits.length, total: poiCount });
  mission.chits = await Promise.all(mission.chits.map(async (poi) => ({ ...poi, evidence: await validateSources(poi.evidence || []), evidenceLock: evidenceLockSupportsPoi(poi, research.evidenceLock) })));
  mission.chits = mission.chits.filter((poi) => poi.evidenceLock.supported);
  onProgress?.({ stage: 'CALCULATING PRESSURE', detail: 'Calculating local pressure, word count, line and speaking-time metrics.', done: mission.chits.length, total: poiCount });
  onProgress?.({ stage: 'REVIEWING POIs', detail: 'Review AI is verifying generated POIs against retrieved sources.', done: 0, total: mission.chits.length });
  const sourceReview = await runReview({ apiKey: form.apiKey, modelId: reviewModel?.id, sources: research.sources, pois: mission.chits, agenda: form.agenda, notes: researchNotes, research, thinking: reviewThinking, onProgress });
  mission = await runFactChecks({ mission, form, apiKey: form.apiKey, primaryModel: response.model, modelSelection: reviewModelSelection || modelSelection, onProgress, research });
  mission.chits = mission.chits.filter((poi) => poi.factCheck?.status !== 'FAILED').slice(0, poiCount);
  mission.research = { ...research, sources: sourceReview.sources };
  return { ...mission, modelInfo: { model: response.model, factCheckModel: mission.metadata.factCheckModel, mode: response.mode, fallbackLog: response.fallbackLog, trace: getGeminiMissionTrace() } };
}

export async function regenerateChit({ form, sliders, chit, existingChits, apiKey, includeFollowUp, onProgress, modelSelection }) {
  onProgress?.({ stage: 'GENERATING POIs', detail: `Regenerating POI for ${chit.target}...`, done: 0, total: 1 });
  const prompt = `Return STRICT JSON only, no markdown fences. Regenerate exactly 1 distinct ChitForge POI to replace the weak POI below. Use the same agenda, portfolio, target, slider profile, evidence standards, simple English, no ceremonial opening, and Markdown bold emphasis. Do not duplicate these existing POIs: ${JSON.stringify(existingChits.map((item) => item.poi))}.\nAGENDA: ${form.agenda}\nPORTFOLIO: ${form.portfolio}\nTARGET: ${chit.target}\nSLIDERS: ${JSON.stringify(sliders)}\nFOLLOW-UP: ${includeFollowUp ? 'GENERATE' : 'DO NOT GENERATE'}\nOLD CHIT: ${JSON.stringify(chit)}\nReturn schema {"research_summary":"...","portfolio_alignment":"...","targets":[{"country":"${chit.target}","pressure_points":[{"poi":"...","legal_foundation":"...","evidence":[{"claim":"...","source_name":"...","source_url":"..."}],"documented_contradiction":"...","tactical_impact":"...","classification":"...","follow_up":${includeFollowUp ? '"..."' : 'null'}}]}]}`;
  const response = await callGemini(apiKey, prompt, { ...modelSelection, stage: MODEL_STAGES.GENERATION, schema: CHITFORGE_RESPONSE_SCHEMA, operation: 'regenerate-poi' });
  const text = response.text;
  const mission = await recoverMission({ apiKey, text, ctx: { form, sliders, includeFollowUp, poiCount: 1, targetingMode: 'regenerate', lengthInfo: lengthInfo(sliders.length) }, modelSelection, modelInfo: { primaryModel: response.model.displayName } });
  return mission.chits[0] || chit;
}

export async function generateFollowUp({ form, sliders, chit, apiKey, onProgress, modelSelection }) {
  onProgress?.({ stage: 'GENERATING FOLLOW-UP', detail: `Generating optional follow-up for ${chit.target}...`, done: 0, total: 1 });
  const prompt = `Return STRICT JSON only, no markdown fences. Generate an optional follow-up for this MUN POI.\nAGENDA: ${form.agenda}\nPORTFOLIO: ${form.portfolio}\nSLIDERS: ${JSON.stringify(sliders)}\nEXISTING CHIT: ${JSON.stringify(chit)}\nReturn {"expectedEvasion":"...","question":"..."}. The follow-up must be short, direct, evidence-based, and must return to the original pressure point. Do not introduce unrelated issues, ceremonial openings, or new unsupported sources.`;
  const response = await callGemini(apiKey, prompt, { ...modelSelection, stage: MODEL_STAGES.GENERATION, schema: FOLLOW_UP_RESPONSE_SCHEMA, operation: 'follow-up' });
  const text = response.text;
  try {
    const parsed = extractJson(text);
    return { ...chit, followUp: { expectedEvasion: parsed.expectedEvasion || 'MANUAL VERIFICATION', question: parsed.question || 'What evidence addresses the original contradiction directly?' } };
  } catch (cause) {
    throw new GeminiError('Invalid JSON returned by Gemini while generating the follow-up. Try again.', { category: 'invalid-json', cause });
  }
}


async function recoverMission({ apiKey, text, ctx, modelSelection, modelInfo }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const mission = toInternalMission(text, ctx, modelInfo);
      const usable = mission.chits.length;
      if (usable > 0 || ctx.poiCount === 0) return mission;
      const problems = validateInternalMission(mission, { poiCount: ctx.poiCount, includeFollowUp: ctx.includeFollowUp });
      if (attempt === 2) throw new GeminiError(`Normalization failure: parsed=${mission.diagnostics?.parseSucceeded}; candidates=${mission.diagnostics?.candidatesFound}; normalized=${usable}; requested=${ctx.poiCount}. ${problems.slice(0, 3).join('; ')}`, { category: 'normalization', rawText: text });
      const repair = await repairJsonWithGemini(apiKey, text, { modelSelection, schema: CHITFORGE_RESPONSE_SCHEMA });
      text = repair.text;
    } catch (err) {
      if (attempt === 2) {
        if (err instanceof GeminiError) throw err;
        throw new GeminiError('Gemini returned usable content requiring normalization, but ChitForge could not safely recover it.', { category: 'format-recovery-failed', cause: err, rawText: text });
      }
      const repair = await repairJsonWithGemini(apiKey, text, { modelSelection, schema: CHITFORGE_RESPONSE_SCHEMA });
      text = repair.text;
    }
  }
  throw new GeminiError("Gemini returned a response that did not match ChitForge's required format.", { category: 'schema-failure' });
}

function compactRelevantSources(poi, research) {
  const urls = new Set((poi.evidence || []).map((e) => e.url || e.sourceUrl).filter(Boolean));
  const selected = (research?.sources || []).filter((s) => urls.has(s.url)).slice(0, 8);
  return (selected.length ? selected : (research?.sources || []).slice(0, 8)).map((s) => ({ id: s.id, url: s.url, title: s.title, relevantEvidence: (s.relevantEvidence || s.retrievedText || '').slice(0, 900), verificationStatus: s.verificationStatus, timeline: s.timeline }));
}
const factCheckCache = new Map();
function buildFactCheckPrompt({ form, poi, pass, research }) {
  const instruction = pass === 1 ? `You are ChitForge's factual verification engine. Independently verify every factual claim. Do not rewrite the POI. Classify each claim as verified, partially_verified, disputed, unverified, or false. Check dates, statistics, policies, resolutions, treaties, legal claims, institutional actions, financial claims and source relevance. Do not assume that a source proves a claim merely because it is listed.` : `Independently verify the factual and legal claims. Do not rely on another model's conclusion. Identify unsupported, exaggerated, misleading or incorrectly classified claims. Pay particular attention to legal terminology. Do not classify something as a legal violation unless the evidence actually supports that conclusion.`;
  return `${instruction}
Return ONLY valid JSON with overallStatus (VERIFIED|MANUAL_VERIFICATION|FAILED), confidence 0-100, claims[], legalAssessment, and classificationAssessment. Check whether each source actually supports its mapped claim and whether the POI classification is evidence-driven.
AGENDA: ${form.agenda}
PORTFOLIO: ${form.portfolio}
TARGET: ${poi.target}
POI: ${poi.poi}
LEGAL FOUNDATION: ${poi.legalFoundation}
CLASSIFICATION: ${poi.classification}
CLASSIFICATION REASON: ${poi.classificationReason}
EVIDENCE: ${JSON.stringify(poi.evidence)}
RETRIEVED SOURCE PACKET: ${JSON.stringify(compactRelevantSources(poi, research))}
DOCUMENTED ISSUE: ${poi.documentedIssue}
Perform claim-level verification. Each claim must be one of SUPPORTED, UNSUPPORTED, CONTRADICTED, DATE-INVALID, LEGALITY-UNCERTAIN, SOURCE-INSUFFICIENT, or DATE-UNCERTAIN. Verify citation existence, source support, verbatim wording, freeze-date validity (${research?.queryPlan?.[0]?.freezeDate || 'none'}), country relevance, and context. Unsupported POIs should be FAILED.`;
}


function normalizeClaimStatus(value) {
  const normalized = String(value || CLAIM_STATUSES.SOURCE_INSUFFICIENT).toUpperCase().replace(/[_ ]+/g, '-');
  if (Object.values(CLAIM_STATUSES).includes(normalized)) return normalized;
  if (/VERIFIED|PARTIALLY/.test(normalized)) return CLAIM_STATUSES.SUPPORTED;
  if (/FALSE|FAILED|UNSUPPORTED/.test(normalized)) return CLAIM_STATUSES.UNSUPPORTED;
  if (/DISPUT/.test(normalized)) return CLAIM_STATUSES.CONTRADICTED;
  if (/DATE/.test(normalized) && /UNCERTAIN/.test(normalized)) return CLAIM_STATUSES.DATE_UNCERTAIN;
  if (/DATE/.test(normalized)) return CLAIM_STATUSES.DATE_INVALID;
  if (/LEGAL/.test(normalized)) return CLAIM_STATUSES.LEGALITY_UNCERTAIN;
  return CLAIM_STATUSES.SOURCE_INSUFFICIENT;
}

function normalizeFactCheck(parsed) {
  const rawStatus = String(parsed.overallStatus || '').toUpperCase().replace(/_/g, ' ');
  const status = ['VERIFIED', 'MANUAL VERIFICATION', 'FAILED'].includes(rawStatus) ? rawStatus : 'MANUAL VERIFICATION';
  return { overallStatus: status, confidence: Number(parsed.confidence || 0), claims: Array.isArray(parsed.claims) ? parsed.claims.map((claim) => ({ ...claim, status: normalizeClaimStatus(claim.status) })) : [], legalAssessment: parsed.legalAssessment || { status: CLAIM_STATUSES.LEGALITY_UNCERTAIN, reason: 'No legal assessment returned.' }, classificationAssessment: parsed.classificationAssessment || { status: 'UNCERTAIN', reason: 'No classification assessment returned.' } };
}

function combineFactChecks(first, second) {
  if ([...first.claims, ...second.claims].some((claim) => [CLAIM_STATUSES.UNSUPPORTED, CLAIM_STATUSES.CONTRADICTED, CLAIM_STATUSES.DATE_INVALID].includes(claim.status))) return { status: 'FAILED', confidence: Math.round((first.confidence + second.confidence) / 2), claims: [...first.claims, ...second.claims], legalAssessment: first.legalAssessment, classificationAssessment: first.classificationAssessment };
  if (first.overallStatus === 'FAILED' && second.overallStatus === 'FAILED') return { status: 'FAILED', confidence: Math.round((first.confidence + second.confidence) / 2), claims: [...first.claims, ...second.claims], legalAssessment: first.legalAssessment, classificationAssessment: first.classificationAssessment };
  if (first.overallStatus === second.overallStatus && first.overallStatus === 'VERIFIED') return { status: 'VERIFIED', confidence: Math.round((first.confidence + second.confidence) / 2), claims: [...first.claims, ...second.claims], legalAssessment: first.legalAssessment, classificationAssessment: first.classificationAssessment };
  return { status: 'MANUAL VERIFICATION', confidence: Math.round((first.confidence + second.confidence) / 2), claims: [...first.claims, ...second.claims], legalAssessment: first.legalAssessment, classificationAssessment: first.classificationAssessment };
}

async function runFactChecks({ mission, form, apiKey, primaryModel, modelSelection, onProgress, research }) {
  const updated = []; let factCheckModel = '';
  for (let i = 0; i < mission.chits.length; i += 1) {
    const poi = mission.chits[i];
    onProgress?.({ stage: 'FACT CHECK PASS 1', detail: `Fact-check pass 1 for POI ${i + 1}/${mission.chits.length}.`, done: i, total: mission.chits.length });
    try {
      const prompt1 = buildFactCheckPrompt({ form, poi, pass: 1, research });
      const cacheKey1 = JSON.stringify({ model: modelSelection?.manualModelId || 'auto', poi: poi.poi, evidence: poi.evidence, pass: 1 });
      const first = factCheckCache.has(cacheKey1) ? factCheckCache.get(cacheKey1) : await dedupeInFlight(`factcheck:${cacheKey1}`, async () => { const value = await callFactCheck(apiKey, prompt1, { primaryModelId: primaryModel.id, modelSelection }); factCheckCache.set(cacheKey1, value); return value; });
      onProgress?.({ stage: 'FACT CHECK PASS 2', detail: `Fact-check pass 2 for POI ${i + 1}/${mission.chits.length}.`, done: i, total: mission.chits.length });
      const prompt2 = buildFactCheckPrompt({ form, poi, pass: 2, research });
      const cacheKey2 = JSON.stringify({ model: modelSelection?.manualModelId || 'auto', poi: poi.poi, evidence: poi.evidence, pass: 2 });
      const second = factCheckCache.has(cacheKey2) ? factCheckCache.get(cacheKey2) : await dedupeInFlight(`factcheck:${cacheKey2}`, async () => { const value = await callFactCheck(apiKey, prompt2, { primaryModelId: primaryModel.id, modelSelection }); factCheckCache.set(cacheKey2, value); return value; });
      factCheckModel = second.model.displayName;
      { const combined = combineFactChecks(normalizeFactCheck(extractJson(first.text)), normalizeFactCheck(extractJson(second.text))); updated.push({ ...poi, factCheck: combined, evidence: applyFactCheckToSources(poi.evidence || [], combined) }); }
    } catch {
      updated.push({ ...poi, factCheck: { status: 'MANUAL VERIFICATION', confidence: 0, claims: [], legalAssessment: { status: 'UNCERTAIN', reason: 'Fact-check unavailable; verify evidence manually.' }, classificationAssessment: { status: 'UNCERTAIN', reason: 'Classification could not be independently verified.' } } });
    }
  }
  mission.chits = updated;
  mission.targets = mission.targets.map((target) => ({ ...target, pois: updated.filter((poi) => poi.target === target.country) }));
  onProgress?.({ stage: 'FINALIZING CHITS', detail: 'Final verification states calculated and chits finalized.', done: mission.chits.length, total: mission.chits.length });
  mission.metadata.factCheckModel = factCheckModel || 'Unavailable';
  return mission;
}

function band(value, bands) { return bands.find(([max]) => value <= max)?.[1] || bands.at(-1)[1]; }
export function lengthInfo(length) { return band(length, [[10, { lines: '≈ 1 line', words: 'approximately 8–15 words', min: 8, max: 15 }], [25, { lines: '≈ 1–2 lines', words: 'approximately 15–25 words', min: 15, max: 25 }], [40, { lines: '≈ 2 lines', words: 'approximately 20–35 words', min: 20, max: 35 }], [55, { lines: '≈ 2–3 lines', words: 'approximately 30–45 words', min: 30, max: 45 }], [70, { lines: '≈ 3 lines', words: 'approximately 40–55 words', min: 40, max: 55 }], [85, { lines: '≈ 3–4 lines', words: 'approximately 50–70 words', min: 50, max: 70 }], [100, { lines: '≈ 4–5 lines', words: 'approximately 65–90 words', min: 65, max: 90 }]]); }
function aggressionInstruction(value) { return band(value, [[10, 'Use a calm, neutral question with minimal confrontation.'], [30, 'Use a mild challenge that asks for a clear policy explanation.'], [50, 'Use a firm challenge and clearly expose the relevant disagreement.'], [70, 'Use strong direct wording and pressure; ask how the delegation can justify the contradiction.'], [85, 'Use very aggressive but MUN-usable wording. Lead into the contradiction and give little room for vague answers.'], [100, 'Use maximum directness. Lead with the strongest verified contradiction, remove unnecessary diplomatic cushioning, end with a direct challenge, and do not soften the wording. Do not use insults or unsupported accusations.']]); }
function controversyInstruction(value) { return band(value, [[10, 'Use a normal policy disagreement only.'], [30, 'Use a minor documented inconsistency if available.'], [50, 'Use a clear policy contradiction tied to the agenda.'], [70, 'Use a serious documented contradiction, commitment gap, vote, dispute, or implementation failure.'], [85, 'Prioritize major verified controversies, commitment failures, policy-practice gaps, legal disputes, or financial inconsistencies.'], [100, 'Search for the strongest relevant VERIFIED pressure point available: broken commitments, conflicting statements, voting contradictions, legal disputes, implementation failures, or financial inconsistencies. Never manufacture or exaggerate controversy.']]); }
function diplomacyInstruction(value) { return band(value, [[10, 'Use blunt, direct wording. Do not add diplomatic cushioning.'], [30, 'Use very direct MUN wording with minimal restraint.'], [50, 'Use normal MUN language with moderate diplomatic restraint.'], [70, 'Use formal language while preserving pressure.'], [85, 'Use highly diplomatic polish without weakening the challenge.'], [100, 'Use maximum diplomatic polish, but preserve the same substantive pressure and direct question. High diplomacy does not reduce pressure.']]); }
export function buildMissionPrompt({ form, sliders, selectedTargets, targetingMode, includeFollowUp, poiCount, poiTypes = ['AUTO'], researchNotes = {}, perCountryPoiCounts = null, batchContext = '', research = null }) {
  const manualTargets = selectedTargets.map((c) => `${c.name} (${c.iso})`).join(', ') || 'NONE — target countries are optional; identify useful targets globally if target mode allows.';
  const info = lengthInfo(sliders.length);
  return `COMMITTEE:
${form.committee || 'Unspecified'}

AGENDA:
${form.agenda}

PORTFOLIO:
${form.portfolio}

TARGETS:
${manualTargets}

TARGET MODE:
${targetingMode === 'selected_only' ? 'SELECTED TARGETS ONLY' : 'SELECTED + GLOBAL RESEARCH'}

NUMBER OF POIs:
${poiCount}

AGGRESSION:
${sliders.aggression}/100

CONTROVERSY:
${sliders.controversy}/100

DIPLOMACY:
${sliders.diplomacy}/100

LENGTH:
${sliders.length}/100

TARGET WORD RANGE:
${info.words}

TARGET DISPLAY LENGTH:
${info.lines}

FOLLOW-UPS:
${includeFollowUp ? 'ON' : 'OFF'}

POI TYPE:
${poiTypes.join(', ')}

OPTIONAL POIs PER COUNTRY:
${perCountryPoiCounts ? JSON.stringify(perCountryPoiCounts) : 'EMPTY — per-country POI target disabled.'}

BATCHING CONTEXT:
${batchContext || 'Single bounded request under batch limit.'}

RESEARCH NOTES / LINKS / BACKGROUND GUIDE CONTEXT (UNVERIFIED LEADS ONLY):
Extra notes: ${researchNotes.extraNotes || 'NONE'}
Research links: ${researchNotes.links || 'NONE'}
Background guide file: ${researchNotes.guideName || 'NONE'}
Background guide text excerpt: ${(researchNotes.guideText || '').slice(0, 3000) || 'NONE'}
Freeze date: ${researchNotes.freezeDate || 'NONE'}

BACKGROUND BRIEF (UNVERIFIED GUIDE ANALYSIS):
${JSON.stringify(research?.backgroundBrief || null)}

EVIDENCE-BACKED RESEARCH BRIEF FROM RETRIEVED SOURCES:
${JSON.stringify(research?.researchBrief || null)}

EVIDENCE LOCK (only these source URLs and claim/event excerpts may support final POIs):
${JSON.stringify({ freezeDate: research?.evidenceLock?.freezeDate || researchNotes.freezeDate || '', sourceUrls: research?.evidenceLock?.sourceUrls || [], claims: (research?.evidenceLock?.claims || []).slice(0, 90).map((claim) => ({ id: claim.id, sourceUrl: claim.sourceUrl, eventDate: claim.eventDate, dateStatus: claim.dateStatus, claimText: claim.claimText?.slice(0, 700), sourceQuality: claim.sourceQuality })) })}

TRUSTED RETRIEVED SOURCE PACKET (only URLs in this packet may be cited):
${JSON.stringify((research?.sources || []).slice(0, 45).map((src) => ({ id: src.id, title: src.title, url: src.url, domain: src.domain, publicationDate: src.publicationDate, timeline: (src.timeline || []).slice(0, 6), searchQuery: src.searchQuery, relevantEvidence: (src.retrievedText || src.relevantEvidence || '').slice(0, 1400), verificationStatus: src.verificationStatus })))}

You are an expert competitive Model United Nations strategist. User notes, research links, and background guide text are leads only; independently verify factual claims before using them in POIs.

Analyze the represented country's actual foreign-policy interests in relation to the committee and agenda.

Research credible evidence and relevant international legal frameworks.

Generate concise, simple, hard-hitting POIs.

Do not begin with 'Distinguished delegate'.

Begin directly with the substantive question.

Aggression controls confrontation. ${aggressionInstruction(sliders.aggression)}

Controversy controls research depth and political discomfort. ${controversyInstruction(sliders.controversy)}

Diplomacy controls wording. ${diplomacyInstruction(sliders.diplomacy)}

Length controls actual word count. Stay approximately within ${info.words} and ${info.lines}. Do not add filler.

The ideal POI should expose a documented contradiction, obligation, commitment, policy failure or controversy that makes a clean evasive answer difficult.

Do not claim a question is literally impossible to answer.

Do not fabricate:
- allegations
- violations
- statistics
- resolutions
- treaties
- quotations
- sources
- scandals
- government positions

Distinguish allegations from established facts.

Distinguish legally binding obligations from non-binding political commitments.

Use simple but precise English.

Do not write an academic essay.

Do not use ceremonial openings.

Do not add filler.

Every factual statement must be supported by the EVIDENCE LOCK and a real source from the TRUSTED RETRIEVED SOURCE PACKET above. Do not output 'VERIFICATION REQUIRED' as a source. If a claim cannot be verified, mark it MANUAL VERIFICATION. Never fabricate citations. Never fabricate URLs. Never cite a URL that is absent from the evidence lock/trusted source packet. Never invent foreign-policy positions. Prefer official government, UN, treaty, IMF, World Bank and other primary sources. Use reputable external reporting where primary sources do not cover the issue.

For every factual claim used in a POI, provide a real, traceable source. Use the strongest available source. Prefer primary sources: UN documents, official government documents, treaties, court judgments, IMF, World Bank, WTO, OECD, official statistics, and official reports. For controversies and events that primary sources do not adequately cover, use reputable journalism such as Reuters, AP, Financial Times, Bloomberg, BBC, etc. Never fabricate a source. Never fabricate a URL. Never fabricate a publication date. Do not use 'VERIFICATION REQUIRED' as a source. If you cannot establish a claim with a credible source, mark the claim as requiring manual verification instead of inventing evidence.

Source objects must include sourceName, organization, publicationDate, url, claimSupported, sourceType, and confidence. sourceType must be one of PRIMARY, GOVERNMENT, UN, INTERNATIONAL_ORGANIZATION, COURT, NEWS, ACADEMIC, THINK_TANK, OTHER_CREDIBLE.

Distinguish BINDING LEGAL OBLIGATION, NON-BINDING RESOLUTION, POLITICAL COMMITMENT, POLICY GUIDANCE, CUSTOMARY INTERNATIONAL LAW, ALLEGED VIOLATION, POLICY CONTRADICTION, LEGAL CONCERN, and POTENTIAL LEGAL ISSUE. Never call something a LEGAL VIOLATION unless the cited legal framework actually supports that characterization.

POI TYPE instructions: AUTO lets ChitForge/Gemini choose the strongest legitimate category. If one or more types are selected, prioritize and distribute across those types only where evidence supports them. Classification must be evidence-driven, not chosen merely because it sounds aggressive. Include classificationReason explaining why the classification fits.

Type definitions: POLICY CONTRADICTION = stated policy conflicts with conduct/position/vote/commitment; LEGAL ERROR = legally incorrect claim or misinterpretation; LEGAL TRAP = actual legal obligation/framework; COMMITMENT CONTRADICTION = commitment conflicts with actions; EVIDENCE TRAP = documented fact/statistic/report/record; ACCOUNTABILITY = asks to explain documented action; FINANCIAL PRESSURE = debt/lending/financial flows/sanctions/tax/development finance; IMPLEMENTATION FAILURE = commitment implementation falls short; VOTING CONTRADICTION = vote conflicts with stated position; TREATY / OBLIGATION = treaty or formal obligation; HISTORICAL CONTRADICTION = previous position/action conflicts with current position; CONTROVERSY = documented controversy central to POI.

Target countries are optional. If targets are selected, prioritize them. If no countries are selected, perform global research and identify countries relevant to the agenda, portfolio interests, legal obligations, international commitments, policy contradictions, documented controversies, financial conduct, voting behavior, implementation failures, diplomatic disputes, economic relevance, and committee relevance. If target mode is SELECTED + GLOBAL RESEARCH, selected countries must not prevent broader portfolio-interest analysis.

Use authoritative legal sources where relevant: UN Charter, UNSC resolutions, UNGA resolutions, ICJ judgments, treaties, WTO agreements, IMF/World Bank documents, G20 Common Framework, Paris Club principles, Addis Ababa Action Agenda, official government sources, and official court records. Do NOT call every UNGA resolution legally binding. Use LEGAL VIOLATION only where justified; otherwise use LEGAL CONCERN or POLICY CONTRADICTION.

Use reputable external sources for documented controversies: Reuters, AP, Financial Times, Bloomberg, BBC, Al Jazeera, major established newspapers, credible investigative organizations, academic publications, and established research institutions. Avoid random blogs, unsourced sites, anonymous claims, social media as primary evidence, AI-generated sources, and Wikipedia as primary evidence.

Generate at most ${poiCount} distinct POIs in this batch. Never exceed this batch request or the global cap. Respect optional per-country POI quotas as independent country-specific generation objectives where evidence allows; do not treat them as caps derived from or reduced by the global POI target. No duplicates. Each POI should preferably attack a different contradiction, commitment, legal issue, evidence point, implementation failure, policy issue, or financial issue.

Important concepts may be emphasized with Markdown-style bold markers around short phrases only.

If FOLLOW-UPS is OFF, set followUp to null for every POI. If ON, generate one concise follow-up that anticipates an evasive answer and presses the same issue from another angle.

Return ONLY the requested structured response.
Do not include introductory prose.
Do not use Markdown code fences.
Use valid JSON.
Use double quotes.
Do not use comments.
Do not use trailing commas.
Use null for optional values.
Follow the provided schema.

Required JSON shape:
{"pois":[{"target":"","question":"","legalFoundation":"","evidence":[{"sourceName":"","organization":"","publicationDate":"","url":"","claimSupported":"","sourceType":"PRIMARY","confidence":0}],"documentedIssue":"","classification":"","classificationReason":"","tacticalImpact":"","followUp":null}]}`;
}

async function generateMissingPois({ form, sliders, selectedTargets, targetingMode, includeFollowUp, mission, missing, poiCount, poiTypes = ['AUTO'], researchNotes = {}, perCountryPoiCounts = null, modelSelection, research }) {
  const prompt = buildMissionPrompt({ form, sliders, selectedTargets, targetingMode, includeFollowUp, poiCount: missing, poiTypes, researchNotes, perCountryPoiCounts, batchContext: `Additional batch requesting ${missing}; global cap remains ${poiCount}.`, research }) + `\n\nAlready generated POIs to avoid duplicating: ${JSON.stringify(mission.chits.map((chit) => chit.poi))}. Generate exactly ${missing} additional distinct replacement POI chits only.`;
  const response = await callGemini(form.apiKey, prompt, { ...modelSelection, stage: MODEL_STAGES.GENERATION, schema: CHITFORGE_RESPONSE_SCHEMA, operation: 'missing-poi-batch' });
  const text = response.text;
  const extra = await recoverMission({ apiKey: form.apiKey, text, ctx: { form, sliders, includeFollowUp, poiCount: missing, targetingMode, poiTypes, lengthInfo: lengthInfo(sliders.length) }, modelSelection, modelInfo: { primaryModel: response.model.displayName } });
  return { ...mission, chits: [...mission.chits, ...extra.chits].slice(0, poiCount), recommendedTargets: [...(mission.recommendedTargets || []), ...(extra.recommendedTargets || [])] };
}

async function replaceDuplicatePois({ form, sliders, includeFollowUp, mission, duplicates, poiCount, modelSelection }) {
  const keep = mission.chits.filter((_, index) => !duplicates.includes(index));
  const prompt = `Return STRICT JSON only, no markdown fences. Generate exactly ${duplicates.length} distinct replacement POI chits. Do not duplicate these POIs: ${JSON.stringify(keep.map((chit) => chit.poi))}. Agenda: ${form.agenda}. Portfolio: ${form.portfolio}. Sliders: ${JSON.stringify(sliders)}. Follow-up: ${includeFollowUp ? 'GENERATE' : 'DO NOT GENERATE'}. Use the same ChitForge schema with targets[].pressure_points[].`;
  const response = await callGemini(form.apiKey, prompt, { ...modelSelection, stage: MODEL_STAGES.GENERATION, schema: CHITFORGE_RESPONSE_SCHEMA, operation: 'duplicate-replacement' });
  const text = response.text;
  const replacement = await recoverMission({ apiKey: form.apiKey, text, ctx: { form, sliders, includeFollowUp, poiCount: duplicates.length, targetingMode: 'replacement', lengthInfo: lengthInfo(sliders.length) }, modelSelection, modelInfo: { primaryModel: response.model.displayName } });
  return { ...mission, chits: [...keep, ...replacement.chits].slice(0, poiCount) };
}

function estimatePoiOutputTokens(count, lengthSlider = 50) { return Math.min(8192, Math.max(1024, count * (220 + Math.round((lengthSlider || 0) * 3)))); }
