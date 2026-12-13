const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setupPopup(initialOverlays = []) {
  const html = fs.readFileSync('popup.html', 'utf8');
  const elements = {};
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    const listeners = {};
    const classes = new Set();
    elements[match[1]] = {
      style: {}, value: '', checked: false, textContent: '',
      classList: {
        add: name => classes.add(name),
        remove: name => classes.delete(name),
        contains: name => classes.has(name)
      },
      addEventListener: (type, handler) => { listeners[type] = handler; },
      dispatch: type => listeners[type]()
    };
  }
  const messages = [];
  let overlays = initialOverlays.slice();
  const geojson = { type: 'FeatureCollection', features: [] };
  const chrome = {
    runtime: {
      sendMessage(message, callback) {
        messages.push(message);
        if (message.type === 'GET_PARIS_STATUS') {
          callback({ success: true, metadata: { featureCount: 1 } });
        } else if (message.type === 'GET_PARIS_DATA') {
          callback({ success: true, geojson, featureCount: 0 });
        }
      },
      onMessage: { addListener() {}, removeListener() {} }
    },
    storage: { local: { get: (keys, callback) => callback({}), set() {} } },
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
  return { elements, messages };
}

test('Paris controls load and remove the roadworks overlay', () => {
  const { elements, messages } = setupPopup();
  elements['paris-toggle'].checked = true;
  elements['paris-toggle'].dispatch('change');
  assert.equal(messages.find(message => message.type === 'GET_PARIS_DATA').payload.dateFilter, false);
  assert.equal(messages.find(message => message.type === 'LOAD_GEOJSON').payload.layerId, 'paris-roadworks');
  assert.equal(elements['overlay-on-btn'].classList.contains('active'), true);

  elements['paris-toggle'].checked = false;
  elements['paris-toggle'].dispatch('change');
  assert.equal(messages.find(message => message.type === 'REMOVE_LAYER').payload.layerId, 'paris-roadworks');
});

test('visibility controls select Paris rather than a legacy imported overlay', () => {
  const { elements, messages } = setupPopup([
    { layerId: 'paris-roadworks', visible: true },
    { layerId: 'user-old', visible: true }
  ]);
  elements['overlay-off-btn'].dispatch('click');
  assert.equal(messages.find(message => message.type === 'SET_LAYER_VISIBILITY').payload.layerId, 'paris-roadworks');
});

test('Paris date filter and refresh request filtered data', () => {
  const { elements, messages } = setupPopup();
  elements['paris-date-filter'].checked = true;
  elements['paris-date-filter'].dispatch('change');
  elements['paris-refresh-btn'].dispatch('click');
  const requests = messages.filter(message => message.type === 'GET_PARIS_DATA');
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.payload.dateFilter, true);
    assert.equal(request.payload.forceRefresh, true);
  }
});

test('visibility controls do not select legacy overlays when Paris is absent', () => {
  const { elements, messages } = setupPopup([{ layerId: 'user-old', visible: true }]);
  elements['overlay-on-btn'].dispatch('click');
  assert.equal(messages.some(message => message.type === 'SET_LAYER_VISIBILITY'), false);
  assert.equal(elements['feature-count'].textContent, 'No overlay loaded on this tab.');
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
