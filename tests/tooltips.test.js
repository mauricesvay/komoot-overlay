const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function eventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) { listeners.get(type)?.delete(handler); },
    dispatchEvent(event) {
      for (const handler of [...(listeners.get(event.type) || [])]) handler(event);
    },
    count(type) { return listeners.get(type)?.size || 0; }
  };
}

function createMap() {
  const events = eventTarget();
  const sources = {};
  const layers = {};
  const map = {
    canvas: Object.assign(eventTarget(), { getBoundingClientRect: () => ({ left: 10, top: 20 }) }),
    features: [{ properties: { name: 'Road <works>' } }],
    isStyleLoaded: () => true,
    on: events.addEventListener,
    off: events.removeEventListener,
    emit: (type, event = {}) => events.dispatchEvent({ type, ...event }),
    count: events.count,
    getCanvas() { return this.canvas; },
    getSource: id => sources[id],
    addSource(id) { sources[id] = { setData() {} }; },
    removeSource(id) { delete sources[id]; },
    getLayer: id => layers[id],
    addLayer(layer) { layers[layer.id] = layer; },
    removeLayer(id) { delete layers[id]; },
    setLayoutProperty() {},
    setPaintProperty() {},
    queryRenderedFeatures(point, options) {
      this.lastQuery = { point: { ...point }, layers: [...options.layers] };
      return this.features;
    }
  };
  return map;
}

function setup(canvases = []) {
  const elements = {};
  const events = eventTarget();
  const document = Object.assign(events, {
    readyState: 'complete',
    querySelectorAll: () => canvases,
    getElementById: id => elements[id],
    createElement: () => ({ style: {}, offsetWidth: 100, offsetHeight: 40 }),
    head: { appendChild(element) { elements[element.id] = element; } },
    body: { appendChild(element) { elements[element.id] = element; } }
  });
  const map = createMap();
  const window = {
    maplibregl: { activeInstances: [map] },
    addEventListener() {},
    innerWidth: 1000,
    innerHeight: 800
  };
  let interval;
  const timeouts = [];
  const history = { pushState() {}, replaceState() {} };
  const context = {
    document, window, history,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    setTimeout(callback, delay) { timeouts.push({ callback, delay }); },
    setInterval(callback) { interval = callback; }, clearInterval() {},
    console: { log() {}, warn() {} }
  };
  vm.runInNewContext(fs.readFileSync('page-world.js', 'utf8'), context);
  function request(action, payload = {}) {
    let response;
    const handler = event => { response = event.detail; };
    document.addEventListener('komootOverlay:response', handler);
    document.dispatchEvent(new context.CustomEvent('komootOverlay:request', {
      detail: { requestId: 'request', action, payload }
    }));
    document.removeEventListener('komootOverlay:response', handler);
    return response;
  }
  function apply(id, config) {
    const response = request('applyOverlay', {
      layerId: id, sourceId: id + '-source', geojson: {}, layers: [{ id: id + '-layer' }], config
    });
    assert.equal(response.success, true, response.error);
  }
  function runTimeout(delay) {
    const index = timeouts.findIndex(timer => timer.delay === delay);
    assert.notEqual(index, -1, `No ${delay}ms timeout scheduled`);
    timeouts.splice(index, 1)[0].callback();
  }
  return { map, window, history, elements, apply, request, runTimeout, discover: () => interval() };
}

test('tooltips work for applied overlays regardless of legacy settings', () => {
  const { map, elements, apply } = setup();
  apply('first', { tooltipEnabled: false });
  apply('second');
  assert.equal(map.count('mousemove'), 1);
  assert.equal(map.canvas.count('mousemove'), 1);

  map.canvas.dispatchEvent({ type: 'mousemove', clientX: 30, clientY: 50 });
  assert.deepEqual(map.lastQuery, { point: { x: 20, y: 30 }, layers: ['first-layer', 'second-layer'] });
  assert.equal(elements['komoot-overlay-tooltip'].style.display, 'block');
  assert.match(elements['komoot-overlay-tooltip'].innerHTML, /Road &lt;works&gt;/);

  map.features = [];
  map.emit('mousemove', { point: { x: 1, y: 2 }, originalEvent: { clientX: 30, clientY: 50 } });
  assert.equal(elements['komoot-overlay-tooltip'].style.display, 'none');
});

test('tooltips follow canvas and map replacements without accumulating listeners', () => {
  const { map, window, elements, apply, discover } = setup();
  apply('restored', { tooltipEnabled: false });
  const oldCanvas = map.canvas;
  map.canvas = Object.assign(eventTarget(), { getBoundingClientRect: () => ({ left: 0, top: 0 }) });
  map.emit('style.load');
  assert.equal(oldCanvas.count('mousemove'), 0);
  assert.equal(map.canvas.count('mousemove'), 1);
  map.canvas.dispatchEvent({ type: 'mousemove', clientX: 30, clientY: 50 });
  assert.equal(elements['komoot-overlay-tooltip'].style.display, 'block');

  const replacement = createMap();
  window.maplibregl.activeInstances = [replacement];
  discover();
  assert.equal(map.count('mousemove'), 0);
  assert.equal(map.canvas.count('mousemove'), 0);
  assert.equal(replacement.count('mousemove'), 1);
  replacement.canvas.dispatchEvent({ type: 'mousemove', clientX: 30, clientY: 50 });
  assert.deepEqual(replacement.lastQuery.layers, ['restored-layer']);
});

test('discovery retries and navigation reapplies overlays to a replacement map', () => {
  const { map, window, history, apply, request, runTimeout } = setup();
  window.maplibregl.activeInstances = [];
  runTimeout(1000);
  assert.equal(request('getStatus').payload.hasMap, false);
  window.maplibregl.activeInstances = [map];
  runTimeout(500);
  assert.equal(request('getStatus').payload.ready, true);
  apply('restored');

  const replacement = createMap();
  map.isStyleLoaded = () => false;
  window.maplibregl.activeInstances = [replacement];
  history.pushState({}, '', '/new-route');
  runTimeout(250);
  assert.equal(window.__komootOverlayBridge._getMap(), replacement);
  assert.ok(replacement.getSource('restored-source'));
  assert.ok(replacement.getLayer('restored-layer'));
});

test('style reload restores active overlays but not removed overlays', () => {
  const { map, apply, request, runTimeout } = setup();
  apply('kept');
  apply('removed');
  assert.equal(request('removeOverlay', { layerId: 'removed' }).success, true);
  map.removeLayer('kept-layer');
  map.removeSource('kept-source');
  map.emit('style.load');
  assert.ok(map.getSource('kept-source'));
  assert.ok(map.getLayer('kept-layer'));
  assert.equal(map.getSource('removed-source'), undefined);
  runTimeout(100);
  map.removeLayer('kept-layer');
  map.removeSource('kept-source');
  map.emit('style.load');
  assert.ok(map.getLayer('kept-layer'));
});

test('map discovery prioritizes globals and falls back to canvas handles', () => {
  const canvasMap = createMap();
  const canvas = { __mapboxglMap: canvasMap };
  const { map, window, discover } = setup([canvas]);
  discover();
  assert.equal(window.__komootOverlayBridge._getMap(), map);

  delete window.maplibregl;
  discover();
  assert.equal(window.__komootOverlayBridge._getMap(), canvasMap);
});

test('map discovery validates React context maps against their canvas', () => {
  const map = createMap();
  const canvas = map.canvas;
  function Provider() {}
  Provider.displayName = '@komoot/MapGl.ContextProvider';
  const otherMap = createMap();
  canvas.__reactFiber$test = { type: Provider, memoizedProps: { mapGl: { map: otherMap } } };
  const { window, discover } = setup([canvas]);
  delete window.maplibregl;
  discover();
  assert.equal(window.__komootOverlayBridge._getMap(), null);

  canvas.__reactFiber$test.memoizedProps.mapGl.map = map;
  discover();
  assert.equal(window.__komootOverlayBridge._getMap(), map);
});
