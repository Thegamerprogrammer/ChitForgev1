import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { annotateSourceTimeline, buildEvidenceLock, domainFromUrl } from './sourceValidation.js';
import { createRequestRecord, finishRequestRecord, requestSizeOf, classifyGeminiError, dedupeInFlight } from './geminiTrace.js';

export const REVIEW_STATUSES = ['VERIFIED', 'REPORTED', 'DISPUTED', 'UNSUPPORTED', 'UNAVAILABLE'];
export const BACKGROUND_BRIEF_SCHEMA = { type: 'object', properties: { agendaSummary: { type: 'string' }, keyIssues: { type: 'array', items: { type: 'string' } }, keyActors: { type: 'array', items: { type: 'string' } }, keyCountries: { type: 'array', items: { type: 'string' } }, importantEvents: { type: 'array', items: { type: 'string' } }, legalTopics: { type: 'array', items: { type: 'string' } }, economicTopics: { type: 'array', items: { type: 'string' } }, politicalTopics: { type: 'array', items: { type: 'string' } }, terminology: { type: 'array', items: { type: 'string' } }, claimsToVerify: { type: 'array', items: { type: 'string' } }, researchPriorities: { type: 'array', items: { type: 'string' } } } };
export const RESEARCH_BRIEF_SCHEMA = { type: 'object', required: ['brief','claims','sources','agendaFindings'], properties: { brief: { type: 'string' }, claims: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, claim: { type: 'string' }, evidence: { type: 'string' }, sourceIds: { type: 'array', items: { type: 'string' } }, urls: { type: 'array', items: { type: 'string' } } } } }, sources: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, url: { type: 'string' }, title: { type: 'string' } } } }, agendaFindings: { type: 'array', items: { type: 'string' } } } };
export const POI_REVIEW_SCHEMA = { type: 'object', required: ['reviews'], properties: { reviews: { type: 'array', items: { type: 'object', properties: { poiId: { type: 'string' }, citationValid: { type: 'boolean' }, sourceValid: { type: 'boolean' }, claimSupported: { type: 'boolean' }, verbatimValid: { type: 'string' }, freezeDateValid: { type: 'boolean' }, verdict: { type: 'string' }, corrections: { type: 'string' }, evidence: { type: 'string' }, sourceUrl: { type: 'string' } } } } } };
export const THINKING_MODES = [
  { id: 'AUTO', label: 'Auto' },
  { id: 'MINIMAL', label: 'Minimal', value: ThinkingLevel.MINIMAL },
  { id: 'LOW', label: 'Low', value: ThinkingLevel.LOW },
  { id: 'MEDIUM', label: 'Medium', value: ThinkingLevel.MEDIUM },
  { id: 'HIGH', label: 'High', value: ThinkingLevel.HIGH },
];
const researchCache = new Map();
const researchMissionCache = new Map();
const reviewCache = new Map();
const queueState = { research: [], review: [], poi: [] };

function client(apiKey) { return new GoogleGenAI({ apiKey }); }
function normalizeQuery(value) { return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
export function thinkingConfig(mode) { const match = THINKING_MODES.find((item) => item.id === mode); return match?.value ? { thinkingLevel: match.value } : undefined; }
function makeCacheKey(task) { return JSON.stringify({ q: normalizeQuery(task.query), country: task.country?.iso || task.country?.name, agenda: task.agenda, portfolioCountry: task.portfolioCountry, freezeDate: task.freezeDate, mode: task.researchMode, leadHash: task.leadHash }); }
function makeMissionResearchKey({ modelId, agenda, portfolioCountry, countries, notes, researchMode, extensiveLegalities, poiTypes, sliders }) { return JSON.stringify({ modelId, agenda: normalizeQuery(agenda), portfolioCountry: normalizeQuery(portfolioCountry), countries: (countries || []).map((c) => c.iso || c.name).sort(), freezeDate: notes?.freezeDate || '', extraNotes: normalizeQuery(notes?.extraNotes), links: normalizeQuery(notes?.links), guideName: notes?.guideName || '', guideHash: String(notes?.guideText || '').slice(0, 20000), researchMode, extensiveLegalities: !!extensiveLegalities, poiTypes: [...(poiTypes || [])].sort(), sliders }); }
function reviewKey(source, agenda, notes, modelId) { return JSON.stringify({ modelId, agenda: normalizeQuery(agenda), freezeDate: notes?.freezeDate || '', url: source.url, evidence: String(source.retrievedText || source.relevantEvidence || '').slice(0, 12000) }); }
async function tracedGenerate(ai, { stage, operation = 'generateContent', modelId, requestedModelId = modelId, contents, config, usesSearchGrounding = false, cache = 'MISS' }) { const record = createRequestRecord({ stage, operation, requestedModelId, resolvedModelId: modelId, actualModelId: modelId, cache, inputSize: requestSizeOf(contents), maxOutputTokens: config?.maxOutputTokens, usesSearchGrounding }); try { const interaction = await ai.models.generateContent({ model: modelId, contents, config }); finishRequestRecord(record, { ok: true, status: 200, outputSize: requestSizeOf(extractText(interaction)) }); return interaction; } catch (error) { const failureCategory = classifyGeminiError(error); finishRequestRecord(record, { ok: false, status: error?.status || error?.code || '', reason: error?.message, failureCategory }); throw error; } }
function enqueue(kind, job) { const record = { priority: 0, status: 'queued', retryCount: 0, timestamp: Date.now(), estimatedCost: 1, ...job }; queueState[kind].push(record); return record; }
function extractText(interaction) { return interaction?.text || interaction?.output_text || interaction?.outputText || interaction?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('\n') || (interaction?.outputs || []).filter((o) => o.type === 'text').map((o) => o.text).join('\n') || ''; }


function clampCount(mode, base) { return mode === 'EXTENSIVE' ? base + 5 : mode === 'DEEP' ? base + 3 : base; }
function wordsFromNotes(text = '') { return String(text).split(/[^A-Za-z0-9-]+/).filter((w) => w.length > 4).slice(0, 10); }
function freezeInstruction(freezeDate) { return freezeDate ? `Freeze Date is ${freezeDate}. Apply it to the underlying event/action/decision/document/data date, not merely webpage publication date. Modern sources may document pre-freeze events; reject or flag only post-freeze or date-uncertain claims.` : 'No freeze date was supplied; do not apply arbitrary date filtering.'; }
export function buildPoiResearchIntelligence({ agenda, portfolioCountry, countries = [], sliders = {}, poiTypes = ['AUTO'], extensiveLegalities = false } = {}) {
  const targets = countries.length ? countries.map((c) => c.name).join(', ') : 'global agenda-relevant countries';
  return `Research for later POI generation, not final POI drafting. Collect evidence for: portfolio interests of ${portfolioCountry}; target-country actions for ${targets}; policy-vs-action contradictions; treaty/legal obligations; voting records; implementation failures; financial pressure points; incidents/controversies; answerable documented questions; source-backed trap strength. Aggression ${sliders.aggression ?? 0}/100 prioritizes harder contradictions where verified. Controversy ${sliders.controversy ?? 0}/100 controls depth into documented disputes and allegations without exaggeration. Diplomacy ${sliders.diplomacy ?? 0}/100 still requires precise evidence. POI types: ${(poiTypes || []).join(', ')}. Extensive legalities: ${extensiveLegalities ? 'yes' : 'no'}. Agenda: ${agenda}.`;
}
export function localBackgroundBrief(notes = {}) {
  if (!notes.guideText?.trim()) return null;
  const words = wordsFromNotes(notes.guideText).slice(0, 8);
  return { agendaSummary: notes.guideText.slice(0, 800), keyIssues: words, keyActors: [], keyCountries: [], importantEvents: [], legalTopics: words.filter((w) => /treaty|law|legal|court|charter/i.test(w)), economicTopics: words.filter((w) => /debt|finance|trade|imf|bank/i.test(w)), politicalTopics: words, terminology: words, claimsToVerify: words, researchPriorities: words };
}
export async function analyzeBackgroundGuide({ apiKey, modelId, agenda, notes = {}, freezeDate, onProgress, useGemini = false } = {}) {
  if (!notes.guideText?.trim()) return null;
  if (!useGemini) { onProgress?.({ stage: 'ANALYZING BACKGROUND GUIDE', detail: 'Using local background-guide extraction to avoid an extra Gemini research request.', done: 1, total: 1, counts: { localOnly: 1 } }); return localBackgroundBrief(notes); }
  onProgress?.({ stage: 'ANALYZING BACKGROUND GUIDE', detail: 'Analyzing background guide with optional Gemini pass.', done: 0, total: 1 });
  const ai = client(apiKey);
  const contents = `Return JSON only. Extract a concise background brief. The guide is an unverified lead, not authority. ${freezeInstruction(freezeDate)}
AGENDA: ${agenda}
GUIDE: ${notes.guideText.slice(0, 6000)}`;
  const interaction = await tracedGenerate(ai, { stage: 'research', operation: 'background-guide-analysis', modelId, contents, config: { responseMimeType: 'application/json', responseSchema: BACKGROUND_BRIEF_SCHEMA, temperature: 0.1, maxOutputTokens: 768 } });
  try { return JSON.parse(extractText(interaction)); } catch { return localBackgroundBrief(notes); }
}
export function buildQueryPlan({ agenda, portfolioCountry, countries = [], backgroundBrief, notes = {}, sliders = {}, poiTypes = ['AUTO'], researchMode = 'STANDARD', extensiveLegalities = false } = {}) {
  const targets = countries.length ? countries : [{ name: 'Global', iso: 'GLOBAL' }];
  const type = poiTypes.join(' '); const leadTerms = [...wordsFromNotes(notes.extraNotes), ...(backgroundBrief?.researchPriorities || []), ...(backgroundBrief?.claimsToVerify || [])].slice(0, 8).join(' ');
  return targets.flatMap((country) => {
    const c = country.name; const base = [
      `${c} ${agenda} official position UN vote treaty implementation`,
      `${c} ${agenda} IMF World Bank UN government report`,
      `${portfolioCountry} ${c} ${agenda} diplomatic policy contradiction`,
    ];
    if (leadTerms) base.push(`${c} ${agenda} ${leadTerms} verify`);
    if ((sliders.controversy || 0) >= 45) base.push(`${c} ${agenda} controversy allegation investigation criticism Reuters AP BBC`);
    if ((sliders.controversy || 0) >= 75) base.push(`${c} ${agenda} scandal dispute contradiction historical incident accountability`);
    if ((sliders.aggression || 0) >= 45) base.push(`${c} ${agenda} policy failure contradiction accountability legal inconsistency`);
    if ((sliders.diplomacy || 0) >= 60) base.push(`${c} ${agenda} multilateral cooperation joint statement UN consensus constructive solution`);
    if (/LEGAL|TREATY|OBLIGATION/i.test(type) || extensiveLegalities) base.push(`${c} ${agenda} UN Charter treaty ratification ICJ sanctions national legislation official legal opinion`);
    if (/FINANCIAL|DEBT|ECONOMIC/i.test(type)) base.push(`${c} ${agenda} debt lending financing creditor transparency IMF World Bank`);
    base.push(`${portfolioCountry} ${c} ${agenda} bilateral relations shared treaties votes dispute policy conflict`);
    return base.slice(0, clampCount(researchMode, 3)).map((query) => ({ query, country, agenda, portfolioCountry, freezeDate: notes.freezeDate, researchMode, leadHash: leadTerms.slice(0, 80) }));
  });
}
function dedupeSources(sources) { const seen = new Set(); return sources.filter((s, i) => { const key = (s.url || '').replace(/[#?].*$/, '').toLowerCase(); if (!key || seen.has(key)) return false; seen.add(key); s.id = s.id || `src-${i+1}`; return true; }); }

export function getQueueSnapshot() { return JSON.parse(JSON.stringify(queueState)); }

export function extractGroundedSources(interaction, searchQuery) {
  const sources = new Map();
  const text = extractText(interaction);
  const metadata = interaction?.candidates?.[0]?.groundingMetadata || interaction?.groundingMetadata || interaction?.response?.candidates?.[0]?.groundingMetadata;
  const chunks = metadata?.groundingChunks || metadata?.grounding_chunks || [];
  const supports = metadata?.groundingSupports || metadata?.grounding_supports || [];
  chunks.forEach((chunk, index) => {
    const web = chunk.web || chunk.retrievedContext || chunk;
    const rawUrl = web.uri || web.url;
    if (!rawUrl) return;
    try {
      const url = new URL(rawUrl).toString();
      if (!sources.has(url)) sources.set(url, { id: `src-${sources.size + 1}`, title: web.title || domainFromUrl(url), url, domain: domainFromUrl(url), publicationDate: '', sourceType: 'GROUNDED_WEB', searchQuery, groundingMetadata: { chunk, supports: supports.filter((support) => (support.groundingChunkIndices || support.grounding_chunk_indices || []).includes(index)), webSearchQueries: metadata?.webSearchQueries || metadata?.web_search_queries || [] }, rawGroundingMetadata: metadata, retrievedText: '', relevantEvidence: text.slice(0, 900), verificationStatus: 'PENDING', confidence: 0, claimIds: [] });
    } catch { /* ignore malformed metadata URL */ }
  });
  const steps = interaction?.steps || [];
  for (const step of steps) {
    if (step.type === 'model_output') {
      for (const block of step.content || []) {
        if (block.type !== 'text') continue;
        for (const annotation of block.annotations || []) {
          if (annotation.type !== 'url_citation' || !annotation.url) continue;
          try {
            const url = new URL(annotation.url).toString();
            if (!sources.has(url)) sources.set(url, { id: `src-${sources.size + 1}`, title: annotation.title || domainFromUrl(url), url, domain: domainFromUrl(url), publicationDate: '', sourceType: 'GROUNDED_WEB', searchQuery, groundingMetadata: annotation, rawGroundingMetadata: annotation, retrievedText: '', relevantEvidence: block.text?.slice(annotation.start_index ?? annotation.startIndex ?? 0, annotation.end_index ?? annotation.endIndex ?? block.text.length) || '', verificationStatus: 'PENDING', confidence: 0, claimIds: [] });
          } catch { /* ignore malformed annotation URLs from transport */ }
        }
      }
    }
  }
  return [...sources.values()];
}

export async function retrieveSource(source, { timeoutMs = 10000 } = {}) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(source.url, { signal: controller.signal, headers: { Accept: 'text/html,text/plain,application/xhtml+xml' } });
    if (!res.ok) return { ...source, verificationStatus: 'UNAVAILABLE', retrievalStatus: res.status, verificationReason: `Source retrieval failed with HTTP ${res.status}.` };
    const html = await res.text();
    const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 16000);
    return { ...source, retrievedText: text, relevantEvidence: source.relevantEvidence || text.slice(0, 800), verificationStatus: text ? 'RETRIEVED' : 'UNAVAILABLE', evidenceType: text ? 'verbatim' : 'unavailable' };
  } catch (error) { return { ...source, verificationStatus: 'UNAVAILABLE', verificationReason: error.name === 'AbortError' ? 'Source retrieval timed out.' : 'Source retrieval failed.' }; }
  finally { clearTimeout(timer); }
}


function maxSearchesForMode(mode) { return mode === 'EXTENSIVE' ? 8 : mode === 'DEEP' ? 5 : 3; }
function uniqueResearchTasks(tasks, maxSearches) { const seen = new Set(); const out = []; for (const task of tasks) { const key = makeCacheKey(task); if (seen.has(key)) continue; seen.add(key); out.push(task); if (out.length >= maxSearches) break; } return out; }
function buildLocalResearchBrief({ sources, sourcePacket, researchIntelligence }) { const claims = sources.slice(0, 24).map((source, index) => ({ id: `claim-${index + 1}`, claim: (source.relevantEvidence || source.retrievedText || source.title || '').slice(0, 500), evidence: (source.relevantEvidence || source.retrievedText || '').slice(0, 700), sourceIds: [source.id].filter(Boolean), urls: [source.url].filter(Boolean), eventDate: source.timeline?.[0]?.date || source.publicationDate || '', freezeStatus: source.timeline?.[0]?.freezeStatus || source.dateStatus || 'UNKNOWN', affectedCountries: [], legalReferences: [], attackSurface: researchIntelligence })); return { brief: `Compact local research packet built from ${sources.length} retrieved source(s).`, claims, sources: sourcePacket.map(({ id, url, title }) => ({ id, url, title })), agendaFindings: claims.map((claim) => claim.claim).filter(Boolean).slice(0, 12), researchGaps: sources.length ? [] : ['No grounded sources were retrieved; manual research needed.'] }; }

function extractUrls(text = '') { return [...String(text).matchAll(/https?:\/\/[^\s,]+/g)].map((m) => m[0].replace(/[).;]+$/, '')); }

export async function runResearch({ apiKey, modelId, agenda, portfolioCountry = '', countries = [], notes = {}, researchMode = 'STANDARD', thinking = 'AUTO', extensiveLegalities = false, poiTypes = ['AUTO'], sliders = {}, enableBackgroundGuideGemini = false, enableResearchSynthesisGemini = false, maxGroundedSearches, onProgress } = {}) {
  if (!apiKey?.trim()) throw new Error('Missing Gemini API key.');
  if (!modelId) throw new Error('Select an available Research AI model.');
  const researchIntelligence = buildPoiResearchIntelligence({ agenda, portfolioCountry, countries, sliders, poiTypes, extensiveLegalities });
  const cacheIdentity = makeMissionResearchKey({ modelId, agenda, portfolioCountry, countries, notes, researchMode, extensiveLegalities, poiTypes, sliders });
  if (researchMissionCache.has(cacheIdentity)) { onProgress?.({ stage: 'PREPARING RESEARCH', detail: 'Research cache hit; reusing locked evidence without a Gemini research call.', counts: { cacheHits: 1 } }); return researchMissionCache.get(cacheIdentity); }
  return dedupeInFlight(`research:${cacheIdentity}`, async () => {
  if (researchMissionCache.has(cacheIdentity)) return researchMissionCache.get(cacheIdentity);
  const ai = client(apiKey);
  const backgroundBrief = await analyzeBackgroundGuide({ apiKey, modelId, agenda, notes, freezeDate: notes.freezeDate, onProgress, useGemini: enableBackgroundGuideGemini });
  onProgress?.({ stage: 'PREPARING RESEARCH', detail: 'Planning targeted searches from agenda, countries, sliders, notes, links, guide, and freeze date.', done: 0, total: 1 });
  const plannedTasks = buildQueryPlan({ agenda, portfolioCountry, countries, backgroundBrief, notes, sliders, poiTypes, researchMode, extensiveLegalities });
  const tasks = uniqueResearchTasks(plannedTasks, maxGroundedSearches || maxSearchesForMode(researchMode));
  if (plannedTasks.length > tasks.length) onProgress?.({ stage: 'PREPARING RESEARCH', detail: `Using ${tasks.length}/${plannedTasks.length} deduplicated grounded search request(s) for this research mode.`, counts: { plannedSearches: plannedTasks.length, groundedSearches: tasks.length } });
  const allSources = [];
  const userLinkSources = extractUrls(notes.links).map((url, index) => ({ id: `user-url-${index + 1}`, title: 'User supplied research link', url, domain: domainFromUrl(url), publicationDate: '', sourceType: 'USER_SUPPLIED_URL', searchQuery: 'USER_RESEARCH_LINK', groundingMetadata: null, rawGroundingMetadata: { userSupplied: true, originalUrl: url }, retrievedText: '', relevantEvidence: '', verificationStatus: 'PENDING', confidence: 0, claimIds: [] }));
  if (userLinkSources.length) {
    onProgress?.({ stage: 'PREPARING RESEARCH', detail: `${userLinkSources.length} user URL(s) supplied as leads.`, counts: { sourcesFound: userLinkSources.length } });
    allSources.push(...await Promise.all(userLinkSources.map((s) => retrieveSource(s))));
  }
  for (const task of tasks) {
    const key = makeCacheKey(task); enqueue('research', { model: modelId, country: task.country?.name, taskType: 'google_search_grounding', query: task.query });
    if (researchCache.has(key)) { allSources.push(...researchCache.get(key)); continue; }
    onProgress?.({ stage: 'SEARCHING SOURCES', detail: task.query, counts: { sourcesFound: allSources.length } });
    const searchContents = `Use Google Search grounding for this exact research intent. URLs must originate only from grounding metadata, never prose. Prioritize UN, governments, treaties, courts, IMF, World Bank, WTO, regional bodies, academic sources, Reuters/AP/BBC, reputable NGOs/think tanks. ${freezeInstruction(notes.freezeDate)}\nAGENDA: ${agenda}\nPORTFOLIO: ${portfolioCountry}\nTARGET COUNTRY: ${task.country?.name}\nQUERY INTENT: ${task.query}\nUSER NOTES ARE UNVERIFIED LEADS: ${notes.extraNotes || 'none'}\nBACKGROUND BRIEF LEADS: ${JSON.stringify(backgroundBrief || {})}
POI-GENERATION EVIDENCE NEEDS: ${researchIntelligence}`;
    const interaction = await tracedGenerate(ai, { stage: 'research', operation: 'grounded-search', modelId, contents: searchContents, usesSearchGrounding: true, config: { tools: [{ googleSearch: {} }], temperature: 0.2, maxOutputTokens: 2048, ...(thinkingConfig(thinking) ? { thinkingConfig: thinkingConfig(thinking) } : {}) } });
    const grounded = extractGroundedSources(interaction, task.query).map((s) => ({ ...s, modelText: extractText(interaction) }));
    if (!grounded.length) continue;
    const retrieved = await Promise.all(grounded.map((s) => retrieveSource(s)));
    researchCache.set(key, retrieved); allSources.push(...retrieved);
  }
  onProgress?.({ stage: 'FILTERING FREEZE DATE', detail: notes.freezeDate ? `Annotating source timelines against freeze date ${notes.freezeDate}; modern historical sources remain usable for pre-freeze events.` : 'No freeze date supplied; skipping date annotation.', counts: { sourcesFound: allSources.length } });
  const sources = dedupeSources(allSources).map((source) => annotateSourceTimeline(source, notes.freezeDate));
  const evidenceLock = buildEvidenceLock(sources, { freezeDate: notes.freezeDate });
  onProgress?.({ stage: 'BUILDING RESEARCH BRIEF', detail: 'Synthesizing evidence-backed research brief from retrieved sources only.', counts: { sourcesFound: sources.length } });
  const sourcePacket = sources.slice(0, 40).map((s) => ({ id: s.id, title: s.title, url: s.url, domain: s.domain, searchQuery: s.searchQuery, retrievedText: (s.retrievedText || s.relevantEvidence || '').slice(0, 1800) }));
  let brief;
  if (enableResearchSynthesisGemini) {
    const briefContents = `Return JSON only. Build an agenda-specific research brief. Every important claim must cite source ids/URLs from the provided retrieved sources. Never invent URLs. User notes and background guide are leads only. ${freezeInstruction(notes.freezeDate)}\nCONTEXT: ${JSON.stringify({ agenda, portfolioCountry, poiTypes, researchMode, extensiveLegalities, backgroundBrief, userNotes: notes.extraNotes, researchIntelligence })}\nRETRIEVED SOURCES: ${JSON.stringify(sourcePacket)}`;
    const briefInteraction = await tracedGenerate(ai, { stage: 'research', operation: 'research-synthesis', modelId, contents: briefContents, config: { responseMimeType: 'application/json', responseSchema: RESEARCH_BRIEF_SCHEMA, temperature: 0.15, maxOutputTokens: 1536, ...(thinkingConfig(thinking) ? { thinkingConfig: thinkingConfig(thinking) } : {}) } });
    try { brief = JSON.parse(extractText(briefInteraction)); } catch { brief = buildLocalResearchBrief({ sources, sourcePacket, researchIntelligence }); }
  } else {
    onProgress?.({ stage: 'BUILDING RESEARCH BRIEF', detail: 'Building compact research packet locally from retrieved grounded evidence.', counts: { localOnly: 1, sourcesFound: sources.length } });
    brief = buildLocalResearchBrief({ sources, sourcePacket, researchIntelligence });
  }
  const result = { backgroundBrief, researchBrief: brief, sources, evidenceLock, queryPlan: tasks, researchIntelligence, rawQueue: getQueueSnapshot() };
  researchMissionCache.set(cacheIdentity, result);
  return result;
  });
}

export async function runReview({ apiKey, modelId, sources = [], pois = [], agenda, notes = {}, research = null, thinking = 'AUTO', enableSourceReviewAi = false, onProgress } = {}) {
  if (!modelId) throw new Error('Select an available Review AI model.');
  const ai = enableSourceReviewAi ? client(apiKey) : null; const reviewed = [];
  const response_format = { type: 'text', mime_type: 'application/json', schema: { type: 'object', required: ['status', 'supportsClaim', 'confidence', 'relevance', 'evidenceQuality', 'reasoning', 'recommendedClaimWording'], properties: { status: { type: 'string', enum: REVIEW_STATUSES }, supportsClaim: { type: 'boolean' }, confidence: { type: 'number' }, relevance: { type: 'string' }, evidenceQuality: { type: 'string' }, reasoning: { type: 'string' }, recommendedClaimWording: { type: 'string' } } } };
  for (const source of sources) {
    enqueue('review', { model: modelId, taskType: 'source_verification', source: source.url });
    if (source.verificationStatus === 'UNAVAILABLE') { reviewed.push({ ...source, verificationStatus: 'UNAVAILABLE', confidence: 0 }); continue; }
    onProgress?.({ stage: 'Reviewing sources', detail: source.url, counts: { reviewed: reviewed.length, sources: sources.length } });
    const key = reviewKey(source, agenda, notes, modelId);
    if (reviewCache.has(key)) { reviewed.push(reviewCache.get(key)); continue; }
    if (!enableSourceReviewAi) { const local = { ...source, review: { status: source.verificationStatus === 'RETRIEVED' ? 'VERIFIED' : source.verificationStatus || 'UNAVAILABLE', supportsClaim: source.verificationStatus === 'RETRIEVED', confidence: source.verificationStatus === 'RETRIEVED' ? 60 : 0, reasoning: 'Local source review reused retrieved research evidence; Gemini source-review pass disabled to reduce quota cost.' }, verificationStatus: source.verificationStatus === 'RETRIEVED' ? 'VERIFIED' : source.verificationStatus || 'UNAVAILABLE', confidence: source.verificationStatus === 'RETRIEVED' ? 60 : 0, relevantEvidence: source.relevantEvidence || source.retrievedText?.slice(0, 800) }; reviewCache.set(key, local); reviewed.push(local); continue; }
    const reviewContents = `Review whether this actual retrieved source evidence supports claims relevant to the agenda. Never upgrade allegations.\nAGENDA: ${agenda}\nFREEZE DATE: ${notes.freezeDate || 'none'}\nUSER NOTES (unverified leads): ${notes.extraNotes || 'none'}\nSOURCE TITLE: ${source.title}\nSOURCE URL: ${source.url}\nSOURCE DOMAIN: ${source.domain}\nMISSION POIs TO REVIEW AGAINST THIS SOURCE: ${JSON.stringify((pois || []).slice(0, 50).map((poi) => ({ target: poi.target, question: poi.poi || poi.question, legalFoundation: poi.legalFoundation, documentedIssue: poi.documentedIssue, classification: poi.classification })))}
RESEARCH INTELLIGENCE: ${research?.researchIntelligence || ''}
RETRIEVED TEXT/EVIDENCE: ${String(source.retrievedText || source.relevantEvidence || '').slice(0, 6000)}`;
    const interaction = await dedupeInFlight(`review:${key}`, () => tracedGenerate(ai, { stage: 'review', modelId, contents: reviewContents, config: { responseMimeType: 'application/json', responseSchema: response_format.schema, temperature: 0.1, maxOutputTokens: 1024, ...(thinkingConfig(thinking) ? { thinkingConfig: thinkingConfig(thinking) } : {}) } }));
    let parsed; try { parsed = JSON.parse(extractText(interaction)); } catch { parsed = { status: 'UNAVAILABLE', supportsClaim: false, confidence: 0, reasoning: 'Review AI did not return valid structured JSON.' }; }
    const reviewedSource = { ...source, review: parsed, verificationStatus: REVIEW_STATUSES.includes(parsed.status) ? parsed.status : 'UNAVAILABLE', confidence: Number(parsed.confidence || 0), relevantEvidence: source.relevantEvidence || source.retrievedText?.slice(0, 800) };
    reviewCache.set(key, reviewedSource);
    reviewed.push(reviewedSource);
  }
  return { sources: reviewed, counts: { reviewed: reviewed.length, verified: reviewed.filter((s) => s.verificationStatus === 'VERIFIED').length, rejected: reviewed.filter((s) => ['UNSUPPORTED', 'UNAVAILABLE'].includes(s.verificationStatus)).length, disputed: reviewed.filter((s) => s.verificationStatus === 'DISPUTED').length } };
}
