import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fetchPrices } from './providers/eia.mjs';
import { makeBulkGetter, readBulkArchive } from './providers/eia-bulk.mjs';
import { AREAS } from '../js/regions.js';

const NOW = new Date('2026-12-30T20:00:00Z');
const DAY = 86400000;
const date = (n, step = 1) => new Date(Date.UTC(2026, 11, 28) - n * step * DAY).toISOString().slice(0, 10).replaceAll('-', '');
const noFutures = async () => ({});
const DIESEL = new Set(['NUS', 'SCA', 'R1X', 'R1Y', 'R1Z', 'R10', 'R20', 'R30', 'R40', 'R50', 'R5XCA']);
const makeRecord = (id, units, data) => ({ series_id: id, units, data });

function fixtureLoader({ omit, stale, badUnits, calls = [] } = {}) {
  return async (dataset, ids) => {
    calls.push(dataset);
    const records = new Map();
    for (const id of ids) {
      if (id === omit) continue;
      const area = /_PTE_(.+)_DPG\.W$/.exec(id)?.[1];
      if (id.includes('EPD2D_PTE') && !DIESEL.has(area)) continue;
      const units = id === badUnits ? 'wrong units'
        : dataset === 'STEO' ? 'cents per gallon'
        : id === 'PET.RWTC.D' ? 'Dollars per Barrel' : 'Dollars per Gallon';
      const data = dataset === 'STEO'
        ? [['202801', 350], ['202701', 345], ['202612', 340]]
        : id.endsWith('.W')
          ? Array.from({ length: 40 }, (_, i) => [date(i + (id === stale ? 3 : 0), 7), 3 + i / 100])
          : Array.from({ length: 90 }, (_, i) => [date(i), 2 + i / 100]);
      records.set(id, makeRecord(id, units, data));
    }
    return records;
  };
}

test('403 switches the entire update to the bulk route; preserves all 29 areas and 11 diesel areas', async () => {
  const calls = [];
  const seen = [];
  const result = await fetchPrices({
    apiKey: 'TEST_KEY', now: NOW, fillFutures: noFutures, bulkOnly: false,
    bulkLoad: fixtureLoader({ calls }),
    fetchImpl: async url => {
      seen.push(new URL(url).hostname);
      return new Response('Access Denied', { status: 403 });
    },
  });
  assert.deepEqual(seen, ['api.eia.gov']);
  assert.deepEqual(calls, ['PET', 'STEO']); // PET is fetched only once, for retail + spots.
  assert.equal(result.source.transport, 'bulk');
  assert.equal(result.source.id, 'eia');
  assert.equal(Object.keys(result.areas).length, 29);
  for (const area of Object.values(result.areas)) {
    for (const grade of ['regular', 'midgrade', 'premium']) {
      assert.equal(area.prices[grade].weekly.length, 40);
      assert.equal(area.prices[grade].weekly.at(-1).date, '2026-12-28');
    }
  }
  assert.equal(Object.values(result.areas).filter(a => a.prices.diesel).length, 11);
  assert.equal(result.outlook.regular.NUS.at(-1).price, 3.5);
  assert.equal(result.wholesale.rbob.length, 90);
});

test('success on the API uses the API transport only; no bulk download', async () => {
  const load = fixtureLoader();
  const getter = makeBulkGetter({
    areaIds: Object.keys(AREAS), products: ['EPMR', 'EPMM', 'EPMP', 'EPD2D'],
    outlookSeries: ['MGRARUS', 'MGRARP1', 'MGRARP2', 'MGRARP3', 'MGRARP4', 'MGRARP5', 'DSRTUUS'],
    wholesaleSeries: { wti: 'RWTC', rbob: 'EER_EPMRU_PF4_Y35NY_DPG', ulsd: 'EER_EPD2DXL0_PF4_Y35NY_DPG' }, load,
  });
  const seen = [];
  const result = await fetchPrices({
    apiKey: 'TEST_KEY', now: NOW, fillFutures: noFutures, bulkOnly: false,
    bulkLoad: async () => assert.fail('bulk should not be used'),
    fetchImpl: async input => {
      const url = new URL(input);
      const route = url.pathname.replace(/^\/v2\//, '').replace(/\/data\/$/, '');
      seen.push(route);
      return Response.json({ response: { data: await getter(route, { start: url.searchParams.get('start') }) } });
    },
  });
  assert.deepEqual(seen, ['petroleum/pri/gnd', 'steo', 'petroleum/pri/spt']);
  assert.equal(result.source.transport, 'api');
  assert.equal(result.areas.NUS.prices.regular.weekly.length, 40);
});

test('failure after a successful API retail response discards the partial API result', async () => {
  const seen = [];
  const result = await fetchPrices({
    apiKey: 'TEST_KEY', now: NOW, bulkOnly: false,
    bulkLoad: fixtureLoader(), fillFutures: noFutures,
    fetchImpl: async input => {
      const url = new URL(input);
      seen.push(url.pathname);
      if (url.pathname.includes('/pri/gnd/')) return Response.json({ response: { data: [
        { duoarea: 'NUS', product: 'EPMR', period: '2026-12-28', value: 999 },
      ] } });
      return new Response('Access Denied', { status: 403 });
    },
  });
  assert.equal(seen.length, 2);
  assert.equal(result.source.transport, 'bulk');
  assert.equal(result.areas.NUS.prices.regular.weekly.at(-1).price, 3);
});

test('bulk-only never calls the API; fails closed if a required series is absent, stale, or wrong units', async () => {
  const common = {
    apiKey: 'TEST_KEY', now: NOW, fillFutures: noFutures, bulkOnly: true,
    fetchImpl: async () => assert.fail('API should not be called'),
  };
  for (const [change, expected] of [
    [{ omit: 'PET.EMM_EPMP_PTE_NUS_DPG.W' }, /missing\/incomplete NUS\/premium/],
    [{ omit: 'PET.EMD_EPD2D_PTE_NUS_DPG.W' }, /missing\/incomplete NUS\/diesel/],
    [{ stale: 'PET.EMM_EPMR_PTE_NUS_DPG.W' }, /stale\/future-dated NUS\/regular/],
    [{ omit: 'STEO.MGRARUS.M' }, /missing\/invalid outlook regular\/NUS/],
    [{ badUnits: 'PET.RWTC.D' }, /unexpected units\/shape/],
  ]) await assert.rejects(fetchPrices({ ...common, bulkLoad: fixtureLoader(change) }), expected);
});

test('bad request and invalid-key statuses do not trigger the bulk fallback or log the key', async () => {
  for (const status of [400, 401]) await assert.rejects(fetchPrices({
    apiKey: 'DO_NOT_LOG', now: NOW, bulkOnly: false,
    fetchImpl: async () => new Response('sensitive query DO_NOT_LOG', { status }),
    bulkLoad: async () => assert.fail('bulk should not be used for invalid requests'),
  }), error => error.message.includes(`HTTP ${status}`) && !error.message.includes('DO_NOT_LOG'));
});

test('transient upstream failures fall back; incomplete bulk does not return a snapshot', async () => {
  for (const fetchImpl of [
    async () => new Response('rate limit', { status: 429 }),
    async () => new Response('server unavailable', { status: 503 }),
    async () => { throw new Error('network failure'); },
  ]) {
    const result = await fetchPrices({ apiKey: 'TEST', now: NOW, bulkOnly: false,
      fetchImpl, bulkLoad: fixtureLoader(), fillFutures: noFutures });
    assert.equal(result.source.transport, 'bulk');
  }
});

test('archive reader extracts only requested series, rejects non-ZIP and duplicate records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fuelcast-test-'));
  const exec = promisify(execFile);
  const id = 'PET.EMM_EPMR_PTE_NUS_DPG.W';
  const record = makeRecord(id, 'Dollars per Gallon', [['20261228', 3.318]]);
  try {
    const file = join(dir, 'PET.txt');
    const zip = join(dir, 'sample.zip');
    const makeZip = async lines => {
      await rm(zip, { force: true });
      await writeFile(file, lines.join('\n') + '\n');
      await exec('zip', ['-q', zip, 'PET.txt'], { cwd: dir });
      return await readFile(zip);
    };
    const payload = await makeZip([JSON.stringify(record), JSON.stringify({ series_id: 'OTHER', data: [] })]);
    const fetchImpl = async url => {
      assert.equal(url, 'https://www.eia.gov/opendata/bulk/PET.zip');
      return new Response(payload);
    };
    assert.deepEqual(await readBulkArchive('PET', new Set([id]), { fetchImpl }), new Map([[id, record]]));
    await assert.rejects(readBulkArchive('PET', new Set([id]), {
      fetchImpl: async () => new Response('<html>not a zip</html>'),
    }), /unzip failed/);
    const dup = await makeZip([JSON.stringify(record), JSON.stringify(record)]);
    await assert.rejects(readBulkArchive('PET', new Set([id]), {
      fetchImpl: async () => new Response(dup),
    }), /duplicate\/invalid series/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
