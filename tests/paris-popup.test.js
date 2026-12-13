const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setupPopup(initialOverlays = [], preferences = {}, refreshResponse) {
  const html = fs.readFileSync('popup.html', 'utf8');
  const elements = {};
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    const listeners = {};
    elements[match[1]] = {
      style: {}, value: '', checked: false, textContent: '',
      addEventListener: (type, handler) => { listeners[type] = handler; },
      dispatch: type => listeners[type]()
    };
  }
  const messages = [];
  let overlays = initialOverlays.slice();
  const geojson = { type: 'FeatureCollection', features: [] };
  let savedPreferences;
  const chrome = {
    runtime: {
      sendMessage(message, callback) {
        messages.push(message);
        if (message.type === 'GET_PARIS_STATUS') {
          callback({ success: true, metadata: { featureCount: 1 } });
        } else if (message.type === 'GET_PARIS_DATA') {
          callback(message.payload?.forceRefresh && refreshResponse !== undefined
            ? refreshResponse
            : { success: true, geojson, featureCount: 0 });
        }
      },
      onMessage: { addListener() { throw new Error('Unexpected status subscription'); }, removeListener() {} }
    },
    storage: { local: {
      get: (keys, callback) => callback({ komootOverlay_prefs: preferences }),
      set: values => { savedPreferences = values.komootOverlay_prefs; }
    } },
    tabs: {
      query: (query, callback) => callback([{ id: 1 }]),
      sendMessage(tabId, message, callback) {
        messages.push(message);
        if (message.type === 'GET_OVERLAY_STATUS') {
          callback({ success: true, overlays });
        } else if (message.type === 'LOAD_GEOJSON') {
          overlays.push({ layerId: message.payload.layerId, visible: true });
          callback({ success: true });
        } else if (message.type === 'REMOVE_LAYER') {
          overlays = overlays.filter(overlay => overlay.layerId !== message.payload.layerId);
          callback({ success: true });
        } else {
          callback({ success: true });
        }
      }
    }
  };
  vm.runInNewContext(fs.readFileSync('popup.js', 'utf8'), {
    document: { readyState: 'complete', getElementById: id => elements[id] },
    chrome, console
  });
  return { elements, messages, getSavedPreferences: () => savedPreferences };
}

test('Paris controls load and remove the roadworks overlay', () => {
  const { elements, messages } = setupPopup();
  elements['paris-toggle'].checked = true;
  elements['paris-toggle'].dispatch('change');
  assert.equal(messages.find(message => message.type === 'GET_PARIS_DATA').payload, undefined);
  assert.equal(elements['paris-date-filter'], undefined);
  assert.equal(messages.find(message => message.type === 'LOAD_GEOJSON').payload.layerId, 'paris-roadworks');
  assert.equal(elements['overlay-on-btn'], undefined);
  assert.equal(elements['overlay-off-btn'], undefined);
  assert.equal(elements['diagnostics-btn'], undefined);
  assert.equal(elements['diagnostics-probe-checkbox'], undefined);

  elements['paris-toggle'].checked = false;
  elements['paris-toggle'].dispatch('change');
  assert.equal(messages.find(message => message.type === 'REMOVE_LAYER').payload.layerId, 'paris-roadworks');
});

test('paint settings target Paris rather than a legacy imported overlay', () => {
  const { elements, messages } = setupPopup([
    { layerId: 'paris-roadworks', visible: true },
    { layerId: 'user-old', visible: true }
  ]);
  elements['line-color-pick'].value = '#123456';
  elements['line-color-pick'].dispatch('input');
  assert.equal(messages.find(message => message.type === 'UPDATE_PAINT').payload.layerId, 'paris-roadworks');
});

test('refresh ignores a legacy date filter preference', () => {
  const { elements, messages, getSavedPreferences } = setupPopup([], { parisDateFilter: true });
  elements['paris-refresh-btn'].dispatch('click');
  const request = messages.find(message => message.type === 'GET_PARIS_DATA');
  assert.equal(request.payload.forceRefresh, true);
  assert.equal('dateFilter' in request.payload, false);
  elements['line-color-pick'].dispatch('input');
  assert.equal('parisDateFilter' in getSavedPreferences(), false);
});

test('refresh displays its response without subscribing to status broadcasts', () => {
  for (const [response, expectedInfo, expectedFooter] of [
    [{ success: true, featureCount: 12, fetchedAt: 0 }, '12 active records', 'Paris data refreshed: 12 features'],
    [{ success: true, featureCount: 5, fetchedAt: 0, stale: true }, 'Cached data: 5 records (stale', 'Using cached data (5 features'],
    [{ success: false, error: 'Network unavailable' }, 'Refresh failed: Paris data unavailable', 'Refresh failed: Network unavailable'],
    [null, 'Refresh failed: Paris data unavailable', 'Refresh failed: Unknown error']
  ]) {
    const { elements } = setupPopup([], {}, response);
    elements['paris-refresh-btn'].dispatch('click');
    assert.ok(elements['paris-info'].textContent.startsWith(expectedInfo));
    assert.ok(elements['feature-count'].textContent.startsWith(expectedFooter));
  }
});

test('paint settings do not select legacy overlays when Paris is absent', () => {
  const { elements, messages } = setupPopup([{ layerId: 'user-old', visible: true }]);
  elements['line-color-pick'].dispatch('input');
  assert.equal(messages.some(message => message.type === 'UPDATE_PAINT'), false);
});

test('restoring Paris makes layers hidden by the old visibility control visible', async () => {
  const listeners = new Map();
  const applied = [];
  const document = {
    readyState: 'complete',
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) { listeners.get(type)?.delete(handler); },
    dispatchEvent(event) {
      if (event.type === 'komootOverlay:request') {
        if (event.detail.action === 'applyOverlay') applied.push(event.detail.payload);
        this.dispatchEvent({
          type: 'komootOverlay:response',
          detail: { requestId: event.detail.requestId, payload: { ready: true } }
        });
      } else {
        for (const handler of [...(listeners.get(event.type) || [])]) handler(event);
      }
    }
  };
  const definitions = {
    'paris-roadworks': { sourceId: 'paris', geojson: {}, layers: [{ visible: false }, { visible: true }] },
    'user-old': { sourceId: 'old', geojson: {}, layers: [{ visible: false }] }
  };
  const chrome = {
    runtime: {
      sendMessage(message, callback) { callback({ success: true, tabId: 1 }); },
      onMessage: { addListener() {} }
    },
    storage: { local: { get(keys, callback) { callback({ komootOverlay_tab_1: JSON.stringify(definitions) }); } } }
  };
  vm.runInNewContext(fs.readFileSync('content.js', 'utf8'), {
    document, chrome, window: {},
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    setTimeout(callback, delay) { if (delay === 100) callback(); },
    clearTimeout() {}, setInterval() {}, clearInterval() {}, console
  });
  await new Promise(resolve => setImmediate(resolve));
  const paris = applied.find(overlay => overlay.layerId === 'paris-roadworks');
  const legacy = applied.find(overlay => overlay.layerId === 'user-old');
  assert.deepEqual(Array.from(paris.layers, layer => layer.visible), [true, true]);
  assert.equal(legacy.layers[0].visible, false);
});

test('SPA navigation reapplies each restored overlay with its own definition', async () => {
  const listeners = new Map();
  const applied = [];
  let navigate;
  const document = {
    readyState: 'complete',
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) { listeners.get(type)?.delete(handler); },
    dispatchEvent(event) {
      if (event.type === 'komootOverlay:request') {
        if (event.detail.action === 'getStatus') {
          this.dispatchEvent({
            type: 'komootOverlay:response',
            detail: { requestId: event.detail.requestId, payload: { ready: true } }
          });
        } else if (event.detail.action === 'applyOverlay') {
          applied.push(event.detail.payload);
          this.dispatchEvent({
            type: 'komootOverlay:response',
            detail: { requestId: event.detail.requestId, payload: { applied: true } }
          });
        }
      } else {
        for (const handler of [...(listeners.get(event.type) || [])]) handler(event);
      }
    }
  };
  const definitions = {
    paris: { sourceId: 'komoot-overlay:source:paris', geojson: { type: 'FeatureCollection', features: [] }, layers: [{ id: 'paris-layer' }] },
    legacy: { sourceId: 'komoot-overlay:source:legacy', geojson: { type: 'FeatureCollection', features: [] }, layers: [{ id: 'legacy-layer' }] }
  };
  const chrome = {
    runtime: {
      sendMessage(message, callback) { callback({ success: true, tabId: 1 }); },
      onMessage: { addListener() {} }
    },
    storage: { local: { get(keys, callback) { callback({ komootOverlay_tab_1: JSON.stringify(definitions) }); } } }
  };
  const window = {
    __komootOverlayBridge: {
      observeNavigation(handler) { navigate = handler; },
      _getMap() { return { on() {} }; }
    }
  };
  vm.runInNewContext(fs.readFileSync('content.js', 'utf8'), {
    document, chrome, window,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    setTimeout(callback, delay) { if (delay === 100) callback(); },
    clearTimeout() {}, setInterval() {}, clearInterval() {}, console
  });
  await new Promise(resolve => setImmediate(resolve));

  applied.length = 0;
  navigate();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(
    applied.map(payload => payload.layerId).sort(),
    ['legacy', 'paris']
  );
  assert.equal(applied.find(payload => payload.layerId === 'paris').sourceId, 'komoot-overlay:source:paris');
  assert.equal(applied.find(payload => payload.layerId === 'legacy').sourceId, 'komoot-overlay:source:legacy');
});

test('worker no longer accepts arbitrary URL fetch requests', () => {
  let onMessage;
  let fetched = false;
  const chrome = {
    runtime: { id: 'extension', onInstalled: { addListener() {} }, onMessage: { addListener: fn => { onMessage = fn; } } },
    alarms: { onAlarm: { addListener() {} }, create() {} },
    tabs: { onRemoved: { addListener() {} } }
  };
  vm.runInNewContext(fs.readFileSync('service-worker.js', 'utf8'), {
    chrome, fetch() { fetched = true; }, console
  });
  let response;
  onMessage({ type: 'FETCH_URL_GEOJSON', payload: { url: 'https://example.com/data' } },
    { id: 'extension' }, result => { response = result; });
  assert.equal(response.success, false);
  assert.equal(response.error, 'Unknown message type');
  assert.equal(fetched, false);
});
