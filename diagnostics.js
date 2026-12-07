/**
 * diagnostics.js — Opt-in, local-only diagnostic module for the Komoot GeoJSON Overlay.
 *
 * This script runs in the page's main world (injected by content.js) and performs
 * a series of compatibility checks on the active Komoot page.  Reports are sanitized:
 * no full URLs, tour IDs, coordinates, route contents, page text, cookies, or auth
 * data are included.  The user may inspect and explicitly export the report.
 * Diagnostic data is cleared when the tab closes or diagnostics are stopped.
 */

(function () {
  'use strict';

  // ---------- Public API --------------------------------------------------

  /**
   * Run a full diagnostic report on the current Komoot page.
   *
   * @param {object} options - Diagnostic options.
   * @param {boolean} options.runOverlayProbe - Whether to run an optional test overlay.
   * @returns {Promise<object>} A sanitized diagnostics report object.
   */
  function runDiagnostics(options) {
    options = options || {};

    var report = {
      completedAt: Date.now(),
      pageType: detectPageType(),
      checks: {}
    };

    // Check 1: Canvas presence, dimensions, and rendering context.
    report.checks.canvas = detectCanvas();

    // Check 2: Map-library identification evidence.
    report.checks.mapLibrary = detectMapLibrary();

    // Check 3: Read-only clues for locating a supported integration surface.
    report.checks.discoveryHints = detectDiscoveryHints();

    // Check 4: Main-world bridge responds with a usable map handle.
    report.checks.bridgeHandle = detectBridgeHandle();

    // Check 5: Optional overlay probe (only if explicitly enabled).
    report.checks.overlayProbe = { result: 'skipped', detail: '' };

    if (options.runOverlayProbe === true) {
      report.checks.overlayProbe = runOverlayProbe();
    }

    // Check 6: Style reload detection (passive observation only).
    report.checks.styleReloadDetection = detectStyleReload();

    return report;
  }

  // ---------- Page type detection -----------------------------------------

  /** Detect the current Komoot page type (route planner or tour edit). */
  function detectPageType() {
    var path = window.location.pathname;

    if (path === '/plan' || path.startsWith('/plan?')) {
      return 'plan';
    }

    // Match /tour/<id>/edit pattern.
    if (/^\/tour\/[^/]+\/edit(\/.*)?$/.test(path)) {
      return 'tour_edit';
    }

    return '/unknown';
  }

  // ---------- Canvas detection --------------------------------------------

  /** Detect Mapbox/MapLibre canvas presence, dimensions, and rendering context. */
  function detectCanvas() {
    var canvases = document.querySelectorAll('canvas');
    var mapCanvases = document.querySelectorAll('canvas.mapboxgl-canvas, canvas.maplibregl-canvas');

    if (mapCanvases.length === 0) {
      return {
        result: canvases.length > 0 ? 'inconclusive' : 'fail',
        detail: canvases.length > 0
          ? 'No Mapbox/MapLibre canvas identified (' + canvases.length + ' total canvases)'
          : 'No canvas found',
        canvasCount: canvases.length
      };
    }

    var primaryCanvas = mapCanvases[0];
    var width = primaryCanvas.width;
    var height = primaryCanvas.height;

    // Detect rendering context type.
    var ctx = primaryCanvas.getContext('webgl') || primaryCanvas.getContext('experimental-webgl');
    var glContext = ctx ? { type: 'webgl' } : null;

    if (!ctx) {
      ctx = primaryCanvas.getContext('webgl2') || primaryCanvas.getContext('webgl2');
      if (ctx) { glContext = { type: 'webgl2' }; }
    }

    var detail = mapCanvases.length + ' Mapbox/MapLibre canvas(es) found (' + canvases.length + ' total).';
    if (glContext) { detail += ' Rendering context: ' + glContext.type; }

    return {
      result: 'pass',
      detail: detail,
      canvasCount: mapCanvases.length,
      width: width,
      height: height,
      renderingContext: glContext ? glContext.type : 'none'
    };
  }

  // ---------- Map library detection ---------------------------------------

  /** Identify the map library used by Komoot (mapboxgl or maplibregl). */
  function detectMapLibrary() {
    // Check for global API (strongest evidence).
    if (typeof window.mapboxgl !== 'undefined') {
      var version = mapboxgl.version || 'unknown';

      // Check if we can access the Map constructor (confirms usable API).
      var apiConfirmed = typeof mapboxgl.Map === 'function';

      return {
        result: apiConfirmed ? 'pass' : 'inconclusive',
        detail: (apiConfirmed ? 'Confirmed Mapbox GL JS v' + version : 'mapboxgl global present but no usable API'),
        library: 'mapboxgl',
        version: version,
        apiConfirmed: apiConfirmed
      };
    }

    if (typeof window.maplibregl !== 'undefined') {
      var maplibreVersion = maplibregl.version || 'unknown';

      var apiConfirmed2 = typeof maplibregl.Map === 'function';

      return {
        result: apiConfirmed2 ? 'pass' : 'inconclusive',
        detail: (apiConfirmed2 ? 'Confirmed MapLibre GL JS v' + maplibreVersion : 'maplibregl global present but no usable API'),
        library: 'maplibregl',
        version: maplibreVersion,
        apiConfirmed: apiConfirmed2
      };
    }

    // Fallback: inspect script tags and canvas classes for clues (weaker evidence).
    var scripts = document.querySelectorAll('script[src]');
    var matchingScripts = [];

    for (var i = 0; i < scripts.length; i++) {
      var src = scripts[i].getAttribute('src') || '';

      // Sanitize: only keep origin and filename (no query strings or fragments).
      try {
        var url = new URL(src);

        if (/mapbox-gl|maplibre-gl/i.test(url.pathname)) {
          matchingScripts.push(url.origin + '/' + url.pathname.split('/').pop());
        }
      } catch (_) {
        // Skip scripts that can't be parsed as URLs.
      }
    }

    var mapboxCanvas = document.querySelector('canvas.mapboxgl-canvas');
    var maplibreCanvas = document.querySelector('canvas.maplibregl-canvas');

    if (matchingScripts.length > 0 || mapboxCanvas || maplibreCanvas) {
      var libraryHint = maplibreCanvas ? 'maplibregl' : (mapboxCanvas ? 'mapboxgl' : null);
      var evidence = [];
      if (libraryHint) evidence.push(libraryHint + ' canvas class found');
      if (matchingScripts.length > 0) {
        evidence.push(matchingScripts.length + ' matching script(s) found (origin/filename only): ' + matchingScripts.join(', '));
      }

      return {
        result: 'inconclusive',
        detail: evidence.join('; ') + '; no public map API exposed',
        library: libraryHint,
        version: null,
        apiConfirmed: false
      };
    }

    return { result: 'fail', detail: 'No mapboxgl/maplibregl global or matching scripts found.', library: null, version: null, apiConfirmed: false };
  }

  // ---------- Read-only map discovery hints -------------------------------

  /** Gather sanitized page clues without traversing objects or patching functions. */
  function detectDiscoveryHints() {
    function sanitizeHintToken(value) {
      return String(value)
        .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '[id]')
        .replace(/[0-9]{4,}/g, '[id]');
    }

    var globalCandidates = [];
    var globalNames = Object.getOwnPropertyNames(window);

    for (var i = 0; i < globalNames.length; i++) {
      var name = globalNames[i];
      if (!/(?:mapbox|maplibre|(?:^|[_$])map(?:$|[_$])|(?:^|[_$])map(?:instance|view|manager|canvas|engine|adapter|ref|handle|store|controller|provider)(?:$|[_$]))/i.test(name)) continue;
      if (/^(?:Weak)?Map$/i.test(name)) continue;

      try {
        var descriptor = Object.getOwnPropertyDescriptor(window, name);
        if (!descriptor) continue;

        var valueType = Object.prototype.hasOwnProperty.call(descriptor, 'value')
          ? typeof descriptor.value
          : 'accessor';
        globalCandidates.push(sanitizeHintToken(name) + ':' + valueType);
      } catch (_) {
        globalCandidates.push(sanitizeHintToken(name) + ':unavailable');
      }
    }

    var scriptAssets = [];
    function addScriptAsset(src) {
      if (!src) return;

      try {
        var url = new URL(src, window.location.href);
        var filename = url.pathname.split('/').pop();
        if (!filename) return;
        if (url.origin !== window.location.origin && !/mapbox|maplibre/i.test(filename)) return;

        var asset = url.origin + '/' + sanitizeHintToken(filename);
        if (scriptAssets.indexOf(asset) === -1) scriptAssets.push(asset);
      } catch (_) {
        // Ignore invalid resource URLs; never include the raw value in the report.
      }
    }

    var scripts = document.querySelectorAll('script[src]');
    for (var j = 0; j < scripts.length; j++) {
      addScriptAsset(scripts[j].getAttribute('src'));
    }

    if (window.performance && typeof window.performance.getEntriesByType === 'function') {
      var resources = window.performance.getEntriesByType('resource');
      for (var resourceIndex = 0; resourceIndex < resources.length; resourceIndex++) {
        if (resources[resourceIndex].initiatorType === 'script') {
          addScriptAsset(resources[resourceIndex].name);
        }
      }
    }

    var canvasAncestors = [];
    var mapCanvases = document.querySelectorAll('canvas.mapboxgl-canvas, canvas.maplibregl-canvas');
    var node = mapCanvases.length > 0 ? mapCanvases[0] : null;

    for (var depth = 0; node && depth < 6; depth++, node = node.parentElement) {
      var classes = [];
      if (node.classList) {
        for (var classIndex = 0; classIndex < node.classList.length && classes.length < 4; classIndex++) {
          var className = node.classList[classIndex];
          if (/^[A-Za-z0-9_-]{1,60}$/.test(className)) classes.push(sanitizeHintToken(className));
        }
      }
      canvasAncestors.push(node.tagName.toLowerCase() + (classes.length ? '.' + classes.join('.') : ''));
    }

    var visibleGlobalCandidates = globalCandidates.slice(0, 15);
    var visibleScriptAssets = scriptAssets.slice(0, 12);
    var detail = 'Window globals (name/type only): ' +
      (visibleGlobalCandidates.join(', ') || 'none') +
      (globalCandidates.length > visibleGlobalCandidates.length ? ', +' + (globalCandidates.length - visibleGlobalCandidates.length) + ' more' : '') +
      '; script assets (origin/filename): ' +
      (visibleScriptAssets.join(', ') || 'none') +
      (scriptAssets.length > visibleScriptAssets.length ? ', +' + (scriptAssets.length - visibleScriptAssets.length) + ' more' : '') +
      '; canvas ancestry (tag/class only): ' +
      (canvasAncestors.join(' > ') || 'no recognized map canvas');

    return {
      result: 'inconclusive',
      detail: detail,
      globalCandidates: visibleGlobalCandidates,
      globalCandidateCount: globalCandidates.length,
      scriptAssets: visibleScriptAssets,
      scriptAssetCount: scriptAssets.length,
      canvasAncestors: canvasAncestors
    };
  }

  // ---------- Bridge handle detection -------------------------------------

  /** Detect whether the main-world bridge provides a usable map handle. */
  function detectBridgeHandle() {
    if (typeof window.__komootOverlayBridge !== 'function' && typeof window.__komootOverlayBridge !== 'object') {
      return { result: 'fail', detail: 'Main-world bridge not available on this page' };
    }

    // Check if the bridge exposes a map instance.
    if (window.__komootOverlayBridge._getMap) {
      try {
        var mapInstance = window.__komootOverlayBridge._getMap();

        if (mapInstance) {
          var checks = [];

          // Check for key methods.
          if (typeof mapInstance.addSource === 'function') checks.push('addSource');
          if (typeof mapInstance.addLayer === 'function') checks.push('addLayer');
          if (typeof mapInstance.getSource === 'function') checks.push('getSource');
          if (typeof mapInstance.getLayer === 'function') checks.push('getLayer');
          if (typeof mapInstance.isStyleLoaded === 'function') checks.push('isStyleLoaded');
          if (typeof mapInstance.on === 'function') checks.push('.on()');

          // Check for bounds.
          var hasBounds = false;
          try { var b = mapInstance.getBounds(); if (b) hasBounds = true; } catch (_) {}

          return {
            result: 'pass',
            detail: 'Map handle accessible with methods: [' + checks.join(', ') + ']' + (hasBounds ? ', getBounds' : ''),
            methodsAvailable: checks,
            hasBounds: hasBounds
          };
        } else {
          return { result: 'not detected', detail: 'Bridge exists but no map handle returned' };
        }

      } catch (err) {
        return { result: 'fail', detail: 'Error accessing map handle: ' + err.message };
      }

    } else {
      return { result: 'not detected', detail: 'Bridge exists but does not expose _getMap()' };
    }
  }

  // ---------- Overlay probe -----------------------------------------------

  /** Run a temporary overlay probe (add and remove a test layer). */
  function runOverlayProbe() {
    var probeSourceId = 'komoot-overlay:probe:test-' + Date.now();
    var probeLayerIds = [];

    try {
      // Get the map instance via the bridge.
      if (!window.__komootOverlayBridge || !window.__komootOverlayBridge._getMap) {
        return { result: 'fail', detail: 'No map handle available for probe' };
      }

      var map = window.__komootOverlayBridge._getMap();

      if (!map || typeof map.addSource !== 'function') {
        return { result: 'fail', detail: 'Map does not support addSource (injection may not be possible)' };
      }

      // Add a small test GeoJSON (a single point).
      var testGeojson = { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] }, properties: { __probe__: true } }] };

      map.addSource(probeSourceId, { type: 'geojson', data: testGeojson });

      // Add a test layer.
      var probeLayerId = 'komoot-overlay:probe:test-layer-' + Date.now();

      try {
        map.addLayer({
          id: probeLayerId,
          type: 'circle',
          source: probeSourceId,
          paint: { 'circle-radius': 5, 'circle-color': '#ff0000' }
        });

        probeLayerIds.push(probeLayerId);

      } catch (addErr) {
        // Clean up the source if layer addition failed.
        try { map.removeSource(probeSourceId); } catch (_) {}

        return { result: 'fail', detail: 'Could not add test layer: ' + addErr.message };
      }

      // Verify the layer exists.
      var layerExists = map.getLayer ? !!map.getLayer(probeLayerId) : false;

      // Clean up: remove layer and source.
      try {
        if (probeLayerIds.length > 0) { map.removeLayer(probeLayerIds[0]); }
        map.removeSource(probeSourceId);

      } catch (cleanupErr) {
        console.warn('[komoot-overlay] Overlay probe cleanup error:', cleanupErr.message);
      }

      return {
        result: layerExists ? 'pass' : 'fail',
        detail: (layerExists ? 'Test overlay created, verified, and cleaned up successfully' : 'Could not verify test layer after addition')
      };

    } catch (err) {
      // Ensure cleanup even on unexpected errors.
      try {
        for (var i = 0; i < probeLayerIds.length; i++) { map.removeLayer(probeLayerIds[i]); }
        map.removeSource(probeSourceId);

      } catch (_) {}

      return { result: 'fail', detail: 'Probe failed: ' + err.message };
    }
  }

  // ---------- Style reload detection --------------------------------------

  /** Passively observe style reload events (does not alter page behavior). */
  function detectStyleReload() {
    // We passively check if the map supports style.load events.
    try {
      var bridge = window.__komootOverlayBridge;

      if (!bridge || !bridge._getMap) {
        return { result: 'not detected', detail: 'No map handle available' };
      }

      var map = bridge._getMap();

      if (!map) {
        return { result: 'not detected', detail: 'Bridge exists but no map handle returned' };
      }

      if (typeof map.on !== 'function') {
        return { result: 'inconclusive', detail: 'Map handle found but event listener support is unavailable' };
      }

      if (typeof map.once !== 'function') {
        return { result: 'inconclusive', detail: 'Map handle found but one-time event listeners are unavailable' };
      }

      if (typeof map.off !== 'function') {
        return { result: 'inconclusive', detail: 'Map handle found but event listener cleanup is unavailable' };
      }

      // Attempt to register a one-time style.load listener.
      var onStyleLoad = function () {};

      try {
        map.once('style.load', onStyleLoad);

        // Clean up immediately; this check reports listener capability, not a reload.
        setTimeout(function () { map.off('style.load', onStyleLoad); }, 100);

        return {
          result: 'pass',
          detail: 'Map supports style.load listeners; a reload was not observed during this run'
        };

      } catch (err) {
        return { result: 'fail', detail: 'Could not register style.load listener: ' + err.message };
      }

    } catch (err) {
      return { result: 'fail', detail: 'Error checking style reload support: ' + err.message };
    }
  }

  // ---------- Export to content script ------------------------------------

  window.__komootOverlayDiagnostics = {
    run: runDiagnostics
  };

  document.addEventListener('komootOverlay:request', function (event) {
    var detail = event.detail;
    if (!detail || detail.action !== 'runDiagnostics') return;

    var options = detail.payload || {};
    var report;
    try {
      report = runDiagnostics(options);
    } catch (err) {
      document.dispatchEvent(new CustomEvent('komootOverlay:response', {
        bubbles: true,
        detail: {
          requestId: detail.requestId,
          success: false,
          payload: {},
          error: err && err.message ? err.message : 'Diagnostics failed'
        }
      }));
      return;
    }

    document.dispatchEvent(new CustomEvent('komootOverlay:response', {
      bubbles: true,
      detail: {
        requestId: detail.requestId,
        success: true,
        payload: report,
        error: null
      }
    }));
  });

})();
