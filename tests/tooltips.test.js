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
    getLayer: id => layers[id],
    addLayer(layer) { layers[layer.id] = layer; },
    setLayoutProperty() {},
    setPaintProperty() {},
    queryRenderedFeatures(point, options) {
      this.lastQuery = { point: { ...point }, layers: [...options.layers] };
      return this.features;
    }
  };
  return map;
}

function setup() {
  const elements = {};
  const events = eventTarget();
  const document = Object.assign(events, {
    readyState: 'complete',
    querySelectorAll: () => [],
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
  const context = {
    document, window, history: { pushState() {}, replaceState() {} },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    setTimeout() {}, setInterval(callback) { interval = callback; }, clearInterval() {},
    console: { log() {}, warn() {} }
  };
  vm.runInNewContext(fs.readFileSync('page-world.js', 'utf8'), context);
  function apply(id, config) {
    let response;
    const handler = event => { response = event.detail; };
    document.addEventListener('komootOverlay:response', handler);
    document.dispatchEvent(new context.CustomEvent('komootOverlay:request', {
      detail: {
        requestId: id,
        action: 'applyOverlay',
        payload: { layerId: id, sourceId: id + '-source', geojson: {}, layers: [{ id: id + '-layer' }], config }
      }
    }));
    document.removeEventListener('komootOverlay:response', handler);
    assert.equal(response.success, true, response.error);
  }
  return { map, window, elements, apply, discover: () => interval() };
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
