const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const activePast = {
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [2, 48] },
  properties: { statut: 'En cours', date_debut: '2000-01-01', date_fin: '2000-01-02' }
};
const activeFuture = {
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [2, 48] },
  properties: { statut: 'En cours', date_debut: '2999-01-01', date_fin: '2999-01-02' }
};

function setupWorker({ metadata, features = [activePast, activeFuture], fail = false } = {}) {
  let onMessage;
  let onAlarm;
  let fetchCount = 0;
  const broadcasts = [];
  const storage = {};
  if (metadata) {
    storage.paris_data_cache = JSON.stringify({ type: 'FeatureCollection', features: [activePast] });
    storage.paris_data_metadata = JSON.stringify({ fetchedAt: Date.now(), featureCount: 1, ...metadata });
  }
  const chrome = {
    runtime: {
      id: 'extension',
      onInstalled: { addListener() {} },
      onMessage: { addListener: fn => { onMessage = fn; } },
      sendMessage(message, callback) { broadcasts.push(message); callback(); }
    },
    storage: { local: {
      get(keys, callback) { callback(storage); },
      set(values) { Object.assign(storage, values); },
      remove() {}
    } },
    alarms: { onAlarm: { addListener: fn => { onAlarm = fn; } }, create() {} },
    tabs: {
      onRemoved: { addListener() {} },
      query(query, callback) { callback([{ id: 1, url: 'https://www.komoot.com/plan' }]); },
      sendMessage(tabId, message, callback) { broadcasts.push(message); callback(); }
    }
  };
  vm.runInNewContext(fs.readFileSync('service-worker.js', 'utf8'), {
    chrome, URL, AbortSignal,
    fetch() {
      fetchCount++;
      if (fail) return Promise.reject(new Error('Network unavailable'));
      return Promise.resolve({
        ok: true, url: 'https://opendata.paris.fr/data',
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify({ type: 'FeatureCollection', features }))
      });
    },
    console: { log() {}, warn() {} }
  });
  return {
    request: (type, payload) => new Promise(resolve => onMessage({ type, payload }, { id: 'extension' }, resolve)),
    alarm: () => onAlarm({ name: 'paris_refresh' }),
    broadcasts,
    storage,
    getFetchCount: () => fetchCount
  };
}

test('Paris data includes active records regardless of dates and skips inactive or unmappable records', async () => {
  const worker = setupWorker({ features: [
    activePast, activeFuture,
    { ...activePast, properties: { statut: 'Terminé' } },
    { ...activePast, geometry: null }
  ] });
  const response = await worker.request('GET_PARIS_DATA', { dateFilter: true });
  assert.equal(response.success, true);
  assert.deepEqual(Array.from(response.geojson.features, feature => feature.properties.date_debut), ['2000-01-01', '2999-01-01']);
  assert.equal(response.skippedFeatureCount, 1);
  assert.equal('dateFilter' in JSON.parse(worker.storage.paris_data_metadata), false);
});

test('old date-filtered caches are ignored and replaced with complete data', async () => {
  const worker = setupWorker({ metadata: { dateFilter: true } });
  assert.equal((await worker.request('GET_PARIS_STATUS')).metadata, null);
  const response = await worker.request('GET_PARIS_DATA');
  assert.equal(worker.getFetchCount(), 1);
  assert.equal(response.geojson.features.length, 2);
  assert.equal('dateFilter' in JSON.parse(worker.storage.paris_data_metadata), false);
});

test('date-filtered caches are not used as fallback when fetching fails', async () => {
  for (const forceRefresh of [false, true]) {
    const worker = setupWorker({ metadata: { dateFilter: true }, fail: true });
    const response = await worker.request('GET_PARIS_DATA', { forceRefresh });
    assert.equal(response.success, false);
    assert.equal(response.error, 'Network unavailable');
  }
});

test('unfiltered legacy caches remain available for offline fallback', async () => {
  const worker = setupWorker({ metadata: { dateFilter: false }, fail: true });
  const response = await worker.request('GET_PARIS_DATA', { forceRefresh: true });
  assert.equal(response.success, true);
  assert.equal(response.stale, true);
  assert.equal(response.geojson.features.length, 1);
});

test('requested and scheduled refreshes update the cache without broadcasts', async () => {
  const worker = setupWorker();
  const response = await worker.request('GET_PARIS_DATA', { forceRefresh: true });
  assert.equal(response.success, true);
  assert.equal(response.featureCount, 2);
  assert.equal(JSON.parse(worker.storage.paris_data_metadata).featureCount, 2);

  worker.alarm();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(worker.getFetchCount(), 2);
  assert.equal(JSON.parse(worker.storage.paris_data_cache).features.length, 2);
  assert.deepEqual(worker.broadcasts, []);
});
