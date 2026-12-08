/**
 * content.js — Isolated-world messaging bridge for the Komoot GeoJSON Overlay.
 *
 * This content script runs in a sandboxed (isolated) world where it cannot
 * directly access the page's JavaScript.  It communicates with the main-world
 * bridge (page-world.js) via custom DOM events, and handles messages from the
 * popup UI and service worker.
 */

(function () {
  'use strict';

  // ---------- Page type detection (shared) ---------------------------------

  /** Detect the current Komoot page type (route planner or tour edit). */
  function detectPageType() {
    var path = window.location.pathname.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/)/i, '');

    if (/^\/(?:plan)(?:\/|$)/.test(path)) {
      return 'plan';
    }

    // Match /tour/<id>/edit pattern.
    if (/^\/(?:tour)(?:\/[^/]+)(?:\/|$)/.test(path)) {
      return 'tour_edit';
    }

    return '/unknown';
  }

  // ---------- State -------------------------------------------------------


  /** Whether the diagnostics module has been injected. */
  var diagnosticsInjected = false;
  /** Map of layer IDs to their overlay definitions. */
  var activeOverlays = {};

  /** The current map adapter, once discovered. */
  var mapAdapter = null;

  /** Whether the main-world bridge has been injected. */
  var bridgeInjected = false;

  /** Map of request IDs to pending callbacks (for acknowledgements). */
  var pendingRequests = {};

  /** Maximum number of requests to keep in the queue before giving up. */
  var MAX_PENDING_REQUESTS = 50;

  var persistedTabId = null;

  // ---------- Main-world bridge injection ---------------------------------

  /**
   * Inject the page-world.js script into the main world (once per tab).
   */
  function injectMainWorldBridge() {
    if (bridgeInjected) return;

    try {
      // Create a script element that loads page-world.js.
      var script = document.createElement('script');
      script.src = chrome.runtime.getURL('page-world.js');
      script.onload = function () {
        bridgeInjected = true;

        // Notify the content script that the bridge is ready.
        document.dispatchEvent(new CustomEvent('komootOverlay:bridgeReady', { bubbles: true }));
      };

      (document.head || document.documentElement).appendChild(script);
    } catch (err) {
      console.warn('[komoot-overlay] Failed to inject main-world bridge:', err.message);
    }
  }

  // ---------- DOM event communication with main-world bridge ---------------

  /** Send a message to the main-world bridge via DOM events. */
  function sendToMainWorld(action, payload) {
    var requestId = generateRequestId();

    return new Promise(function (resolve, reject) {
      var timeoutId;

      function cleanup() {
        document.removeEventListener('komootOverlay:response', handler);
        clearTimeout(timeoutId);
        delete pendingRequests[requestId];
      }

      var handler = function (event) {
        if (event.detail && event.detail.requestId === requestId) {
          cleanup();

          if (event.detail.error) {
            reject(new Error(event.detail.error));
          } else {
            resolve(event.detail);
          }
        }
      };

      document.addEventListener('komootOverlay:response', handler);

      timeoutId = setTimeout(function () {
        cleanup();
        reject(new Error('Main-world bridge did not respond within 10 seconds'));
      }, 10000);

      if (Object.keys(pendingRequests).length >= MAX_PENDING_REQUESTS) {
        var keys = Object.keys(pendingRequests);
        delete pendingRequests[keys[0]];
      }

      pendingRequests[requestId] = { resolve: resolve, reject: reject };

      // Register the listener before dispatch because the bridge may respond synchronously.
      try {
        document.dispatchEvent(new CustomEvent('komootOverlay:request', {
          bubbles: true,
          detail: { action: action, payload: payload, requestId: requestId }
        }));
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  /** Generate a unique request ID for message correlation. */
  function generateRequestId() {
    return 'req-' + Date.now().toString(36) + '-' + Math.random().toString(36).substr(2, 9);
  }

  // ---------- Content-script event listeners for main-world bridge responses */

  function setupMainWorldEventListener() {
    document.addEventListener('komootOverlay:mapFound', function (event) {
      console.log('[komoot-overlay] Map instance discovered.');
      // Notify popup that overlay is available.
      dispatchToPopup({ type: 'MAP_FOUND', payload: event.detail || {} });
    });

    document.addEventListener('komootOverlay:mapNotFound', function (event) {
      console.warn('[komoot-overlay] Could not find a Mapbox map instance on this page.');

      dispatchToPopup({ type: 'MAP_NOT_FOUND', payload: {} });
    });

    document.addEventListener('komootOverlay:bridgeReady', function (event) {
      console.log('[komoot-overlay] Main-world bridge script loaded.');
      dispatchToPopup({ type: 'BRIDGE_READY', payload: {} });
    });
  }

  // ---------- Popup messaging (chrome.tabs.sendMessage) --------------------

  /** Listen for messages from the popup UI. */
  function setupPopupListener() {
    chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
      // Only accept messages from our own extension.
      if (sender.id !== chrome.runtime.id) {
        sendResponse({ success: false, error: 'Unauthorized sender' });
        return false;
      }

      // Route messages based on type.
      switch (message.type) {
        case 'LOAD_GEOJSON':
          handleLoadGeoJSON(message.payload, sendResponse);
          return true; // Async response.

        case 'SET_LAYER_VISIBILITY':
          handleSetLayerVisibility(message.payload, sendResponse);
          return true;

        case 'REMOVE_LAYER':
          handleRemoveLayer(message.payload, sendResponse);
          return true;

        case 'GET_OVERLAY_STATUS':
          handleGetOverlayStatus(sendResponse);
          return true;

        case 'RUN_DIAGNOSTICS':
          handleRunDiagnostics(message.payload, sendResponse);
          return true;

        default:
          sendResponse({ success: false, error: 'Unknown message type: ' + message.type });
          return false;
      }
    });
  }

  // ---------- GeoJSON overlay handlers ------------------------------------

  /** Process a LOAD_GEOJSON message from the popup. */
  function handleLoadGeoJSON(payload, sendResponse) {
    var layerId = payload.layerId || generateRequestId();
    var geojson = payload.geojson;
    var config = payload.config || {};

    // Validate GeoJSON.
    var validationError = validateGeoJSON(geojson);
    if (validationError) {
      sendResponse({ success: false, error: validationError });

      // Notify popup of the error.
      dispatchToPopup({ type: 'LAYER_STATUS', payload: { layerId: layerId, status: 'error', error: validationError } });
      return;
    }

    // Build namespaced source and layer IDs.
    var sourceId = 'komoot-overlay:source:' + layerId;

    // Split mixed-geometry GeoJSON into separate layers.
    var layerDefinitions = splitGeometryTypes(layerId, geojson, config);

    try {
      getAdapterOrCreate(function (adapter) {
        if (!adapter) {
          sendResponse({ success: false, error: 'Map not ready. Please wait for the map to load.' });
          dispatchToPopup({ type: 'LAYER_STATUS', payload: { layerId: layerId, status: 'error', error: 'Map not ready' } });
          return;
        }
        sendToMainWorld('applyOverlay', {
          layerId: layerId,
          sourceId: sourceId,
          geojson: geojson,
          layers: layerDefinitions
        }).then(function () {
          activeOverlays[layerId] = {
            sourceId: sourceId,
            layers: layerDefinitions,
            geojson: geojson,
            config: config
          };
          persistActiveOverlays();
          var featureCount = geojson.features ? geojson.features.length : 0;
          sendResponse({ success: true, layerId: layerId, featureCount: featureCount });
          dispatchToPopup({ type: 'LAYER_STATUS', payload: { layerId: layerId, status: 'loaded', featureCount: featureCount } });
        }).catch(function (err) {
          sendResponse({ success: false, error: err.message });
          dispatchToPopup({ type: 'LAYER_STATUS', payload: { layerId: layerId, status: 'error', error: err.message } });
        });
      });

    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
  }

  /** Process a SET_LAYER_VISIBILITY message. */
  function handleSetLayerVisibility(payload, sendResponse) {
    var layerId = payload.layerId;
    var visible = payload.visible;

    if (!activeOverlays[layerId]) {
      sendResponse({ success: false, error: 'Layer not found' });
      return;
    }

    sendToMainWorld('setVisibility', {
      layerId: layerId,
      layers: activeOverlays[layerId].layers,
      visible: visible
    }).then(function () {
      for (var i = 0; i < activeOverlays[layerId].layers.length; i++) {
        activeOverlays[layerId].layers[i].visible = visible;
      }
      persistActiveOverlays();
      sendResponse({ success: true, layerId: layerId });
    }).catch(function (err) {
      sendResponse({ success: false, error: err.message });
    });
  }

  /** Process a REMOVE_LAYER message. */
  function handleRemoveLayer(payload, sendResponse) {
    var layerId = payload.layerId;

    if (!activeOverlays[layerId]) {
      sendResponse({ success: false, error: 'Layer not found' });
      return;
    }

    sendToMainWorld('removeOverlay', { layerId: layerId }).then(function () {
      delete activeOverlays[layerId];
      persistActiveOverlays();
      if (Object.keys(activeOverlays).length === 0 && typeof navigateCleanup === 'function') {
        navigateCleanup();
      }
      sendResponse({ success: true, layerId: layerId });
      dispatchToPopup({ type: 'LAYER_REMOVED', payload: { layerId: layerId } });
    }).catch(function (err) {
      sendResponse({ success: false, error: err.message });
    });
  }

  /** Process a GET_OVERLAY_STATUS message. */
  function handleGetOverlayStatus(sendResponse) {
    var statuses = [];

    for (var layerId in activeOverlays) {
      if (activeOverlays.hasOwnProperty(layerId)) {
        var overlay = activeOverlays[layerId];
        statuses.push({
          layerId: layerId,
          featureCount: overlay.geojson.features ? overlay.geojson.features.length : 0,
          sourceId: overlay.sourceId,
          layerCount: overlay.layers.length,
          visible: overlay.layers.every(function (layer) { return layer.visible !== false; }),
          config: overlay.config
        });
      }
    }

    sendResponse({ success: true, overlays: statuses });
  }


  // ---------- Diagnostics handler -----------------------------------------

  /** Process a RUN_DIAGNOSTICS message from the popup. */
  function handleRunDiagnostics(payload, sendResponse) {
    var requestId = payload.requestId || generateRequestId();
    var runOverlayProbe = payload.runOverlayProbe === true;

    var pageType = detectPageType();

    sendToMainWorld('runDiagnostics', { runOverlayProbe: runOverlayProbe }).then(function (response) {
      var report = response.payload || {};
      sendResponse({
        success: true,
        requestId: requestId,
        pageType: report.pageType || pageType,
        checks: report.checks || {},
        completedAt: report.completedAt || Date.now()
      });
    }).catch(function (err) {
      sendFallbackDiagnostics(runOverlayProbe, pageType, sendResponse);
    });

    return true;
  }


  // ---------- Utility helpers ---------------------------------------------

  /**
   * Ensure the map adapter is available, discovering it if necessary.
   */
  function getAdapterOrCreate(callback) {
    if (!mapAdapter) {
      mapAdapter = createBridgeAdapter();
    }

    var attempts = 0;
    (function poll() {
      if (attempts >= 20) {
        dispatchToPopup({ type: 'MAP_NOT_FOUND', payload: {} });
        callback(null);
        return;
      }
      attempts++;
      sendToMainWorld('getStatus', {}).then(function (response) {
        if (response.payload && response.payload.ready) {
          callback(mapAdapter);
        } else {
          setTimeout(poll, 500);
        }
      }).catch(function () {
        setTimeout(poll, 500);
      });
    })();
  }

  /** Create an adapter that crosses the isolated/main-world boundary via DOM events. */
  function createBridgeAdapter() {
    var pendingSourceId = null;
    var pendingGeojson = null;

    return {
      isReady: function () { return mapAdapter === this; },
      hasSource: function () { return true; },
      setSource: function (id, geojson) { pendingSourceId = id; pendingGeojson = geojson; },
      ensureLayers: function (layers) {
        if (!pendingSourceId || !pendingGeojson) return;
        var layerId = pendingSourceId.replace('komoot-overlay:source:', '');
        sendToMainWorld('applyOverlay', {
          layerId: layerId,
          sourceId: pendingSourceId,
          geojson: pendingGeojson,
          layers: layers
        });
        pendingSourceId = null;
        pendingGeojson = null;
      },
      setLayerVisibility: function (id, visible) {
        var overlay = activeOverlays[id.replace(/^komoot-overlay:layer:/, '').replace(/:(point|line|fill|line-outline)$/, '')];
        if (overlay) {
          sendToMainWorld('setVisibility', { layerId: overlay.sourceId.replace('komoot-overlay:source:', ''), layers: overlay.layers, visible: visible });
        }
      },
      removeLayer: function () {},
      removeSource: function () {},
      onStyleLoad: function () { return function () {}; },
      onMapChange: function () { return function () {}; }
    };
  }

  // ---------- GeoJSON validation ------------------------------------------

  /** Validate a GeoJSON FeatureCollection. Returns an error message or null. */
  function validateGeoJSON(geojson) {
    if (!geojson) return 'No GeoJSON data provided';

    if (typeof geojson !== 'object') return 'GeoJSON must be a JSON object';

    if (geojson.type !== 'FeatureCollection') return 'GeoJSON must be a FeatureCollection (type: ' + (geojson.type || 'undefined') + ')';

    if (!Array.isArray(geojson.features)) return 'FeatureCollection must have a "features" array';

    if (geojson.features.length > 50000) return 'Too many features (' + geojson.features.length + '). Maximum is 50,000.';

    // Validate each feature.
    for (var i = 0; i < geojson.features.length; i++) {
      var feature = geojson.features[i];

      if (feature.type !== 'Feature') return 'Feature at index ' + i + ' must have type "Feature" (got: ' + (feature.type || 'undefined') + ')';

      if (!feature.geometry) return 'Feature at index ' + i + ' is missing "geometry"';
      var geometryError = validateGeometry(feature.geometry, i);
      if (geometryError) return geometryError;
    }

    return null; // Valid.
  }

  /** Validate a single geometry object. */
  function validateGeometry(geometry, featureIndex) {
    if (!geometry.type) return 'Feature at index ' + featureIndex + ' has geometry with no "type"';

    var validTypes = ['Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon'];
    if (validTypes.indexOf(geometry.type) === -1) {
      if (geometry.type === 'GeometryCollection') {
        return 'Feature at index ' + featureIndex + ' contains a GeometryCollection, which is not supported. Please flatten or filter it first.';
      }
      return 'Feature at index ' + featureIndex + ' has unsupported geometry type: ' + geometry.type;
    }

    // Validate coordinates are finite numbers within bounds.
    return validateCoordinates(geometry.coordinates, featureIndex);
  }

  /** Validate that coordinates are finite numbers within lat/lon bounds. */
  function validateCoordinates(coords, featureIndex) {
    if (!Array.isArray(coords)) {
      return 'Feature at index ' + featureIndex + ' has invalid coordinates';
    }

    function checkPosition(position) {
      if (!Array.isArray(position) || position.length < 2) {
        return 'Feature at index ' + featureIndex + ' has an invalid coordinate position';
      }

      for (var i = 0; i < position.length; i++) {
        if (typeof position[i] !== 'number' || !isFinite(position[i])) {
          return 'Feature at index ' + featureIndex + ': coordinate value is not a finite number';
        }
      }

      if (position[0] < -180 || position[0] > 180) {
        return 'Feature at index ' + featureIndex + ': longitude out of range (' + position[0] + ')';
      }
      if (position[1] < -90 || position[1] > 90) {
        return 'Feature at index ' + featureIndex + ': latitude out of range (' + position[1] + ')';
      }
      return null;
    }

    function checkValue(value) {
      if (!Array.isArray(value)) return null;
      if (value.length > 0 && typeof value[0] === 'number') {
        return checkPosition(value);
      }
      for (var i = 0; i < value.length; i++) {
        var error = checkValue(value[i]);
        if (error) return error;
      }
      return null;
    }

    return checkValue(coords);
  }

  // ---------- Geometry splitting ------------------------------------------

  /** Split a mixed-geometry FeatureCollection into separate Mapbox layers. */
  function splitGeometryTypes(layerId, geojson, config) {
    var layers = [];

    // Group features by geometry type.
    var groups = { Point: [], MultiPoint: [], LineString: [], MultiLineString: [], Polygon: [], MultiPolygon: [] };

    if (geojson.features) {
      for (var i = 0; i < geojson.features.length; i++) {
        var feature = geojson.features[i];
        if (feature.geometry && groups[feature.geometry.type]) {
          groups[feature.geometry.type].push(feature);
        }
      }
    }

    // Build layer definitions for each geometry group.
    var paintDefaults = config.paint || {};

    // Points → circle layer.
    if (groups.Point.length > 0 || groups.MultiPoint.length > 0) {
      var pointFeatures = groups.Point.concat(groups.MultiPoint);
      layers.push({
        id: 'komoot-overlay:layer:' + layerId + ':point',
        type: 'circle',
        source: 'komoot-overlay:source:' + layerId,
        paint: {
          'circle-radius': paintDefaults.circleRadius || 6,
          'circle-color': paintDefaults.pointColor || '#ff1493',
          'circle-opacity': paintDefaults.pointOpacity !== undefined ? paintDefaults.pointOpacity : 0.9
        },
        visible: config.visible !== false
      });
    }

    // Lines → line layer.
    if (groups.LineString.length > 0 || groups.MultiLineString.length > 0) {
      var lineFeatures = groups.LineString.concat(groups.MultiLineString);
      layers.push({
        id: 'komoot-overlay:layer:' + layerId + ':line',
        type: 'line',
        source: 'komoot-overlay:source:' + layerId,
        paint: {
          'line-color': paintDefaults.lineColor || '#ff1493',
          'line-width': paintDefaults.lineWidth || 2.5,
          'line-opacity': paintDefaults.lineOpacity !== undefined ? paintDefaults.lineOpacity : 1.0
        },
        visible: config.visible !== false
      });
    }

    // Polygons → fill + line (outline) layers.
    if (groups.Polygon.length > 0 || groups.MultiPolygon.length > 0) {
      var polyFeatures = groups.Polygon.concat(groups.MultiPolygon);

      layers.push({
        id: 'komoot-overlay:layer:' + layerId + ':fill',
        type: 'fill',
        source: 'komoot-overlay:source:' + layerId,
        paint: {
          'fill-color': paintDefaults.fillColor || '#ff1493',
          'fill-opacity': paintDefaults.fillOpacity !== undefined ? paintDefaults.fillOpacity : 0.3
        },
        visible: config.visible !== false
      });

      layers.push({
        id: 'komoot-overlay:layer:' + layerId + ':line-outline',
        type: 'line',
        source: 'komoot-overlay:source:' + layerId,
        paint: {
          'line-color': paintDefaults.lineColor || '#ff1493',
          'line-width': paintDefaults.lineWidth || 1.5,
          'line-opacity': paintDefaults.lineOpacity !== undefined ? paintDefaults.lineOpacity : 0.7
        },
        visible: config.visible !== false
      });
    }

    return layers;
  }

  // ---------- Popup communication -----------------------------------------

  /** Send a message to the popup via chrome.runtime.sendMessage. */
  function dispatchToPopup(message) {
    try {
      chrome.runtime.sendMessage(message, function (response) {
        // Popup listeners are optional; read lastError when the popup is closed.
        if (chrome.runtime.lastError) return;
      });
    } catch (err) {
      // Popup may not be listening; silently ignore.
    }
  }

  function getPersistedTabKey(callback) {
    if (persistedTabId !== null) {
      callback('komootOverlay_tab_' + persistedTabId);
      return;
    }
    chrome.runtime.sendMessage({ type: 'GET_TAB_ID' }, function (response) {
      if (!chrome.runtime.lastError && response && response.success && typeof response.tabId === 'number') {
        persistedTabId = response.tabId;
        callback('komootOverlay_tab_' + persistedTabId);
      } else {
        callback(null);
      }
    });
  }

  function persistActiveOverlays() {
    getPersistedTabKey(function (key) {
      if (!key) return;
      var definitions = {};
      for (var layerId in activeOverlays) {
        if (activeOverlays.hasOwnProperty(layerId)) {
          var overlay = activeOverlays[layerId];
          definitions[layerId] = {
            sourceId: overlay.sourceId,
            layers: overlay.layers,
            geojson: overlay.geojson,
            config: overlay.config
          };
        }
      }
      chrome.storage.local.set({ [key]: JSON.stringify(definitions) });
    });
  }

  function restorePersistedOverlays() {
    getPersistedTabKey(function (key) {
      if (!key) return;
      chrome.storage.local.get([key], function (result) {
        if (chrome.runtime.lastError || !result[key]) return;
        try {
          var definitions = JSON.parse(result[key]);
          getAdapterOrCreate(function (adapter) {
            if (!adapter) return;
            for (var layerId in definitions) {
              if (!definitions.hasOwnProperty(layerId)) continue;
              var overlay = definitions[layerId];
              activeOverlays[layerId] = overlay;
              sendToMainWorld('applyOverlay', {
                layerId: layerId,
                sourceId: overlay.sourceId,
                geojson: overlay.geojson,
                layers: overlay.layers
              });
            }
          });
        } catch (_) {}
      });
    });
  }

  // ---------- SPA navigation handling -------------------------------------

  /** Handle SPA navigation: reapply all active overlays. */
  function handleNavigation() {
    console.log('[komoot-overlay] SPA navigation detected, reapplying overlays.');

    var layerIds = Object.keys(activeOverlays);
    for (var i = 0; i < layerIds.length; i++) {
      var overlay = activeOverlays[layerIds[i]];

      getAdapterOrCreate(function (adapter) {
        if (!adapter || !adapter.isReady()) return;

        // Re-add the source and re-ensure layers.
        adapter.setSource(overlay.sourceId, overlay.geojson);
        adapter.ensureLayers(overlay.layers);

        dispatchToPopup({ type: 'OVERLAY_REAPPLIED', payload: { layerId: overlay.sourceId.replace('komoot-overlay:source:', '') } });
      });
    }

    dispatchToPopup({ type: 'NAVIGATION_DETECTED', payload: {} });
  }

  // ---------- Initialization ----------------------------------------------

  function init() {
    restorePersistedOverlays();
    // Set up event listeners for bridge responses.
    setupMainWorldEventListener();

    // Listen for messages from the popup.
    setupPopupListener();

    // Handle SPA navigation (pushState, popstate, body mutations).
    var navigateCleanup = null;
    if (window.__komootOverlayBridge && window.__komootOverlayBridge.observeNavigation) {
      navigateCleanup = window.__komootOverlayBridge.observeNavigation(handleNavigation);
    }

    // Also watch for style.load events to reapply overlays.
    try {
      var checkInterval = setInterval(function () {
        if (window.__komootOverlayBridge && window.__komootOverlayBridge._getMap) {
          var m = window.__komootOverlayBridge._getMap();
          if (m && typeof m.on === 'function') {
            // Listen for style.load to reapply overlays.
            m.on('style.load', function () {
              handleNavigation();
            });

            // Stop polling once we found the map.
            clearInterval(checkInterval);
          }
        }
      }, 1000);

      // Safety: stop polling after 60 seconds.
      setTimeout(function () { clearInterval(checkInterval); }, 60000);

    } catch (_) {}
  }

  // Start when the document is ready.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    setTimeout(init, 100); // Small delay to let Komoot initialize.
  }

  // ---------- Diagnostics helpers -----------------------------------------

  /** Inject the diagnostics.js module into the main world. */
  function injectDiagnosticsModule() {
    if (diagnosticsInjected) return;

    try {
      var script = document.createElement('script');
      script.src = chrome.runtime.getURL('diagnostics.js');
      script.onload = function () { diagnosticsInjected = true; };

      (document.head || document.documentElement).appendChild(script);
    } catch (err) {
      console.warn('[komoot-overlay] Failed to inject diagnostics module:', err.message);
    }
  }

  /** Run simplified diagnostics as a fallback when diagnostics.js is unavailable. */
  function sendFallbackDiagnostics(runOverlayProbe, pageType, sendResponse) {
    var checks = {};

    // Check 1: Page match.
    checks.pageMatch = { result: pageType !== '/unknown' ? 'pass' : 'fail', detail: 'Page type: ' + pageType };

    // Check 2: Canvas presence.
    var canvases = document.querySelectorAll('canvas.mapboxgl-canvas, canvas.maplibregl-canvas');
    checks.canvasPresence = {
      result: canvases.length > 0 ? 'pass' : 'fail',
      detail: canvases.length + (canvases.length === 1 ? ' Mapbox/MapLibre canvas' : ' Mapbox/MapLibre canvases')
    };

    // Check 3: Bridge responds.
    checks.bridgeResponds = { result: 'inconclusive', detail: '' };

    if (window.__komootOverlayBridge) {
      checks.bridgeResponds = { result: 'pass', detail: 'Main-world bridge is available' };
    } else if (bridgeInjected) {
      checks.bridgeResponds = { result: 'pass', detail: 'Bridge script injected, awaiting initialization' };
    } else {
      checks.bridgeResponds = { result: 'fail', detail: 'Bridge not yet injected' };
    }

    // Check 4: Map library evidence.
    checks.mapLibrary = { result: 'inconclusive', detail: '' };

    if (typeof window.mapboxgl !== 'undefined') {
      checks.mapLibrary = { result: 'pass', detail: 'mapboxgl global found' };
    } else if (typeof window.maplibregl !== 'undefined') {
      checks.mapLibrary = { result: 'pass', detail: 'maplibregl global found' };
    } else {
      var scripts = document.querySelectorAll('script[src*="mapbox"], script[src*="maplibre"]');
      var mapboxCanvas = document.querySelector('canvas.mapboxgl-canvas');
      var maplibreCanvas = document.querySelector('canvas.maplibregl-canvas');
      if (scripts.length > 0) {
        var srcs = [];
        for (var i = 0; i < scripts.length; i++) {
          var src = scripts[i].src || '';
          if (src) {
            try { var url = new URL(src); srcs.push(url.origin + '/' + url.pathname.split('/').pop()); } catch (_) {}
          }
        }
        checks.mapLibrary = { result: 'inconclusive', detail: scripts.length + ' matching script(s) found: ' + (srcs.join(', ') || '(no URLs)') };
      } else if (mapboxCanvas || maplibreCanvas) {
        checks.mapLibrary = {
          result: 'inconclusive',
          detail: (maplibreCanvas ? 'MapLibre' : 'Mapbox') + ' canvas class found; no public map API exposed'
        };
      } else {
        checks.mapLibrary = { result: 'fail', detail: 'No mapboxgl/maplibregl global, matching scripts, or recognized canvas found' };
      }
    }

    // The fallback cannot confirm rendered output safely without the main-world map API.
    checks.overlayState = { result: 'inconclusive', detail: 'Main-world overlay diagnostics unavailable' };
    checks.overlayProbe = runOverlayProbe
      ? { result: 'inconclusive', detail: 'Main-world diagnostics did not respond; no render probe was run' }
      : { result: 'skipped', detail: '' };

    sendResponse({ success: true, requestId: '', pageType: pageType, checks: checks, completedAt: Date.now() });
  }

})();

