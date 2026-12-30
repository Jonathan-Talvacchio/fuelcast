// EIA (U.S. Energy Information Administration) data provider.
// Free API: https://www.eia.gov/opendata/  (get a key at https://www.eia.gov/opendata/register.php)
//
// Emits the normalized shape described in scripts/providers/README.md.

import { AREAS, GRADES } from '../../js/regions.js';
import { extendWithFutures } from './futures.mjs';
import { makeBulkGetter } from './eia-bulk.mjs';
import { LIMITS } from '../../js/health.js';

const BASE = 'https://api.eia.gov/v2';
// The site uses ~13 weeks; 40 keeps `backtest.mjs --site-data` (26-report warm-up) working.
const WEEKS_OF_HISTORY = 40;
const WHOLESALE_DAYS = 90;

// STEO series ids (cents/gal) by outlook family and PADD.
const OUTLOOK_SERIES = {
  regular: { NUS: 'MGRARUS', R10: 'MGRARP1', R20: 'MGRARP2', R30: 'MGRARP3', R40: 'MGRARP4', R50: 'MGRARP5' },
  diesel:  { NUS: 'DSRTUUS' },   // on-highway diesel retail, U.S. average
};

const WHOLESALE_SERIES = {
  wti:  'RWTC',                        // Cushing, OK WTI spot, $/bbl
  rbob: 'EER_EPMRU_PF4_Y35NY_DPG',     // NY Harbor conventional regular gasoline spot, $/gal
  ulsd: 'EER_EPD2DXL0_PF4_Y35NY_DPG',  // NY Harbor ultra-low-sulfur diesel spot, $/gal
};

class EiaUnavailableError extends Error {}

async function eiaGet(route, params, apiKey, fetchImpl) {
  const rows = [];
  for (let offset = 0; ; offset += 5000) {
    const url = new URL(`${BASE}/${route}/data/`);
    url.searchParams.set('api_key', apiKey);
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) v.forEach(x => url.searchParams.append(k, x));
      else url.searchParams.set(k, v);
    }
    url.searchParams.set('length', 5000);
    url.searchParams.set('offset', offset);
    let res;
    try {
      res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
    } catch {
      // Never log a request URL or raw body: the API key is in the query.
      throw new EiaUnavailableError(`EIA ${route}: network request failed or timed out`);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const message = `EIA ${route} HTTP ${res.status}`;
      if (res.status === 403 || res.status === 429 || res.status >= 500) throw new EiaUnavailableError(message);
      throw new Error(message);
    }
    const json = await res.json();
    if (json.error) throw new Error(`EIA ${route}: API returned an error`);
    const page = json.response && json.response.data;
    if (!Array.isArray(page)) throw new Error(`EIA ${route}: unexpected response shape`);
    rows.push(...page);
    if (page.length < 5000) break;
  }
  return rows;
}

const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const byDateAsc = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

// Prefer the existing API. If the upstream service is unavailable, start
// again from the official bulk dataset (no partial API/bulk mixing).
// EIA_BULK_ONLY=1 is a deliberate read-only smoke-test/operational override.
export async function fetchPrices({
  apiKey, fetchImpl = fetch, bulkOnly = process.env.EIA_BULK_ONLY === '1',
  bulkLoad, fillFutures = extendWithFutures, now = new Date(),
}) {
  if (!bulkOnly) {
    try {
      return await fetchFrom((route, params) => eiaGet(route, params, apiKey, fetchImpl), 'api', now, fillFutures);
    } catch (error) {
      if (!(error instanceof EiaUnavailableError)) throw error;
      console.warn(`${error.message}; using EIA's official bulk downloads`);
    }
  }
  const get = makeBulkGetter({
    areaIds: Object.keys(AREAS), products: Object.values(GRADES).map(g => g.product),
    outlookSeries: Object.values(OUTLOOK_SERIES).flatMap(Object.values),
    wholesaleSeries: WHOLESALE_SERIES, fetchImpl, load: bulkLoad,
  });
  return fetchFrom(get, 'bulk', now, fillFutures);
}

async function fetchFrom(get, transport, now, fillFutures) {
  const areaIds = Object.keys(AREAS);
  const productToGrade = Object.fromEntries(Object.entries(GRADES).map(([g, x]) => [x.product, g]));
  const start = new Date(now.getTime() - (WEEKS_OF_HISTORY + 2) * 7 * 86400000).toISOString().slice(0, 10);

  // 1. Weekly retail prices, every grade, every area, in one paginated call.
  const weeklyRows = await get('petroleum/pri/gnd', {
    frequency: 'weekly',
    'data[0]': 'value',
    'facets[product][]': Object.values(GRADES).map(g => g.product),
    'facets[duoarea][]': areaIds,
    start,
    'sort[0][column]': 'period',
    'sort[0][direction]': 'asc',
  });

  const areas = {};
  for (const id of areaIds) {
    areas[id] = { name: AREAS[id].name, kind: AREAS[id].kind, padd: AREAS[id].padd, prices: {} };
  }
  for (const r of weeklyRows) {
    const a = areas[r.duoarea];
    const grade = productToGrade[r.product];
    const price = num(r.value);
    if (!a || !grade || !Number.isFinite(price)) continue;
    (a.prices[grade] ||= { weekly: [] }).weekly.push({ date: r.period, price });
  }
  for (const a of Object.values(areas)) {
    for (const [grade, p] of Object.entries(a.prices)) {
      p.weekly.sort(byDateAsc);
      p.weekly = p.weekly.slice(-WEEKS_OF_HISTORY);
      if (p.weekly.length < 8) delete a.prices[grade];   // not really reported for this area
    }
  }

  // 2. Monthly outlook (STEO), cents → dollars, keyed by outlook family then PADD.
  const allSeries = Object.values(OUTLOOK_SERIES).flatMap(m => Object.values(m));
  const outlookRows = await get('steo', {
    frequency: 'monthly',
    'data[0]': 'value',
    'facets[seriesId][]': allSeries,
    start: shiftMonth(now.toISOString().slice(0, 7), -12),
    'sort[0][column]': 'period',
    'sort[0][direction]': 'asc',
  });
  const seriesToKey = {};
  for (const [family, map] of Object.entries(OUTLOOK_SERIES)) {
    for (const [padd, sid] of Object.entries(map)) seriesToKey[sid] = [family, padd];
  }
  const outlook = {};
  for (const r of outlookRows) {
    const key = seriesToKey[r.seriesId];
    const price = num(r.value) / 100;
    if (!key || !Number.isFinite(price)) continue;
    const [family, padd] = key;
    ((outlook[family] ||= {})[padd] ||= []).push({ month: r.period, price });
  }
  for (const fam of Object.values(outlook)) {
    for (const list of Object.values(fam)) list.sort((a, b) => a.month.localeCompare(b.month));
  }

  // 3. Daily wholesale spot prices.
  const spotRows = await get('petroleum/pri/spt', {
    frequency: 'daily',
    'data[0]': 'value',
    'facets[series][]': Object.values(WHOLESALE_SERIES),
    start: new Date(now.getTime() - (WHOLESALE_DAYS + 40) * 86400000).toISOString().slice(0, 10),
    'sort[0][column]': 'period',
    'sort[0][direction]': 'asc',
  });
  const seriesToSpot = Object.fromEntries(Object.entries(WHOLESALE_SERIES).map(([k, s]) => [s, k]));
  const wholesale = Object.fromEntries(Object.keys(WHOLESALE_SERIES).map(k => [k, []]));
  for (const r of spotRows) {
    const k = seriesToSpot[r.series];
    const price = num(r.value);
    if (k && Number.isFinite(price)) wholesale[k].push({ date: r.period, price });
  }
  for (const k of Object.keys(wholesale)) wholesale[k].sort(byDateAsc);
  // EIA posts spot prices weekly; fill the days since from NYMEX futures.
  // The fallback may not publish a partial/stale snapshot just because its
  // ZIP downloaded successfully. Check the existing coverage and freshness
  // contract before extending wholesale with estimated futures prices.
  if (transport === 'bulk') validateBulk(areas, outlook, wholesale, now);
  const futures = await fillFutures(wholesale);
  for (const [k, f] of Object.entries(futures)) {
    console.log(`Wholesale: ${k} ${f.error ? `futures skipped (${f.symbol}: ${f.error})` : `+${f.added}d from ${f.symbol}`}`);
  }
  for (const k of Object.keys(wholesale)) wholesale[k] = wholesale[k].slice(-WHOLESALE_DAYS);

  return {
    generatedAt: now.toISOString(),
    source: {
      id: 'eia',
      name: 'U.S. Energy Information Administration',
      url: 'https://www.eia.gov/petroleum/gasdiesel/',
      cadence: 'weekly',
      transport,
      futures,
      note: 'Weekly retail prices for regular, midgrade and premium gasoline (all formulations) and on-highway diesel, posted Mondays. Outlook from the EIA Short-Term Energy Outlook. Wholesale from EIA daily spot prices, with the days since EIA posted them estimated from NYMEX futures.' +
        (transport === 'bulk' ? ' Retrieved from official EIA bulk files.' : ''),
    },
    grades: Object.fromEntries(Object.entries(GRADES).map(([g, x]) => [g, { name: x.name, lead: x.lead, outlook: x.outlook }])),
    areas,
    outlook,
    wholesale,
  };
}

// All 29 areas had the three gasoline grades in the last successful API
// snapshot. Diesel is published for these 11 areas; other areas may fall back
// to their PADD, as before (and may gain a series in the future).
const DIESEL_AREAS = ['NUS', 'SCA', 'R1X', 'R1Y', 'R1Z', 'R10', 'R20', 'R30', 'R40', 'R50', 'R5XCA'];
function validateBulk(areas, outlook, wholesale, now) {
  const day = 86400000;
  const fresh = (label, series, min, maxDays) => {
    if (!Array.isArray(series) || series.length < min) throw new Error(`EIA bulk: missing/incomplete ${label}`);
    if (series.some(p => !Number.isFinite(p.price) || p.price <= 0 ||
        !/^\d{4}-\d{2}-\d{2}$/.test(p.date) || !Number.isFinite(Date.parse(p.date)))) {
      throw new Error(`EIA bulk: invalid ${label}`);
    }
    const age = (now.getTime() - Date.parse(series.at(-1).date)) / day;
    if (age < 0 || age >= maxDays + 1) throw new Error(`EIA bulk: stale/future-dated ${label} (${series.at(-1).date})`);
  };
  for (const id of Object.keys(AREAS)) {
    for (const grade of ['regular', 'midgrade', 'premium', ...(DIESEL_AREAS.includes(id) ? ['diesel'] : [])]) {
      fresh(`${id}/${grade}`, areas[id].prices[grade]?.weekly, 8, LIMITS.retailDays);
    }
  }
  for (const key of Object.keys(WHOLESALE_SERIES)) fresh(key, wholesale[key], 60, LIMITS.spotDays);
  const nextMonth = shiftMonth(now.toISOString().slice(0, 7), 1);
  for (const [family, series] of Object.entries(OUTLOOK_SERIES)) for (const padd of Object.keys(series)) {
    const points = outlook[family]?.[padd];
    if (!points?.length || points.at(-1).month < nextMonth ||
        points.some(p => !/^\d{4}-\d{2}$/.test(p.month) || !Number.isFinite(p.price) || p.price <= 0)) {
      throw new Error(`EIA bulk: missing/invalid outlook ${family}/${padd}`);
    }
  }
}

function shiftMonth(yyyyMm, delta) {
  const [y, m] = yyyyMm.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}
