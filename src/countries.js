import countryList from 'world-countries';

const common = new Map([
  ['us', 'USA'], ['usa', 'USA'], ['united states', 'USA'], ['united states of america', 'USA'],
  ['uk', 'GBR'], ['gb', 'GBR'], ['gbr', 'GBR'], ['united kingdom', 'GBR'], ['britain', 'GBR'],
  ['cn', 'CHN'], ['chn', 'CHN'], ['china', 'CHN'], ['in', 'IND'], ['ind', 'IND'], ['india', 'IND'],
  ['ru', 'RUS'], ['rus', 'RUS'], ['russia', 'RUS'],
]);
const countries = countryList.map((c) => ({ name: c.name.common, officialName: c.name.official, iso2: c.cca2, iso3: c.cca3, iso: c.cca3 }));
const byToken = new Map();
for (const c of countries) [c.iso2, c.iso3, c.name, c.officialName].forEach((v) => v && byToken.set(v.toLowerCase(), c));

export function normalizeCountryInput(token) {
  const key = String(token || '').trim().toLowerCase();
  if (!key) return null;
  return byToken.get(common.get(key)?.toLowerCase() || key) || null;
}

export function parseCountryList(input) {
  const errors = []; const seen = new Set(); const parsed = [];
  String(input || '').split(/[,\n]+/).map((x) => x.trim()).filter(Boolean).forEach((token) => {
    const c = normalizeCountryInput(token);
    if (!c) { errors.push(token); return; }
    if (!seen.has(c.iso3)) { seen.add(c.iso3); parsed.push(c); }
  });
  return { countries: parsed, errors };
}
