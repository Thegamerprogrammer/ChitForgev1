export const SOURCE_STATUSES = { VERIFIED: 'VERIFIED', MANUAL: 'MANUAL VERIFICATION', FAILED: 'FAILED', PENDING: 'PENDING' };
export const CLAIM_STATUSES = { SUPPORTED: 'SUPPORTED', UNSUPPORTED: 'UNSUPPORTED', CONTRADICTED: 'CONTRADICTED', DATE_INVALID: 'DATE-INVALID', LEGALITY_UNCERTAIN: 'LEGALITY-UNCERTAIN', SOURCE_INSUFFICIENT: 'SOURCE-INSUFFICIENT', DATE_UNCERTAIN: 'DATE-UNCERTAIN' };
export const SOURCE_TYPES = ['PRIMARY', 'GOVERNMENT', 'UN', 'INTERNATIONAL_ORGANIZATION', 'COURT', 'NEWS', 'ACADEMIC', 'THINK_TANK', 'OTHER_CREDIBLE'];
const BAD_URL = /^(?:n\/a|none|null|undefined|verification required|manual verification|example\.com|example\.org|localhost|about:blank)$/i;
const cache = new Map();

export function normalizeSourceType(value = '') {
  const text = String(value).toUpperCase().replace(/[\s-]+/g, '_');
  if (SOURCE_TYPES.includes(text)) return text;
  if (/UN|UNITED_NATIONS/.test(text)) return 'UN';
  if (/GOV|OFFICIAL/.test(text)) return 'GOVERNMENT';
  if (/IMF|WORLD_BANK|WTO|OECD|INTERNATIONAL/.test(text)) return 'INTERNATIONAL_ORGANIZATION';
  if (/COURT|ICJ|JUDG/.test(text)) return 'COURT';
  if (/REUTERS|AP|BBC|BLOOMBERG|FINANCIAL|NEWS/.test(text)) return 'NEWS';
  if (/ACADEMIC|UNIVERSITY|JOURNAL/.test(text)) return 'ACADEMIC';
  if (/THINK/.test(text)) return 'THINK_TANK';
  return 'OTHER_CREDIBLE';
}

export function sourceQuality(sourceType) {
  const type = normalizeSourceType(sourceType);
  if (['PRIMARY', 'GOVERNMENT', 'UN', 'INTERNATIONAL_ORGANIZATION', 'COURT'].includes(type)) return 'PRIMARY';
  if (type === 'NEWS') return 'HIGH';
  if (['ACADEMIC', 'THINK_TANK'].includes(type)) return 'GOOD';
  return 'LIMITED';
}

export function domainFromUrl(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

export function validateSourceUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || BAD_URL.test(raw)) return { status: SOURCE_STATUSES.FAILED, reason: 'No traceable source URL was supplied.' };
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol)) return { status: SOURCE_STATUSES.FAILED, reason: 'Source URL must use http or https.' };
    if (/example\.|placeholder|verification|required/i.test(parsed.hostname + parsed.pathname)) return { status: SOURCE_STATUSES.FAILED, reason: 'Source URL looks like a placeholder.' };
    return { status: SOURCE_STATUSES.MANUAL, reason: 'Traceable URL supplied; source/claim support awaits two-pass fact check.', domain: parsed.hostname.replace(/^www\./, '') };
  } catch {
    return { status: SOURCE_STATUSES.FAILED, reason: 'Source URL could not be parsed.' };
  }
}

export function normalizeEvidenceSource(raw = {}) {
  const sourceName = raw.sourceName || raw.source_name || raw.title || raw.source || raw.name || 'Manual verification source';
  const organization = raw.organization || raw.publisher || raw.publication || raw.sourceName || raw.source_name || sourceName;
  const publicationDate = raw.publicationDate || raw.publication_date || raw.date || 'MANUAL VERIFICATION';
  const url = raw.url || raw.sourceUrl || raw.source_url || raw.link || '';
  const structural = validateSourceUrl(url);
  const sourceType = normalizeSourceType(raw.sourceType || raw.source_type || raw.sourceClassification || raw.type || organization);
  return { sourceName, organization, publicationDate, url, claimSupported: raw.claimSupported || raw.claim || raw.text || 'MANUAL VERIFICATION: claim support must be checked.', sourceType, confidence: Number(raw.confidence || 0), quality: sourceQuality(sourceType), status: structural.status, verificationReason: structural.reason, domain: structural.domain || domainFromUrl(url) };
}

export function applyFactCheckToSources(evidence = [], factCheck) {
  const claims = factCheck?.claims || [];
  return evidence.map((source) => {
    const matching = claims.find((claim) => source.claimSupported && claim.claim && source.claimSupported.toLowerCase().includes(String(claim.claim).slice(0, 40).toLowerCase())) || claims.find((claim) => source.sourceName && String(claim.source || '').toLowerCase().includes(source.sourceName.toLowerCase()));
    if (!matching) return source.status === SOURCE_STATUSES.FAILED ? source : { ...source, status: SOURCE_STATUSES.MANUAL, verificationReason: source.verificationReason || 'No fact-check claim mapping was returned.' };
    if (['VERIFIED', 'PARTIALLY_VERIFIED', CLAIM_STATUSES.SUPPORTED].includes(matching.status)) return { ...source, status: SOURCE_STATUSES.VERIFIED, verificationReason: matching.reason || 'Fact-check supports this source/claim mapping.' };
    if (['FAILED', CLAIM_STATUSES.UNSUPPORTED, CLAIM_STATUSES.CONTRADICTED, CLAIM_STATUSES.DATE_INVALID].includes(matching.status)) return { ...source, status: SOURCE_STATUSES.FAILED, verificationReason: matching.reason || 'Fact-check rejected this source/claim mapping.' };
    if ([CLAIM_STATUSES.DATE_UNCERTAIN, CLAIM_STATUSES.LEGALITY_UNCERTAIN, CLAIM_STATUSES.SOURCE_INSUFFICIENT].includes(matching.status)) return { ...source, status: SOURCE_STATUSES.MANUAL, verificationReason: matching.reason || `Fact-check returned ${matching.status}.` };
    return { ...source, status: SOURCE_STATUSES.MANUAL, verificationReason: matching.reason || 'Fact-check requires manual verification.' };
  });
}


const DATE_PATTERNS = [
  /\b(\d{4})-(\d{2})-(\d{2})\b/g,
  /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/gi,
  /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(\d{4})\b/gi,
  /\b(\d{4})\b/g,
];
const MONTHS = new Map(['january','01','february','02','march','03','april','04','may','05','june','06','july','07','august','08','september','09','october','10','november','11','december','12'].reduce((items, value, index, arr) => index % 2 ? items : [...items, [value, arr[index + 1]]], []));

function toIsoDate(match, patternIndex) {
  if (patternIndex === 0) return `${match[1]}-${match[2]}-${match[3]}`;
  if (patternIndex === 1) return `${match[3]}-${MONTHS.get(match[2].toLowerCase())}-${String(match[1]).padStart(2, '0')}`;
  if (patternIndex === 2) return `${match[3]}-${MONTHS.get(match[1].toLowerCase())}-${String(match[2]).padStart(2, '0')}`;
  return `${match[1]}-01-01`;
}

export function extractTimelineEvents(text = '', { limit = 8 } = {}) {
  const sourceText = String(text || '');
  const events = [];
  DATE_PATTERNS.forEach((pattern, patternIndex) => {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(sourceText)) && events.length < limit) {
      const eventDate = toIsoDate(match, patternIndex);
      const start = Math.max(0, match.index - 180);
      const end = Math.min(sourceText.length, match.index + match[0].length + 220);
      const excerpt = sourceText.slice(start, end).replace(/\s+/g, ' ').trim();
      if (!events.some((item) => item.eventDate === eventDate && item.excerpt === excerpt)) events.push({ eventDate, datePrecision: patternIndex === 3 ? 'year' : 'day', excerpt });
    }
  });
  return events.sort((a, b) => a.eventDate.localeCompare(b.eventDate));
}

export function evaluateFreezeDateForEvidence({ freezeDate, eventDate, publicationDate } = {}) {
  if (!freezeDate) return { status: 'NO_FREEZE_DATE', valid: true, reason: 'No freeze date supplied.' };
  if (eventDate) {
    const valid = String(eventDate).slice(0, 10) <= freezeDate;
    return { status: valid ? 'EVENT_PRE_FREEZE' : CLAIM_STATUSES.DATE_INVALID, valid, reason: valid ? 'Underlying event/action date is on or before the freeze date.' : 'Underlying event/action date is after the freeze date.' };
  }
  return { status: CLAIM_STATUSES.DATE_UNCERTAIN, valid: false, reason: publicationDate ? 'Publication date alone does not establish the underlying event date.' : 'Underlying event/action date is unknown.' };
}

export function annotateSourceTimeline(source, freezeDate) {
  const timeline = extractTimelineEvents(`${source.retrievedText || ''} ${source.relevantEvidence || ''}`);
  const usableTimeline = timeline.map((event) => ({ ...event, freezeDateStatus: evaluateFreezeDateForEvidence({ freezeDate, eventDate: event.eventDate, publicationDate: source.publicationDate }) }));
  const preFreezeEvents = usableTimeline.filter((event) => event.freezeDateStatus.valid);
  return { ...source, timeline: usableTimeline, preFreezeEvents, freezeDateStatus: evaluateFreezeDateForEvidence({ freezeDate, eventDate: preFreezeEvents[0]?.eventDate, publicationDate: source.publicationDate }) };
}

export function buildEvidenceLock(sources = [], { freezeDate } = {}) {
  const lockedSources = sources.map((source) => annotateSourceTimeline(source, freezeDate));
  const trustedSources = lockedSources.filter((source) => ['RETRIEVED', 'VERIFIED', SOURCE_STATUSES.MANUAL, SOURCE_STATUSES.VERIFIED].includes(source.verificationStatus || source.status) && source.url);
  const sourceUrls = new Set(trustedSources.map((source) => source.url));
  const claims = trustedSources.flatMap((source) => {
    const eventEvidence = source.timeline?.length ? source.timeline : [];
    const baseClaim = source.relevantEvidence || source.retrievedText?.slice(0, 800) || '';
    return (eventEvidence.length ? eventEvidence : [{ eventDate: '', excerpt: baseClaim, freezeDateStatus: evaluateFreezeDateForEvidence({ freezeDate, publicationDate: source.publicationDate }) }]).map((event, index) => ({ id: `${source.id || 'source'}-claim-${index + 1}`, sourceId: source.id, sourceUrl: source.url, sourceTitle: source.title || source.sourceName, claimText: event.excerpt || baseClaim, eventDate: event.eventDate || '', dateStatus: event.freezeDateStatus.status, dateReason: event.freezeDateStatus.reason, sourceQuality: source.quality || sourceQuality(source.sourceType), status: event.freezeDateStatus.valid ? CLAIM_STATUSES.SUPPORTED : event.freezeDateStatus.status }));
  });
  return { freezeDate: freezeDate || '', sources: trustedSources, sourceUrls: [...sourceUrls], claims, createdAt: Date.now() };
}

export function evidenceLockSupportsPoi(poi, evidenceLock) {
  const allowedUrls = new Set(evidenceLock?.sourceUrls || []);
  const evidence = poi?.evidence || [];
  const checks = evidence.map((item) => {
    const urlOk = allowedUrls.has(item.url);
    const claim = String(item.claimSupported || item.claim || '').trim();
    const claimOk = !claim || (evidenceLock?.claims || []).some((locked) => locked.claimText && (locked.claimText.toLowerCase().includes(claim.slice(0, 80).toLowerCase()) || claim.toLowerCase().includes(locked.claimText.slice(0, 80).toLowerCase())));
    return { url: item.url, urlOk, claimOk, status: urlOk && claimOk ? CLAIM_STATUSES.SUPPORTED : CLAIM_STATUSES.SOURCE_INSUFFICIENT };
  });
  const supported = checks.length > 0 && checks.every((check) => check.urlOk);
  return { supported, checks };
}

export async function validateSources(evidence = []) {
  return Promise.all(evidence.map(async (source) => {
    if (cache.has(source.url)) return { ...source, ...cache.get(source.url) };
    const structural = validateSourceUrl(source.url);
    cache.set(source.url, structural);
    return { ...source, status: structural.status, verificationReason: structural.reason, domain: structural.domain || source.domain };
  }));
}
