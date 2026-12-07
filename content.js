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

    // Dispatch a request event.
    document.dispatchEvent(new CustomEvent('komootOverlay:request', {
      bubbles: true,
      detail: { action: action, payload: payload, requestId: requestId }
    }));

    // Wait for a response event from the main-world bridge.
    return new Promise(function (resolve, reject) {
      var handler = function (event) {
        if (event.detail && event.detail.requestId === requestId) {
          document.removeEventListener('komootOverlay:response', handler);

          if (event.detail.error) {
            reject(new Error(event.detail.error));
          } else {
            resolve(event.detail);
          }

          return true; // Remove handler after first match.
        }
      };

      document.addEventListener('komootOverlay:response', handler);

      // Timeout after 10 seconds.
      setTimeout(function () {
        document.removeEventListener('komootOverlay:response', handler);

        // Clean up from pending requests.
        var idx = Object.keys(pendingRequests).indexOf(requestId);
        if (idx !== -1) { delete pendingRequests[requestId]; }

        reject(new Error('Main-world bridge did not respond within 10 seconds'));
      }, 10000);

      // Track pending requests for cleanup.
      if (Object.keys(pendingRequests).length >= MAX_PENDING_REQUESTS) {
        // Remove oldest pending request.
        var keys = Object.keys(pendingRequests);
        delete pendingRequests[keys[0]];
      }

      pendingRequests[requestId] = { resolve: resolve, reject: reject };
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

      // The main-world bridge provides an adapter reference through the page-world API.
      if (window.__komootOverlayBridge) {
        // Trigger discovery via the bridge.
        window.__komootOverlayBridge.startDiscovery();
      }

      // Notify popup that overlay is available.
      dispatchToPopup({ type: 'MAP_FOUND', payload: event.detail || {} });
    });

    document.addEventListener('komootOverlay:mapNotFound', function (event) {
      console.warn('[komoot-overlay] Could not find a Mapbox map instance on this page.');

      dispatchToPopup({ type: 'MAP_NOT_FOUND', payload: {} });
    });

    document.addEventListener('komootOverlay:bridgeReady', function (event) {
      console.log('[komoot-overlay] Main-world bridge script loaded.');

      // Start map discovery now that the bridge is available.
      if (window.__komootOverlayBridge) {
        window.__komootOverlayBridge.startDiscovery();
      }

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
      // Get or create the adapter via the main-world bridge.
      getAdapterOrCreate(function (adapter) {
        if (!adapter) {
          sendResponse({ success: false, error: 'Map not ready. Please wait for the map to load.' });
          dispatchToPopup({ type: 'LAYER_STATUS', payload: { layerId: layerId, status: 'error', error: 'Map not ready' } });
          return;
        }

        // Add or update the source.
        adapter.setSource(sourceId, geojson);

        // Ensure all layers are created or updated.
        adapter.ensureLayers(layerDefinitions);

        // Track the overlay for reapplication after style changes.
        activeOverlays[layerId] = {
          sourceId: sourceId,
          layers: layerDefinitions,
          geojson: geojson,
          config: config
        };

        // Count features for status.
        var featureCount = 0;
        if (geojson.features) {
          featureCount = geojson.features.length;
        }

        sendResponse({ success: true, layerId: layerId, featureCount: featureCount });
        dispatchToPopup({ type: 'LAYER_STATUS', payload: { layerId: layerId, status: 'loaded', featureCount: featureCount } });
      });

    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
  }

  /** Process a SET_LAYER_VISIBILITY message. */
  function handleSetLayerVisibility(payload, sendResponse) {
    var layerId = payload.layerId;
    var visible = payload.visible;

    getAdapterOrCreate(function (adapter) {
      if (!adapter || !activeOverlays[layerId]) {
        sendResponse({ success: false, error: 'Layer not found' });
        return;
      }

      // Update visibility for all layers belonging to this overlay.
      for (var i = 0; i < activeOverlays[layerId].layers.length; i++) {
        var layer = activeOverlays[layerId].layers[i];
        adapter.setLayerVisibility(layer.id, visible);

        // Update tracked config.
        layer.visible = visible;
      }

      sendResponse({ success: true, layerId: layerId });
    });
  }

  /** Process a REMOVE_LAYER message. */
  function handleRemoveLayer(payload, sendResponse) {
    var layerId = payload.layerId;

    getAdapterOrCreate(function (adapter) {
      if (!adapter || !activeOverlays[layerId]) {
        sendResponse({ success: false, error: 'Layer not found' });
        return;
      }

      // Remove all layers for this overlay.
      for (var i = 0; i < activeOverlays[layerId].layers.length; i++) {
        adapter.removeLayer(activeOverlays[layerId].layers[i].id);
      }

      // Remove the source.
      adapter.removeSource(activeOverlays[layerId].sourceId);

      // Clean up tracked state.
      delete activeOverlays[layerId];

      sendResponse({ success: true, layerId: layerId });
      dispatchToPopup({ type: 'LAYER_REMOVED', payload: { layerId: layerId } });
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

    injectMainWorldBridge();

    // Inject the diagnostics module (main-world).
    injectDiagnosticsModule();

    var pageType = '/unknown';
    var path = window.location.pathname;

    if (path === '/plan' || path.startsWith('/plan?')) {
      pageType = 'plan';
    } else if (/^\/tour\/[^/]+\/edit(\/.*)?$/.test(path)) {
      pageType = 'tour_edit';
    }

    // Try to run diagnostics via the injected module (main-world, full capability).
    if (window.__komootOverlayDiagnostics && window.__komootOverlayDiagnostics.run) {
      try {
        var report = window.__komootOverlayDiagnostics.run({ runOverlayProbe: runOverlayProbe });

        // Handle async reports (Promise).
        if (report && typeof report.then === 'function') {
          report.then(function (fullReport) {
            sendResponse({ success: true, requestId: requestId, pageType: fullReport.pageType, checks: fullReport.checks, completedAt: fullReport.completedAt });
          }).catch(function (err) {
            sendResponse({ success: false, error: 'Diagnostics failed: ' + err.message });
          });
        } else {
          sendResponse({ success: true, requestId: requestId, pageType: report.pageType, checks: report.checks, completedAt: report.completedAt });
        }

      } catch (err) {
        sendResponse({ success: false, error: 'Diagnostics module error: ' + err.message });
      }

    } else {
      // Fallback: run simplified diagnostics from content script.
      sendFallbackDiagnostics(runOverlayProbe, pageType, sendResponse);
    }

    return true;
  }


  /** Run a temporary overlay probe (add/remove a test layer). */
  function runOverlayProbeInternal(callback) {
    getAdapterOrCreate(function (adapter) {
      if (!adapter || !adapter.isReady()) {
        callback({ result: 'fail', detail: 'Map not ready for probe' });
        return;
      }

      var testSourceId = 'komoot-overlay:probe:test-source-' + Date.now();
      var testLayerIds = [];

      try {
        // Add a small test GeoJSON (a single point).
        var testGeojson = { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] }, properties: {} }] };

        adapter.setSource(testSourceId, testGeojson);

        var testLayerId = 'komoot-overlay:probe:test-layer-' + Date.now();
        adapter.ensureLayers([{ id: testLayerId, type: 'circle', source: testSourceId, paint: { 'circle-radius': 5 } }]);
        testLayerIds.push(testLayerId);

        // Verify we can read it back.
        var layerExists = adapter.hasSource ? adapter.hasSource(testSourceId) : false;

        // Remove the test resources.
        for (var i = 0; i < testLayerIds.length; i++) {
          adapter.removeLayer(testLayerIds[i]);
        }
        adapter.removeSource(testSourceId);

        callback({ result: layerExists ? 'pass' : 'fail', detail: layerExists ? 'Overlay probe succeeded and cleaned up' : 'Could not verify overlay creation' });

      } catch (err) {
        // Clean up any partially added resources.
        try {
          for (var i = 0; i < testLayerIds.length; i++) {
            adapter.removeLayer(testLayerIds[i]);
          }
          adapter.removeSource(testSourceId);
        } catch (_) {}

        callback({ result: 'fail', detail: err.message });
      }
    });
  }

  // ---------- Utility helpers ---------------------------------------------

  /**
   * Ensure the map adapter is available, discovering it if necessary.
   */
  function getAdapterOrCreate(callback) {
    // Try to get the adapter from the main-world bridge.
    if (window.__komootOverlayBridge) {
      window.__komootOverlayBridge.startDiscovery();

      // Poll for the adapter.
      (function poll() {
        if (window.__komootOverlayBridge && window.__komootOverlayBridge._getMap) {
          // We have a map instance; create or reuse the adapter.
          if (!mapAdapter) {
            var mapInstance = window.__komootOverlayBridge._getMap();
            if (mapInstance) {
              // Reuse the bridge's createAdapter method.
              mapAdapter = window.__komootOverlayBridge._createAdapter ? window.__komootOverlayBridge._createAdapter(mapInstance) : null;
            }

            // Fallback: create a minimal adapter from the bridge API.
            if (!mapAdapter) {
              mapAdapter = createMinimalAdapterFromBridge();
            }
          }

          callback(mapAdapter);
          return;
        }

        setTimeout(poll, 500);
      })();

    } else {
      // No bridge available; try injecting it.
      injectMainWorldBridge();

      // Poll for the bridge to become available.
      (function poll() {
        if (!window.__komootOverlayBridge) {
          setTimeout(poll, 500);
        } else {
          window.__komootOverlayBridge.startDiscovery();

          (function pollAdapter() {
            if (!window.__komootOverlayBridge || !window.__komootOverlayBridge._getMap) {
              setTimeout(pollAdapter, 500);
            } else {
              if (!mapAdapter) {
                var mapInstance = window.__komootOverlayBridge._getMap();
                if (mapInstance) {
                  mapAdapter = window.__komootOverlayBridge._createAdapter ? window.__komootOverlayBridge._createAdapter(mapInstance) : null;
                }

                if (!mapAdapter) {
                  mapAdapter = createMinimalAdapterFromBridge();
                }
              }

              callback(mapAdapter);
            }
          })();
        }
      })();
    }
  }

  /** Create a minimal adapter when the main-world bridge's createAdapter is not exposed. */
  function createMinimalAdapterFromBridge() {
    // Use the bridge's refreshMapReference to get a map instance.
    return {
      isReady: function () { try { return !!window.__komootOverlayBridge && window.__komootOverlayBridge._getMap(); } catch (_) { return false; } },
      hasSource: function (id) { try { var m = window.__komootOverlayBridge._getMap(); return m && m.getSource ? !!m.getSource(id) : false; } catch (_) { return false; } },
      setSource: function (id, geojson) { try { var m = window.__komootOverlayBridge._getMap(); if (m && m.addSource) { var existing = m.getSource ? m.getSource(id) : null; if (existing && existing.setData) { existing.setData(geojson); } else { m.addSource(id, { type: 'geojson', data: geojson }); } } } catch (_) {} },
      ensureLayers: function (layers) { try { var m = window.__komootOverlayBridge._getMap(); if (!m || !m.addLayer) return; for (var i = 0; i < layers.length; i++) { var l = layers[i]; if (m.getLayer) { var e = m.getLayer(l.id); if (e) { m.setLayoutProperty(l.id, 'visibility', l.visible !== false ? 'visible' : 'none'); if (l.paint) { for (var key in l.paint) { m.setPaintProperty(l.id, key, l.paint[key]); } } continue; } } if (m.addLayer) { m.addLayer(l); } } } catch (_) {} },
      setLayerVisibility: function (id, visible) { try { var m = window.__komootOverlayBridge._getMap(); if (m && m.getLayer && m.setLayoutProperty) { var l = m.getLayer(id); if (l) { m.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none'); } } } catch (_) {} },
      removeLayer: function (id) { try { var m = window.__komootOverlayBridge._getMap(); if (m && m.removeLayer) { m.removeLayer(id); } } catch (_) {} },
      removeSource: function (id) { try { var m = window.__komootOverlayBridge._getMap(); if (m && m.removeSource) { m.removeSource(id); } } catch (_) {} },
      onStyleLoad: function (listener) { try { var m = window.__komootOverlayBridge._getMap(); if (m && m.on) { m.on('style.load', listener); } return function () {}; } catch (_) { return function () {}; } },
      onMapChange: function (listener) { try { var m = window.__komootOverlayBridge._getMap(); if (m && m.on) { m.on('style.load', listener); } return function () {}; } catch (_) { return function () {}; } },
      getBounds: function () { try { var m = window.__komootOverlayBridge._getMap(); return m && m.getBounds ? m.getBounds() : null; } catch (_) { return null; } },
      getContainer: function () { try { var m = window.__komootOverlayBridge._getMap(); return m && m.getCanvas ? m.getCanvas() : null; } catch (_) { return null; } },
      _getMap: function () { try { return window.__komootOverlayBridge._getMap(); } catch (_) { return null; } }
    };
  }

  // ---------- GeoJSON validation ------------------------------------------

  /** Validate a GeoJSON FeatureCollection. Returns an error message or null. */
  function validateGeoJSON(geojson) {
    if (!geojson) return 'No GeoJSON data provided';

    if (typeof geojson !== 'object') return 'GeoJSON must be a JSON object';

    if (geojson.type !== 'FeatureCollection') return 'GeoJSON must be a FeatureCollection (type: ' + (geojson.type || 'undefined') + ')';

    if (!Array.isArray(geojson.features)) return 'FeatureCollection must have a "features" array';

    // Validate each feature.
    for (var i = 0; i < geojson.features.length; i++) {
      var feature = geojson.features[i];

      if (feature.type !== 'Feature') return 'Feature at index ' + i + ' must have type "Feature" (got: ' + (feature.type || 'undefined') + ')';

      if (!feature.geometry) return 'Feature at index ' + i + ' is missing "geometry"';

      var geom = feature.geometry;
      validateGeometry(geom, i);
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
    validateCoordinates(geometry.coordinates, featureIndex);
  }

  /** Validate that coordinates are finite numbers within lat/lon bounds. */
  function validateCoordinates(coords, featureIndex) {
    if (!Array.isArray(coords)) return;

    // Recursively check coordinate arrays.
    function checkCoordList(list) {
      for (var i = 0; i < list.length; i++) {
        var coord = list[i];

        if (typeof coord === 'number') {
          // Check finite and within bounds.
          if (!isFinite(coord)) return 'Feature at index ' + featureIndex + ': coordinate value is not a finite number';

          // Longitude: -180 to 180, Latitude: -90 to 90.
          // Assuming [longitude, latitude] order (standard GeoJSON).
          if (i === 0 && (coord < -180 || coord > 180)) return 'Feature at index ' + featureIndex + ': longitude out of range (' + coord + ')';
          if (i === 1 && (coord < -90 || coord > 90)) return 'Feature at index ' + featureIndex + ': latitude out of range (' + coord + ')';
        } else if (Array.isArray(coord)) {
          checkCoordList(coord);
        }
      }
    }

    checkCoordList(coords);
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
          'circle-color': paintDefaults.pointColor || '#f0ad4e',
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
          'line-color': paintDefaults.lineColor || '#2c5f2d',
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
          'fill-color': paintDefaults.fillColor || '#2c5f2d',
          'fill-opacity': paintDefaults.fillOpacity !== undefined ? paintDefaults.fillOpacity : 0.3
        },
        visible: config.visible !== false
      });

      layers.push({
        id: 'komoot-overlay:layer:' + layerId + ':line-outline',
        type: 'line',
        source: 'komoot-overlay:source:' + layerId,
        paint: {
          'line-color': paintDefaults.lineColor || '#2c5f2d',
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
        // Ignore errors if popup is not open.
      });
    } catch (err) {
      // Popup may not be listening; silently ignore.
    }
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
    // Inject the main-world bridge.
    injectMainWorldBridge();

    // Set up event listeners for bridge responses.
    setupMainWorldEventListener();

    // Listen for messages from the popup.
    setupPopupListener();

    // Handle SPA navigation (pushState, popstate, body mutations).
    if (window.__komootOverlayBridge && window.__komootOverlayBridge.observeNavigation) {
      window.__komootOverlayBridge.observeNavigation(handleNavigation);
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

})();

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
    var canvases = document.querySelectorAll('canvas.mapboxgl-canvas');
    checks.canvasPresence = {
      result: canvases.length > 0 ? 'pass' : 'fail',
      detail: canvases.length + (canvases.length === 1 ? ' canvas' : ' canvases')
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
      if (scripts.length > 0) {
        var srcs = [];
        for (var i = 0; i < scripts.length; i++) {
          var src = scripts[i].src || '';
          if (src) {
            try { var url = new URL(src); srcs.push(url.origin + '/' + url.pathname.split('/').pop()); } catch (_) {}
          }
        }
        checks.mapLibrary = { result: 'inconclusive', detail: scripts.length + ' matching script(s) found: ' + (srcs.join(', ') || '(no URLs)') };
      } else {
        checks.mapLibrary = { result: 'fail', detail: 'No mapboxgl/maplibregl global or matching scripts found' };
      }
    }

    // Check 5: Optional overlay probe.
    checks.overlayProbe = { result: 'skipped', detail: '' };

    if (runOverlayProbe) {
      runOverlayProbeInternal(function (result) {
        checks.overlayProbe = result;

        if (result.result === 'fail') {
          console.warn('[komoot-overlay] Overlay probe failed, cleanup performed.');
        }

        sendResponse({ success: true, requestId: '', pageType: pageType, checks: checks, completedAt: Date.now() });
      });

    } else {
      sendResponse({ success: true, requestId: '', pageType: pageType, checks: checks, completedAt: Date.now() });
    }
  }

