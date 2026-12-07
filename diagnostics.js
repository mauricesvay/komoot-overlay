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

    // Check 5: Inspect overlays previously registered by this extension.
    report.checks.overlayState = detectOverlayState();

    // Check 6: Optional temporary rendering probe (only if explicitly enabled).
    report.checks.overlayProbe = { result: 'skipped', detail: '' };

    // Check 7: Style listener capability (passive observation only).
    report.checks.styleReloadDetection = detectStyleReload();

    if (options.runOverlayProbe === true) {
      return runOverlayProbe().then(function (probeResult) {
        report.checks.overlayProbe = probeResult;
        return report;
      });
    }

    return Promise.resolve(report);
  }

  // ---------- Page type detection -----------------------------------------

  /** Detect the current Komoot page type (route planner or tour edit). */
  function detectPageType() {
    var path = window.location.pathname.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/)/i, '');

    if (/^\/plan(?:\/|$)/.test(path)) {
      return 'plan';
    }

    // Match /tour/<id>/edit pattern.
    if (/^\/tour\/[^/]+\/edit(?:\/|$)/.test(path)) {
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

  /** Inspect extension overlays without exposing IDs, properties, or coordinates. */
  function detectOverlayState() {
    var bridge = window.__komootOverlayBridge;
    if (!bridge || typeof bridge._getOverlayDiagnostics !== 'function') {
      return { result: 'inconclusive', detail: 'Overlay state inspection is unavailable' };
    }

    try {
      var state = bridge._getOverlayDiagnostics();
      if (!state || !state.ready) {
        return { result: 'inconclusive', detail: 'Map is not ready for overlay inspection' };
      }

      if (!state.overlayCount) {
        return { result: 'not detected', detail: 'No extension overlay is registered on the active map' };
      }

      var sourceCount = 0;
      var missingSources = 0;
      var unavailableSourceChecks = 0;
      var featureCount = 0;
      var totalLayers = 0;
      var existingLayers = 0;
      var missingLayers = 0;
      var unavailableLayerChecks = 0;
      var hiddenLayers = 0;
      var unavailableVisibilityChecks = 0;
      var zeroOpacityLayers = 0;
      var unavailableOpacityChecks = 0;
      var renderedFeatureCount = 0;
      var renderQueryUnavailable = false;

      for (var i = 0; i < state.overlays.length; i++) {
        var overlay = state.overlays[i];
        if (overlay.sourcePresent === true) sourceCount++;
        else if (overlay.sourcePresent === false) missingSources++;
        else unavailableSourceChecks++;
        if (typeof overlay.featureCount === 'number') featureCount += overlay.featureCount;

        for (var j = 0; j < overlay.layers.length; j++) {
          var layer = overlay.layers[j];
          totalLayers++;
          if (layer.exists === true) existingLayers++;
          else if (layer.exists === false) missingLayers++;
          else unavailableLayerChecks++;
          if (layer.visibility === 'none') hiddenLayers++;
          else if (layer.visibility === 'unknown') unavailableVisibilityChecks++;
          if (layer.opacity === 0) zeroOpacityLayers++;
          else if (layer.opacity === null) unavailableOpacityChecks++;
          if (typeof layer.renderedFeatures === 'number') {
            renderedFeatureCount += layer.renderedFeatures;
          } else {
            renderQueryUnavailable = true;
          }
        }
      }

      var result = 'inconclusive';
      if (missingSources > 0 || missingLayers > 0 || hiddenLayers > 0 || zeroOpacityLayers > 0) {
        result = 'fail';
      } else if (renderedFeatureCount > 0) {
        result = 'pass';
      }

      var detail = state.overlayCount + ' overlay(s); ' +
        featureCount + ' GeoJSON feature(s); ' +
        sourceCount + '/' + state.overlayCount + ' sources present (' + missingSources + ' missing, ' + unavailableSourceChecks + ' unchecked); ' +
        existingLayers + '/' + totalLayers + ' layers present (' + missingLayers + ' missing, ' + unavailableLayerChecks + ' unchecked); ' +
        hiddenLayers + ' hidden, ' + zeroOpacityLayers + ' with zero opacity; ' +
        renderedFeatureCount + ' rendered feature(s) in the current viewport';

      if (unavailableVisibilityChecks > 0) detail += '; ' + unavailableVisibilityChecks + ' visibility check(s) unavailable';
      if (unavailableOpacityChecks > 0) detail += '; ' + unavailableOpacityChecks + ' opacity check(s) unavailable';
      if (renderQueryUnavailable) detail += '; some render queries unavailable';
      if (result === 'inconclusive' && !renderQueryUnavailable && renderedFeatureCount === 0) {
        detail += '; loaded geometry may be outside the viewport or empty';
      }

      return { result: result, detail: detail };
    } catch (err) {
      return { result: 'fail', detail: 'Could not inspect active overlays: ' + err.message };
    }
  }

  // ---------- Overlay probe -----------------------------------------------

  /** Add a temporary marker at map center and confirm it reaches rendered output. */
  function runOverlayProbe() {
    var bridge = window.__komootOverlayBridge;
    var map = bridge && typeof bridge._getMap === 'function' ? bridge._getMap() : null;
    if (!map) return Promise.resolve({ result: 'fail', detail: 'No map handle available for probe' });

    var requiredMethods = ['isStyleLoaded', 'getCenter', 'project', 'queryRenderedFeatures', 'triggerRepaint', 'addSource', 'getSource', 'addLayer', 'getLayer', 'removeLayer', 'removeSource', 'on', 'off'];
    var missingMethods = [];
    for (var i = 0; i < requiredMethods.length; i++) {
      if (typeof map[requiredMethods[i]] !== 'function') missingMethods.push(requiredMethods[i]);
    }
    if (missingMethods.length > 0) {
      return Promise.resolve({
        result: 'inconclusive',
        detail: 'Render probe requires unsupported map methods: ' + missingMethods.join(', ')
      });
    }

    try {
      if (!map.isStyleLoaded()) {
        return Promise.resolve({ result: 'inconclusive', detail: 'Map style is not loaded; no probe resources were added' });
      }
    } catch (err) {
      return Promise.resolve({ result: 'fail', detail: 'Could not check map readiness: ' + err.message });
    }

    var center;
    try {
      center = map.getCenter();
      if (!center || !isFinite(center.lng) || !isFinite(center.lat)) {
        return Promise.resolve({ result: 'fail', detail: 'Map returned an invalid center; no probe resources were added' });
      }
    } catch (err) {
      return Promise.resolve({ result: 'fail', detail: 'Could not read map center: ' + err.message });
    }

    var probeId = Date.now() + '-' + Math.random().toString(36).substr(2, 8);
    var probeSourceId = 'komoot-overlay:probe:source:' + probeId;
    var probeLayerId = 'komoot-overlay:probe:layer:' + probeId;
    var sourceCreated = false;
    var layerCreated = false;
    var renderListenerRegistered = false;
    var listenerCleanupFailed = false;

    function cleanUp(result) {
      var cleanupErrors = [];
      try {
        if (layerCreated && map.getLayer(probeLayerId)) map.removeLayer(probeLayerId);
        if (layerCreated && map.getLayer(probeLayerId)) cleanupErrors.push('layer');
      } catch (_) {
        cleanupErrors.push('layer');
      }
      try {
        if (sourceCreated && map.getSource(probeSourceId)) map.removeSource(probeSourceId);
        if (sourceCreated && map.getSource(probeSourceId)) cleanupErrors.push('source');
      } catch (_) {
        cleanupErrors.push('source');
      }
      if (listenerCleanupFailed) cleanupErrors.push('render listener');

      result.sourceCreated = sourceCreated;
      result.layerCreated = layerCreated;
      result.rendered = result.rendered === true;
      result.cleanup = cleanupErrors.length === 0 ? 'pass' : 'fail';
      result.detail += cleanupErrors.length === 0
        ? '; temporary resources removed'
        : '; cleanup failed for ' + cleanupErrors.join(', ');
      if (cleanupErrors.length > 0) result.result = 'fail';
      return result;
    }

    try {
      map.addSource(probeSourceId, {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [center.lng, center.lat] },
            properties: { __komootOverlayProbe: true }
          }]
        }
      });
      sourceCreated = !!map.getSource(probeSourceId);
    } catch (err) {
      return Promise.resolve(cleanUp({ result: 'fail', detail: 'Could not add temporary source: ' + err.message }));
    }
    if (!sourceCreated) {
      return Promise.resolve(cleanUp({ result: 'fail', detail: 'Map did not retain the temporary source' }));
    }

    try {
      map.addLayer({
        id: probeLayerId,
        type: 'circle',
        source: probeSourceId,
        layout: { visibility: 'visible' },
        paint: {
          'circle-radius': 14,
          'circle-color': '#ff00ff',
          'circle-opacity': 1,
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 2
        }
      });
      layerCreated = !!map.getLayer(probeLayerId);
    } catch (err) {
      return Promise.resolve(cleanUp({ result: 'fail', detail: 'Could not add temporary layer: ' + err.message }));
    }
    if (!layerCreated) {
      return Promise.resolve(cleanUp({ result: 'fail', detail: 'Map did not retain the temporary layer' }));
    }

    return new Promise(function (resolve) {
      var finished = false;
      var renderCount = 0;
      var timeoutId;

      function finish(result) {
        if (finished) return;
        finished = true;
        if (timeoutId) clearTimeout(timeoutId);
        if (renderListenerRegistered) {
          try {
            map.off('render', inspectRenderedProbe);
          } catch (_) {
            listenerCleanupFailed = true;
          }
        }
        resolve(result);
      }

      function inspectRenderedProbe() {
        renderCount++;
        try {
          var point = map.project(center);
          var features = map.queryRenderedFeatures(point, { layers: [probeLayerId] });
          for (var featureIndex = 0; featureIndex < features.length; featureIndex++) {
            if (features[featureIndex].properties &&
                features[featureIndex].properties.__komootOverlayProbe === true) {
              finish({ result: 'pass', rendered: true, detail: 'Temporary center marker appeared in rendered map output' });
              return;
            }
          }
          if (renderCount >= 3) {
            finish({ result: 'fail', rendered: false, detail: 'Source and layer exist, but the marker was not found in rendered output after three frames' });
          } else {
            map.triggerRepaint();
          }
        } catch (err) {
          finish({ result: 'fail', rendered: false, detail: 'Rendered-feature query failed: ' + err.message });
        }
      }

      try {
        map.on('render', inspectRenderedProbe);
        renderListenerRegistered = true;
        timeoutId = setTimeout(function () {
          finish({ result: 'fail', rendered: false, detail: 'Timed out waiting for the temporary marker to render' });
        }, 3000);
        map.triggerRepaint();
      } catch (err) {
        finish({ result: 'fail', rendered: false, detail: 'Could not request a map render: ' + err.message });
      }
    }).then(function (result) {
      if (result.rendered) {
        return new Promise(function (resolve) {
          setTimeout(function () { resolve(result); }, 1200);
        });
      }
      return result;
    }).then(cleanUp);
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
    Promise.resolve().then(function () {
      return runDiagnostics(options);
    }).then(function (report) {
      document.dispatchEvent(new CustomEvent('komootOverlay:response', {
        bubbles: true,
        detail: {
          requestId: detail.requestId,
          success: true,
          payload: report,
          error: null
        }
      }));
    }, function (err) {
      document.dispatchEvent(new CustomEvent('komootOverlay:response', {
        bubbles: true,
        detail: {
          requestId: detail.requestId,
          success: false,
          payload: {},
          error: err && err.message ? err.message : 'Diagnostics failed'
        }
      }));
    });
  });

})();
