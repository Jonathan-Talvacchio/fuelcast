// Official EIA bulk downloads (no API key required).
// https://www.eia.gov/opendata/bulk-downloads.php
//
// The archives are intentionally streamed: PET.txt is hundreds of MB once
// decompressed, but we only retain the few series Fuelcast requests. "unzip"
// is available on the Ubuntu Actions runner; no third-party npm package needed.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BULK = 'https://www.eia.gov/opendata/bulk';
const MAX_ZIP_BYTES = 128 * 1024 * 1024;
const MAX_TEXT_BYTES = 1024 * 1024 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 120_000;

function boundedBytes(max, label) {
  let size = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      done(size > max ? new Error(`EIA bulk ${label}: exceeds size limit`) : null, chunk);
    },
  });
}

async function downloadArchive(dataset, path, fetchImpl) {
  const res = await fetchImpl(`${BULK}/${dataset}.zip`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    // This is the documented www.eia.gov download, not the authenticated API.
  });
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`EIA bulk ${dataset}: HTTP ${res.status}`);
  }
  await pipeline(Readable.fromWeb(res.body), boundedBytes(MAX_ZIP_BYTES, dataset), createWriteStream(path));
}

// Extract just the named member; never write untrusted ZIP paths to disk.
// Stream NDJSON, match exact series IDs, and await the unzip exit status
// (including CRC validation) before treating the download as successful.
export async function readBulkArchive(dataset, ids, { fetchImpl = fetch } = {}) {
  if (!['PET', 'STEO'].includes(dataset)) throw new Error('Unknown EIA bulk dataset');
  const dir = await mkdtemp(join(tmpdir(), 'fuelcast-eia-'));
  const path = join(dir, `${dataset}.zip`);
  const records = new Map();
  try {
    await downloadArchive(dataset, path, fetchImpl);
    const proc = spawn('unzip', ['-p', path, `${dataset}.txt`], {
      stdio: ['ignore', 'pipe', 'ignore'],
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // Resolve errors into values so a failure cannot become an unhandled
    // rejection while the stream is still being consumed.
    const exit = new Promise(resolve => {
      proc.once('error', error => resolve(error));
      proc.once('close', code => resolve(code === 0 ? null : new Error(`EIA bulk ${dataset}: unzip failed (${code})`)));
    });
    const limiter = boundedBytes(MAX_TEXT_BYTES, dataset);
    const lines = createInterface({ input: limiter, crlfDelay: Infinity });
    const streamed = pipeline(proc.stdout, limiter).then(() => null, error => error);
    try {
      for await (const line of lines) {
        if (!line) continue;
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new Error(`EIA bulk ${dataset}: oversized record`);
        // Skip irrelevant rows before JSON-parsing; their IDs are at the top
        // level. Parse retained records and check the ID again.
        const id = /"series_id"\s*:\s*"([^"]+)"/.exec(line)?.[1];
        if (!ids.has(id)) continue;
        const record = JSON.parse(line);
        if (record.series_id !== id || records.has(id)) throw new Error(`EIA bulk ${dataset}: duplicate/invalid series ${id}`);
        records.set(id, record);
      }
      const streamError = await streamed;
      const exitError = await exit;
      if (streamError || exitError) throw streamError || exitError;
      return records;
    } catch (error) {
      proc.kill();
      await streamed;
      await exit;
      throw error;
    } finally {
      lines.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function isoDate(p) {
  if (!/^\d{8}$/.test(p)) return null;
  const iso = `${p.slice(0, 4)}-${p.slice(4, 6)}-${p.slice(6)}`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === iso ? iso : null;
}
const isoMonth = p => /^\d{4}(0[1-9]|1[0-2])$/.test(p) ? `${p.slice(0, 4)}-${p.slice(4)}` : null;

function seriesRows(record, { units, monthly = false, start, fields, id }) {
  if (!record) return [];
  if (String(record.units).toLowerCase() !== units.toLowerCase() || !Array.isArray(record.data)) {
    throw new Error(`EIA bulk: unexpected units/shape for ${id}`);
  }
  const dates = new Set();
  const rows = [];
  for (const point of record.data) {
    if (!Array.isArray(point) || typeof point[0] !== 'string') throw new Error(`EIA bulk: invalid point in ${id}`);
    const period = (monthly ? isoMonth : isoDate)(point[0]);
    // EIA marks unavailable/withheld values as null or a nonnumeric string.
    const value = point[1] === null || point[1] === '' ? NaN : Number(point[1]);
    if (!period) throw new Error(`EIA bulk: invalid period in ${id}`);
    if (period < start || !Number.isFinite(value)) continue;
    if (dates.has(period)) throw new Error(`EIA bulk: duplicate date in ${id}`);
    dates.add(period);
    rows.push({ ...fields, period, value });
  }
  return rows.sort((a, b) => a.period.localeCompare(b.period));
}

// Return the same row fields as the API routes used in eia.mjs. Build a
// catalog of only the exact all-formulations retail and spot series, never
// substitute conventional/reformulated gasoline or one grade for another.
export function makeBulkGetter({ areaIds, products, outlookSeries, wholesaleSeries, fetchImpl = fetch, load = readBulkArchive }) {
  const retail = new Map();
  for (const duoarea of areaIds) for (const product of products) {
    const prefix = product === 'EPD2D' ? 'EMD' : 'EMM';
    const id = `PET.${prefix}_${product}_PTE_${duoarea}_DPG.W`;
    retail.set(id, { duoarea, product });
  }
  const spot = new Map(Object.entries(wholesaleSeries).map(([key, series]) => [`PET.${series}.D`, {
    series, units: key === 'wti' ? 'Dollars per Barrel' : 'Dollars per Gallon',
  }]));
  const outlook = new Map(outlookSeries.map(seriesId => [`STEO.${seriesId}.M`, { seriesId }]));
  let petRecords, steoRecords;
  const pet = () => petRecords ||= load('PET', new Set([...retail.keys(), ...spot.keys()]), { fetchImpl });
  const steo = () => steoRecords ||= load('STEO', new Set(outlook.keys()), { fetchImpl });
  const collect = (records, catalog, params, monthly, defaultUnits) => [...catalog].flatMap(([id, entry]) => {
    const { units = defaultUnits, ...fields } = entry;
    return seriesRows(records.get(id), { units, monthly, start: params.start, fields, id });
  });
  return async (route, params) => {
    if (route === 'petroleum/pri/gnd') return collect(await pet(), retail, params, false, 'Dollars per Gallon');
    if (route === 'petroleum/pri/spt') return collect(await pet(), spot, params, false, 'Dollars per Gallon');
    if (route === 'steo') return collect(await steo(), outlook, params, true, 'cents per gallon');
    throw new Error(`EIA bulk: unsupported route ${route}`);
  };
}
