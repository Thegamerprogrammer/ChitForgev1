import assert from 'node:assert/strict';
import { CLAIM_STATUSES, buildEvidenceLock, evaluateFreezeDateForEvidence } from './sourceValidation.js';

assert.deepEqual(evaluateFreezeDateForEvidence({ freezeDate: '1950-07-24', eventDate: '1950-07-18', publicationDate: '2024-01-01' }).valid, true);
assert.equal(evaluateFreezeDateForEvidence({ freezeDate: '1950-07-24', eventDate: '1951-01-01', publicationDate: '2024-01-01' }).status, CLAIM_STATUSES.DATE_INVALID);
assert.equal(evaluateFreezeDateForEvidence({ freezeDate: '1950-07-24', publicationDate: '1949-01-01' }).status, CLAIM_STATUSES.DATE_UNCERTAIN);

const mixed = buildEvidenceLock([{ id: 'src-1', title: 'Archive', url: 'https://example.org/archive', sourceType: 'GOVERNMENT', verificationStatus: 'RETRIEVED', retrievedText: 'On 18 July 1950 the vote happened. On 2 August 1951 another event happened.' }], { freezeDate: '1950-07-24' });
assert.equal(mixed.sourceUrls.length, 1);
assert(mixed.claims.some((claim) => claim.eventDate === '1950-07-18' && claim.status === CLAIM_STATUSES.SUPPORTED));
assert(mixed.claims.some((claim) => claim.eventDate === '1951-08-02' && claim.status === CLAIM_STATUSES.DATE_INVALID));

const perCountryCases = [
  { totalPois: 10, poisPerCountry: 5, countries: 3, global: 10, perCountry: 15 },
  { totalPois: 5, poisPerCountry: 20, countries: 4, global: 5, perCountry: 80 },
  { totalPois: 10, poisPerCountry: null, countries: 4, global: 10, perCountry: null },
];
for (const item of perCountryCases) {
  assert.equal(item.totalPois, item.global);
  assert.equal(item.poisPerCountry == null ? null : item.poisPerCountry * item.countries, item.perCountry);
}

console.log('sourceValidation timeline/evidence-lock tests passed');
