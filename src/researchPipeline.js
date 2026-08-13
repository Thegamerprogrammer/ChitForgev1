import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { domainFromUrl } from './sourceValidation.js';

export const REVIEW_STATUSES = ['VERIFIED', 'REPORTED', 'DISPUTED', 'UNSUPPORTED', 'UNAVAILABLE'];
export const THINKING_MODES = [
  { id: 'AUTO', label: 'Auto' },
  { id: 'MINIMAL', label: 'Minimal', value: ThinkingLevel.MINIMAL },
  { id: 'MEDIUM', label: 'Medium', value: ThinkingLevel.MEDIUM },
  { id: 'HIGH', label: 'High', value: ThinkingLevel.HIGH },
];
const researchCache = new Map();
const queueState = { research: [], review: [], poi: [] };

function client(apiKey) { return new GoogleGenAI({ apiKey }); }
function normalizeQuery(value) { return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
function thinkingConfig(mode) { const match = THINKING_MODES.find((item) => item.id === mode); return match?.value ? { thinkingLevel: match.value } : undefined; }
function makeCacheKey(task) { return JSON.stringify({ q: normalizeQuery(task.query), country: task.country?.iso || task.country?.name, agenda: task.agenda, freezeDate: task.freezeDate, mode: task.researchMode }); }
function enqueue(kind, job) { const record = { priority: 0, status: 'queued', retryCount: 0, timestamp: Date.now(), estimatedCost: 1, ...job }; queueState[kind].push(record); return record; }
function extractText(interaction) { return interaction?.text || interaction?.output_text || interaction?.outputText || interaction?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('\n') || (interaction?.outputs || []).filter((o) => o.type === 'text').map((o) => o.text).join('\n') || ''; }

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

function extractUrls(text = '') { return [...String(text).matchAll(/https?:\/\/[^\s,]+/g)].map((m) => m[0].replace(/[).;]+$/, '')); }

export async function runResearch({ apiKey, modelId, agenda, countries = [], notes = {}, researchMode = 'STANDARD', thinking = 'AUTO', extensiveLegalities = false, onProgress } = {}) {
  if (!apiKey?.trim()) throw new Error('Missing Gemini API key.');
  if (!modelId) throw new Error('Select an available Research AI model.');
  const ai = client(apiKey);
  const tasks = (countries.length ? countries : [{ name: 'Global', iso: 'GLOBAL' }]).flatMap((country) => {
    const base = [`${country.name} ${agenda} official sources voting records treaty controversies`, `${country.name} ${agenda} UN resolutions official investigation sanctions court decision`];
    if (notes.extraNotes) base.push(`${country.name} ${agenda} verify user research note ${notes.extraNotes.slice(0, 300)}`);
    if (notes.links) base.push(`${country.name} ${agenda} corroborate user supplied URL claims ${notes.links.slice(0, 300)}`);
    if (extensiveLegalities) base.push(`${country.name} ${agenda} UN Charter treaty articles ICJ WTO sanctions official legal finding`);
    return base.slice(0, researchMode === 'QUICK' ? 1 : researchMode === 'DEEP' ? 3 : researchMode === 'EXTENSIVE' ? 4 : 2).map((query) => ({ query, country, agenda, freezeDate: notes.freezeDate, researchMode }));
  });
  const allSources = [];
  const userLinkSources = extractUrls(notes.links).map((url, index) => ({ id: `user-url-${index + 1}`, title: 'User supplied research link', url, domain: domainFromUrl(url), publicationDate: '', sourceType: 'USER_SUPPLIED_URL', searchQuery: 'USER_RESEARCH_LINK', groundingMetadata: null, rawGroundingMetadata: { userSupplied: true, originalUrl: url }, retrievedText: '', relevantEvidence: '', verificationStatus: 'PENDING', confidence: 0, claimIds: [] }));
  if (userLinkSources.length) {
    onProgress?.({ stage: 'Inspecting research links', detail: `${userLinkSources.length} user URL(s) supplied.`, counts: { sourcesFound: userLinkSources.length } });
    allSources.push(...await Promise.all(userLinkSources.map((s) => retrieveSource(s))));
  }
  for (const task of tasks) {
    const key = makeCacheKey(task); enqueue('research', { model: modelId, country: task.country?.name, taskType: 'google_search_grounding', query: task.query });
    if (researchCache.has(key)) { allSources.push(...researchCache.get(key)); continue; }
    onProgress?.({ stage: 'Searching', detail: task.query, counts: { sourcesFound: allSources.length } });
    const interaction = await ai.models.generateContent({ model: modelId, contents: `Use Google Search grounding to find verifiable sources. Return concise claims only; URLs must come from citation annotations, not model prose. Agenda: ${agenda}. Query intent: ${task.query}. User notes are unverified leads: ${notes.extraNotes || 'none'}. Freeze date: ${notes.freezeDate || 'none'}.`, config: { tools: [{ googleSearch: {} }], temperature: 0.2, ...(thinkingConfig(thinking) ? { thinkingConfig: thinkingConfig(thinking) } : {}) } });
    console.debug('[ChitForge] grounding result received', { modelId, query: task.query, stepCount: interaction.steps?.length, outputLength: extractText(interaction).length });
    const grounded = extractGroundedSources(interaction, task.query).map((s) => ({ ...s, modelText: extractText(interaction) }));
    if (!grounded.length) throw new Error('Search unavailable / retry required: empty grounding metadata.');
    const retrieved = await Promise.all(grounded.map((s) => retrieveSource(s)));
    researchCache.set(key, retrieved); allSources.push(...retrieved);
    onProgress?.({ stage: 'Sources retrieved', detail: `${retrieved.length} grounded URL(s) retrieved.`, counts: { sourcesFound: allSources.length, sourcesRetrieved: allSources.filter((s) => s.verificationStatus === 'RETRIEVED').length } });
  }
  return { sources: allSources, rawQueue: getQueueSnapshot() };
}

export async function runReview({ apiKey, modelId, sources = [], agenda, notes = {}, thinking = 'AUTO', onProgress } = {}) {
  if (!modelId) throw new Error('Select an available Review AI model.');
  const ai = client(apiKey); const reviewed = [];
  const response_format = { type: 'text', mime_type: 'application/json', schema: { type: 'object', required: ['status', 'supportsClaim', 'confidence', 'relevance', 'evidenceQuality', 'reasoning', 'recommendedClaimWording'], properties: { status: { type: 'string', enum: REVIEW_STATUSES }, supportsClaim: { type: 'boolean' }, confidence: { type: 'number' }, relevance: { type: 'string' }, evidenceQuality: { type: 'string' }, reasoning: { type: 'string' }, recommendedClaimWording: { type: 'string' } } } };
  for (const source of sources) {
    enqueue('review', { model: modelId, taskType: 'source_verification', source: source.url });
    if (source.verificationStatus === 'UNAVAILABLE') { reviewed.push({ ...source, verificationStatus: 'UNAVAILABLE', confidence: 0 }); continue; }
    onProgress?.({ stage: 'Reviewing sources', detail: source.url, counts: { reviewed: reviewed.length, sources: sources.length } });
    const interaction = await ai.models.generateContent({ model: modelId, contents: `Review whether this actual retrieved source evidence supports claims relevant to the agenda. Never upgrade allegations.\nAGENDA: ${agenda}\nFREEZE DATE: ${notes.freezeDate || 'none'}\nUSER NOTES (unverified leads): ${notes.extraNotes || 'none'}\nSOURCE TITLE: ${source.title}\nSOURCE URL: ${source.url}\nSOURCE DOMAIN: ${source.domain}\nRETRIEVED TEXT/EVIDENCE: ${source.retrievedText || source.relevantEvidence}`, config: { responseMimeType: 'application/json', responseSchema: response_format.schema, temperature: 0.1, ...(thinkingConfig(thinking) ? { thinkingConfig: thinkingConfig(thinking) } : {}) } });
    let parsed; try { parsed = JSON.parse(extractText(interaction)); } catch { parsed = { status: 'UNAVAILABLE', supportsClaim: false, confidence: 0, reasoning: 'Review AI did not return valid structured JSON.' }; }
    reviewed.push({ ...source, review: parsed, verificationStatus: REVIEW_STATUSES.includes(parsed.status) ? parsed.status : 'UNAVAILABLE', confidence: Number(parsed.confidence || 0), relevantEvidence: source.relevantEvidence || source.retrievedText?.slice(0, 800) });
  }
  return { sources: reviewed, counts: { reviewed: reviewed.length, verified: reviewed.filter((s) => s.verificationStatus === 'VERIFIED').length, rejected: reviewed.filter((s) => ['UNSUPPORTED', 'UNAVAILABLE'].includes(s.verificationStatus)).length, disputed: reviewed.filter((s) => s.verificationStatus === 'DISPUTED').length } };
}
