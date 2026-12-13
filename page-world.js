/**
 * page-world.js — Main-world bridge for discovering the Komoot Mapbox/MapLibre map.
 *
 * This script runs in the page's own context (main world) where it has direct
 * access to Mapbox GL JS globals and the active map instance.  It exposes a
 * narrow `MapOverlayAdapter` interface back to the isolated content script via
 * a custom DOM event, keeping extension messaging in the sandboxed world.
 */

(function () {
  'use strict';

  // ---------- helpers -----------------------------------------------------

  /** Build a namespaced layer/source ID to avoid collisions. */
  function namespaceId(prefix, id) {
    return 'komoot-overlay:' + prefix + ':' + id;
  }

  // ---------- Tooltip -----------------------------------------------------

  /** Inject tooltip styles into the page (once). */
  function injectTooltipStyles() {
    if (document.getElementById('komoot-overlay-tooltip-style')) return;
    console.log('[komoot-overlay:debug] injecting tooltip styles');
    var style = document.createElement('style');
    style.id = 'komoot-overlay-tooltip-style';
    style.textContent = [
      '#komoot-overlay-tooltip{position:fixed;z-index:9999;background:#1f2937;color:#fff;padding:8px 10px;border-radius:6px;font-size:11px;max-width:260px;line-height:1.4;pointer-events:none;box-shadow:0 2px 8px rgba(0,0,0,.2);display:none}',
      '#komoot-overlay-tooltip .tt-title{font-weight:600;margin-bottom:4px}',
      '#komoot-overlay-tooltip .tt-prop{display:flex;gap:6px;margin-top:2px}',
      '#komoot-overlay-tooltip .tt-label{color:#9ca3af;min-width:70px}'
    ].join('');
    (document.head || document.documentElement).appendChild(style);
  }

  /** Create the tooltip DOM element (once). */
  function ensureTooltipElement() {
    if (document.getElementById('komoot-overlay-tooltip')) return;
    console.log('[komoot-overlay:debug] creating tooltip DOM element');
    injectTooltipStyles();
    var tt = document.createElement('div');
    tt.id = 'komoot-overlay-tooltip';
    document.body.appendChild(tt);
  }

  /** Show the tooltip at screen coords with feature properties. */
  function showTooltip(properties, clientX, clientY) {
    console.log('[komoot-overlay:debug] showTooltip called with properties:', Object.keys(properties), 'at', clientX, clientY);
    ensureTooltipElement();
    var tt = document.getElementById('komoot-overlay-tooltip');
    if (!tt) {
      console.warn('[komoot-overlay:debug] tooltip element not found after ensureTooltipElement');
      return;
    }

    var keys = Object.keys(properties);
    // Skip common internal properties.
    keys = keys.filter(function (k) {
      var lower = k.toLowerCase();
      return lower !== 'id' && lower !== '_id';
    });

    // Sort: properties starting with 'name' first, then alphabetical.
    keys.sort(function (a, b) {
      var aName = /^name$/i.test(a);
      var bName = /^name$/i.test(b);
      if (aName && !bName) return -1;
      if (!aName && bName) return 1;
      return a.localeCompare(b);
    });

    var html = '';
    for (var i = 0; i < keys.length; i++) {
      var val = properties[keys[i]];
      // Skip empty/null/boolean values.
      if (val == null || val === '' || typeof val === 'boolean') continue;
      html += '<div class="tt-prop"><span class="tt-label">' + escapeHtml(keys[i]) + ':</span><span>' + escapeHtml(String(val)) + '</span></div>';
    }

    if (!html) {
      console.log('[komoot-overlay:debug] no displayable properties, hiding tooltip');
      tt.style.display = 'none';
      return;
    }

    console.log('[komoot-overlay:debug] tooltip HTML:', html.substring(0, 120));
    tt.innerHTML = html;

    // Position near cursor (offset to avoid covering the mouse).
    tt.style.display = 'block';
    var pad = 15;
    var vw = window.innerWidth, vh = window.innerHeight;
    var tw = tt.offsetWidth, th = tt.offsetHeight;
    console.log('[komoot-overlay:debug] tooltip dims:', tw, 'x', th, ', viewport:', vw, 'x', vh);
    var x = clientX + pad > vw - tw ? clientX - tw - pad : clientX + pad;
    var y = clientY + pad > vh - th ? clientY - th - pad : clientY + pad;
    console.log('[komoot-overlay:debug] tooltip positioned at:', x, y);
    tt.style.left = x + 'px';
    tt.style.top = y + 'px';
  }

  /** Hide the tooltip. */
  function hideTooltip() {
    var tt = document.getElementById('komoot-overlay-tooltip');
    if (tt) {
      console.log('[komoot-overlay:debug] hiding tooltip');
      tt.style.display = 'none';
    }
  }

  /** Escape HTML special characters. */
  function escapeHtml(text) {
    var map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
    return String(text).replace(/[&<>"']/g, function (ch) { return map[ch]; });
  }

  /** Extract map bounds from the active Mapbox instance, if available. */
  function getBounds(map) {
    try {
      return map.getBounds ? map.getBounds() : null;
    } catch (_) {
      return null;
    }
  }

  // ---------- Map library detection ---------------------------------------

  /**
   * Try to locate the Mapbox / MapLibre map instance that Komoot is using.
   *
   * Returns the first usable `mapboxgl.Map` or equivalent, or null.
   */
  function findMapInstance() {
    if (typeof window.mapboxgl !== 'undefined' || typeof window.maplibregl !== 'undefined') {
      var mapInstance = detectMapFromGlobals();
      if (mapInstance) return mapInstance;
    }
    return detectMapFromCanvas();
  }

  function detectMapFromGlobals() {
    var libraries = [window.mapboxgl, window.maplibregl];
    for (var libraryIndex = 0; libraryIndex < libraries.length; libraryIndex++) {
      var library = libraries[libraryIndex];
      if (!library) continue;

      if (library.activeInstances && Array.isArray(library.activeInstances)) {
        for (var i = 0; i < library.activeInstances.length; i++) {
          var m = library.activeInstances[i];
          if (m && typeof m.isStyleLoaded === 'function') {
            return m;
          }
        }
      }
    }

    // Some builds retain instances on canvas elements. This is page-owned state,
    // never an undocumented global patched or modified by the extension.
    var canvases = document.querySelectorAll('canvas');
    for (var j = 0; j < canvases.length; j++) {
      var canvas = canvases[j];
      var candidates = [canvas.__mapboxglMap, canvas.__maplibreglMap];
      for (var k = 0; k < candidates.length; k++) {
        var candidate = candidates[k];
        if (candidate && typeof candidate.isStyleLoaded === 'function') {
          return candidate;
        }
      }
    }

    for (var canvasIndex = 0; canvasIndex < canvases.length; canvasIndex++) {
      var mapCanvas = canvases[canvasIndex];
      var container = mapCanvas.parentElement;
      if (!container) continue;
      var candidatesOnContainer = [container.__mapboxglMap, container.__maplibreglMap];
      for (var containerIndex = 0; containerIndex < candidatesOnContainer.length; containerIndex++) {
        var containerCandidate = candidatesOnContainer[containerIndex];
        if (containerCandidate && typeof containerCandidate.isStyleLoaded === 'function') {
          return containerCandidate;
        }
      }
    }

    return null;
  }

  function detectMapFromCanvas() {
    var canvases = document.querySelectorAll('canvas');
    for (var i = 0; i < canvases.length; i++) {
      var canvas = canvases[i];
      if (canvas.__mapboxglMap && typeof canvas.__mapboxglMap.isStyleLoaded === 'function') {
        return canvas.__mapboxglMap;
      }
      if (canvas.__maplibreglMap && typeof canvas.__maplibreglMap.isStyleLoaded === 'function') {
        return canvas.__maplibreglMap;
      }
    }

    return detectMapFromKomootReactContext();
  }

  /**
   * Follow only the bounded React Fiber return chain from a recognized map
   * canvas to Komoot's named MapGl context provider.
   */
  function detectMapFromKomootReactContext() {
    var canvases = document.querySelectorAll('canvas.mapboxgl-canvas, canvas.maplibregl-canvas');

    for (var canvasIndex = 0; canvasIndex < canvases.length; canvasIndex++) {
      var canvas = canvases[canvasIndex];
      var node = canvas;

      for (var ancestorDepth = 0; node && ancestorDepth < 8; ancestorDepth++, node = node.parentElement) {
        var properties = Object.getOwnPropertyNames(node);
        var fiberKey = null;

        for (var propertyIndex = 0; propertyIndex < properties.length; propertyIndex++) {
          if (properties[propertyIndex].indexOf('__reactFiber$') === 0 ||
              properties[propertyIndex].indexOf('__reactInternalInstance$') === 0) {
            fiberKey = properties[propertyIndex];
            break;
          }
        }

        if (!fiberKey) continue;

        var fiberDescriptor = Object.getOwnPropertyDescriptor(node, fiberKey);
        var fiber = fiberDescriptor && Object.prototype.hasOwnProperty.call(fiberDescriptor, 'value')
          ? fiberDescriptor.value
          : null;

        for (var fiberDepth = 0; fiber && fiberDepth < 128; fiberDepth++, fiber = fiber.return) {
          var componentType = fiber.type;
          if (typeof componentType !== 'function') continue;

          var displayNameDescriptor = Object.getOwnPropertyDescriptor(componentType, 'displayName');
          if (!displayNameDescriptor ||
              displayNameDescriptor.value !== '@komoot/MapGl.ContextProvider') {
            continue;
          }

          var props = fiber.memoizedProps;
          var mapGlDescriptor = props && Object.getOwnPropertyDescriptor(props, 'mapGl');
          var mapGl = mapGlDescriptor && Object.prototype.hasOwnProperty.call(mapGlDescriptor, 'value')
            ? mapGlDescriptor.value
            : null;
          var mapDescriptor = mapGl && Object.getOwnPropertyDescriptor(mapGl, 'map');
          var map = mapDescriptor && Object.prototype.hasOwnProperty.call(mapDescriptor, 'value')
            ? mapDescriptor.value
            : null;

          if (isMapInstanceForCanvas(map, canvas)) return map;
        }
      }
    }

    return null;
  }

  /** Confirm the provider's map exposes the adapter API and belongs to this canvas. */
  function isMapInstanceForCanvas(map, canvas) {
    var requiredMethods = [
      'isStyleLoaded',
      'addSource',
      'getSource',
      'addLayer',
      'getLayer',
      'setLayoutProperty',
      'setPaintProperty',
      'removeLayer',
      'removeSource',
      'on',
      'off',
      'getCanvas'
    ];

    if (!map || typeof map !== 'object') return false;

    for (var i = 0; i < requiredMethods.length; i++) {
      if (typeof map[requiredMethods[i]] !== 'function') return false;
    }

    try {
      return map.getCanvas() === canvas;
    } catch (_) {
      return false;
    }
  }

  // ---------- MapOverlayAdapter implementation ----------------------------

  /**
   * Create a MapOverlayAdapter that wraps the discovered map instance.
   *
   * @param {object} map - The Mapbox GL JS map instance.
   * @returns {object} An object implementing the MapOverlayAdapter interface.
   */
  function createAdapter(map) {
    var styleLoadListeners = [];
    var mapChangeListeners = [];

    // Register a one-time 'style.load' listener on the map.
    function registerStyleLoadHandler() {
      try {
        // Use both 'style.load' and 'load' for compatibility.
        map.on('style.load', function onStyleLoad() {
          // Remove ourselves after first fire.
          map.off('style.load', onStyleLoad);
          // Re-register for future style reloads.
          setTimeout(function () { map.on('style.load', onStyleLoad); }, 100);
          for (var i = 0; i < styleLoadListeners.length; i++) {
            styleLoadListeners[i]();
          }
          for (var overlayId in activeOverlayDefinitions) {
            if (activeOverlayDefinitions.hasOwnProperty(overlayId)) {
              var overlay = activeOverlayDefinitions[overlayId];
              try {
                if (map.getSource && map.getSource(overlay.sourceId)) {
                  map.getSource(overlay.sourceId).setData(overlay.geojson);
                } else {
                  map.addSource(overlay.sourceId, { type: 'geojson', data: overlay.geojson });
                }
                for (var layerIndex = 0; layerIndex < overlay.layers.length; layerIndex++) {
                  var layer = overlay.layers[layerIndex];
                  if (!map.getLayer || !map.getLayer(layer.id)) {
                    map.addLayer(layer);
                  }
                }
              } catch (_) {}
            }
          }
        });
      } catch (_) {
        // Map may not support 'style.load' yet.
      }
    }

    registerStyleLoadHandler();

    return {
      /** Check whether the map is ready for overlay operations. */
      isReady: function () {
        try {
          return map.isStyleLoaded ? map.isStyleLoaded() : true;
        } catch (_) {
          return false;
        }
      },

      /** Check whether a source with the given ID already exists. */
      hasSource: function (id) {
        try {
          return map.getSource ? !!map.getSource(id) : false;
        } catch (_) {
          return false;
        }
      },

      /** Add or update a GeoJSON source. */
      setSource: function (id, geojson) {
        try {
          if (!map.addSource) throw new Error('Map does not support addSource');

          // If the source exists, update it. Otherwise add a new one.
          if (map.getSource) {
            var existing = map.getSource(id);
            if (existing) {
              if (typeof existing.setData !== 'function') {
                throw new Error('Existing source cannot be updated');
              }
              existing.setData(geojson);
              return true;
            }
          }

          map.addSource(id, { type: 'geojson', data: geojson });
          if (map.getSource && !map.getSource(id)) {
            throw new Error('GeoJSON source was not created');
          }
          return true;
        } catch (err) {
          console.warn('[komoot-overlay] setSource error:', err.message);
          throw err;
        }
      },

      /** Ensure that the given layers exist, creating or updating as needed. */
      ensureLayers: function (layers) {
        try {
          if (!map.addLayer) throw new Error('Map does not support addLayer');
          for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];

            // If the layer exists, update its paint/layout properties.
            if (map.getLayer) {
              var existing = map.getLayer(layer.id);
              if (existing) {
                map.setLayoutProperty(layer.id, 'visibility', layer.visible !== false ? 'visible' : 'none');
                if (layer.paint) {
                  for (var key in layer.paint) {
                    map.setPaintProperty(layer.id, key, layer.paint[key]);
                  }
                }
                continue;
              }
            }

            // Add the layer after its source is ready.
            if (map.addLayer) {
              map.addLayer(layer);
            }
            if (map.getLayer && !map.getLayer(layer.id)) {
              throw new Error('Layer was not created: ' + layer.id);
            }
          }
          return true;
        } catch (err) {
          console.warn('[komoot-overlay] ensureLayers error:', err.message);
          throw err;
        }
      },

      /** Toggle visibility of a layer by ID. */
      setLayerVisibility: function (id, visible) {
        try {
          if (!map.getLayer || !map.setLayoutProperty) throw new Error('Map does not support layer visibility');
          var layer = map.getLayer(id);
          if (layer) {
            map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
            return true;
          }
          throw new Error('Layer not found: ' + id);
        } catch (err) {
          console.warn('[komoot-overlay] setLayerVisibility error:', err.message);
          throw err;
        }
      },

      /** Remove a layer by ID. */
      removeLayer: function (id) {
        try {
          if (!map.removeLayer) throw new Error('Map does not support removeLayer');
          map.removeLayer(id);
          return true;
        } catch (err) {
          console.warn('[komoot-overlay] removeLayer error:', err.message);
          throw err;
        }
      },

      /** Remove a source by ID. */
      removeSource: function (id) {
        try {
          if (!map.removeSource) throw new Error('Map does not support removeSource');
          map.removeSource(id);
          return true;
        } catch (err) {
          console.warn('[komoot-overlay] removeSource error:', err.message);
          throw err;
        }
      },

      /** Register a callback to fire when the style reloads. Returns an unsubscribe function. */
      onStyleLoad: function (listener) {
        styleLoadListeners.push(listener);
        return function () {
          var idx = styleLoadListeners.indexOf(listener);
          if (idx !== -1) { styleLoadListeners.splice(idx, 1); }
        };
      },

      /** Register a callback to fire on map-relevant changes. Returns an unsubscribe function. */
      onMapChange: function (listener) {
        mapChangeListeners.push(listener);

        // Listen for style.load as a proxy for map changes.
        try {
          map.on('style.load', function () {
            for (var i = 0; i < mapChangeListeners.length; i++) {
              mapChangeListeners[i]();
            }
          });
        } catch (_) {}

        return function () {
          var idx = mapChangeListeners.indexOf(listener);
          if (idx !== -1) { mapChangeListeners.splice(idx, 1); }
        };
      },

      /** Get the current map bounds (useful for diagnostics). */
      getBounds: function () {
        return getBounds(map);
      },

      /** Get the map's container element (useful for diagnostics). */
      getContainer: function () {
        try { return map.getCanvas ? map.getCanvas() : null; } catch (_) { return null; }
      },

      /** Get the underlying map object for diagnostics. */
      _getMap: function () { return map; }
    };
  }

  // ---------- Bridge communication ----------------------------------------

  /** Dispatch a custom DOM event carrying data to the isolated world. */
  function dispatchBridgeEvent(eventName, detail) {
    var event;
    try {
      event = new CustomEvent('komootOverlay:' + eventName, {
        bubbles: true,
        detail: detail || {}
      });
    } catch (e) {
      // Fallback for older browsers.
      event = document.createEvent('CustomEvent');
      event.initCustomEvent('komootOverlay:' + eventName, true, false, detail || {});
    }
    document.dispatchEvent(event);
  }

  /** Listen for events dispatched by the content script (isolated world). */
  function listenForBridgeEvents(onMessage) {
    document.addEventListener('komootOverlay:message', function (event) {
      if (event.detail && typeof onMessage === 'function') {
        onMessage(event.detail);
      }
    });
  }

  // ---------- Map discovery with polling ----------------------------------

  /** The currently discovered map adapter, or null. */
  var currentAdapter = null;

  /** Interval ID for periodic map-instance discovery. Cleared when the adapter is removed. */
  var mapInstanceInterval = null;

  /** Clear the periodic map-instance polling interval. */
  function clearMapInstancePolling() {
    if (mapInstanceInterval !== null) { clearInterval(mapInstanceInterval); mapInstanceInterval = null; }
  }

  /** Whether we are actively trying to find the map. */
  var isSearching = false;

  /** Maximum polling attempts before giving up. */
  var MAX_POLL_ATTEMPTS = 60; // ~30 seconds at 500ms intervals.

  /** Current polling attempt count. */
  var pollAttempts = 0;

  function tryFindAndAdapt() {
    if (isSearching) return;
    isSearching = true;

    function poll() {
      if (pollAttempts >= MAX_POLL_ATTEMPTS) {
        isSearching = false;
        dispatchBridgeEvent('mapNotFound', {});
        return;
      }

      var mapInstance = findMapInstance();
      if (mapInstance) {
        currentAdapter = createAdapter(mapInstance);
        isSearching = false;

        dispatchBridgeEvent('mapFound', {
          adapterId: 'main-bridge-' + Date.now(),
          bounds: currentAdapter.getBounds() ? {
            northEast: [currentAdapter.getBounds().getNorthEast().lat, currentAdapter.getBounds().getNorthEast().lng],
            southWest: [currentAdapter.getBounds().getSouthWest().lat, currentAdapter.getBounds().getSouthWest().lng]
          } : null
        });

        return; // Stop polling once found.
      }

      pollAttempts++;
      setTimeout(poll, 500); // Poll every 500ms.
    }

    poll();
  }

  /** Public API for the content script to request map discovery. */
  function startDiscovery() {
    if (currentAdapter && currentAdapter.isReady()) return;

    pollAttempts = 0;
    tryFindAndAdapt();
  }

  /** Refresh the map reference if the current one is no longer valid. */
  function refreshMapReference(callback) {
    if (currentAdapter && currentAdapter.isReady()) {
      if (typeof callback === 'function') {
        callback(currentAdapter);
      }
      return;
    }

    // Try to find a new map instance.
    var mapInstance = findMapInstance();
    if (mapInstance) {
      currentAdapter = createAdapter(mapInstance);
      dispatchBridgeEvent('mapFound', {
        adapterId: 'main-bridge-' + Date.now(),
        bounds: currentAdapter.getBounds() ? {
          northEast: [currentAdapter.getBounds().getNorthEast().lat, currentAdapter.getBounds().getNorthEast().lng],
          southWest: [currentAdapter.getBounds().getSouthWest().lat, currentAdapter.getBounds().getSouthWest().lng]
        } : null
      });

      if (typeof callback === 'function') {
        callback(currentAdapter);
      }
    } else if (typeof callback === 'function') {
      callback(null);
    }
  }

  // ---------- SPA navigation detection ------------------------------------

  /** Detect URL changes via pushState / popstate. */
  function observeNavigation(onNavigate) {
    var originalPushState = history.pushState;
    var originalReplaceState = history.replaceState;

    history.pushState = function () {
      originalPushState.apply(this, arguments);
      if (typeof onNavigate === 'function') { onNavigate(); }
    };

    history.replaceState = function () {
      originalReplaceState.apply(this, arguments);
      if (typeof onNavigate === 'function') { onNavigate(); }
    };

    window.addEventListener('popstate', function () {
      if (typeof onNavigate === 'function') { onNavigate(); }
    });

    // Also watch for body mutations that may indicate SPA navigation.
    try {
      var observer = new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var mutation = mutations[i];
          if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
            // Check if a new map canvas appeared.
            for (var j = 0; j < mutation.addedNodes.length; j++) {
              var node = mutation.addedNodes[j];
              if (node.nodeType === 1 && node.classList) {
                var selector = 'canvas.mapboxgl-canvas, canvas.maplibregl-canvas';
                var isMapCanvas = node.matches && node.matches(selector);
                var canvases = node.querySelectorAll ? node.querySelectorAll(selector) : [];
                if ((isMapCanvas || canvases.length > 0) && currentAdapter && !currentAdapter.isReady()) {
                  if (typeof onNavigate === 'function') { onNavigate(); }
                }
              }
            }
          }
        }
      });

      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });

      return function () { observer.disconnect(); };
    } catch (_) {
      // MutationObserver not available.
      return function () {};
    }
  }

  // ---------- Expose to content script ------------------------------------

  window.__komootOverlayBridge = {
    startDiscovery: startDiscovery,
    refreshMapReference: refreshMapReference,
    observeNavigation: observeNavigation,
    namespaceId: namespaceId,
    _getMap: function () { return currentAdapter ? currentAdapter._getMap() : null; },
    _getOverlayDiagnostics: getOverlayDiagnostics,
    _createAdapter: function (mapInstance) { return createAdapter(mapInstance); }
  };

  var activeOverlayDefinitions = {};

  // ---------- Tooltip state -----------------------------------------------
  /** Whether tooltips are enabled on the map. */
  var tooltipEnabled = false;
  /** Cleanup function for the mousemove listener, or null. */
  var tooltipMouseHandler = null;

  function getOverlayDiagnostics() {
    var map = currentAdapter ? currentAdapter._getMap() : null;
    if (!map) return { ready: false, overlayCount: 0, overlays: [] };

    var overlays = [];
    for (var overlayId in activeOverlayDefinitions) {
      if (!activeOverlayDefinitions.hasOwnProperty(overlayId)) continue;

      var definition = activeOverlayDefinitions[overlayId];
      var sourcePresent = null;
      try {
        sourcePresent = !!map.getSource(definition.sourceId);
      } catch (_) {}

      var layers = [];
      for (var i = 0; i < definition.layers.length; i++) {
        var layer = definition.layers[i];
        var exists = null;
        var visibility = 'unknown';
        var opacity = null;
        var renderedFeatures = null;

        try {
          exists = !!map.getLayer(layer.id);
        } catch (_) {}

        if (exists && typeof map.getLayoutProperty === 'function') {
          try {
            var layoutVisibility = map.getLayoutProperty(layer.id, 'visibility');
            visibility = layoutVisibility === undefined ? 'visible' : layoutVisibility;
          } catch (_) {}
        }

        var opacityProperty = layer.type === 'line' ? 'line-opacity' :
          (layer.type === 'fill' ? 'fill-opacity' :
            (layer.type === 'circle' ? 'circle-opacity' : null));
        if (exists && opacityProperty && typeof map.getPaintProperty === 'function') {
          try {
            var opacityValue = map.getPaintProperty(layer.id, opacityProperty);
            if (typeof opacityValue === 'number') opacity = opacityValue;
          } catch (_) {}
        }

        if (exists && typeof map.queryRenderedFeatures === 'function') {
          try {
            renderedFeatures = map.queryRenderedFeatures(undefined, { layers: [layer.id] }).length;
          } catch (_) {}
        }

        layers.push({
          type: layer.type,
          exists: exists,
          visibility: visibility,
          opacity: opacity,
          renderedFeatures: renderedFeatures
        });
      }

      overlays.push({
        sourcePresent: sourcePresent,
        featureCount: definition.geojson && Array.isArray(definition.geojson.features)
          ? definition.geojson.features.length
          : 0,
        layers: layers
      });
    }

    return {
      ready: currentAdapter.isReady(),
      overlayCount: overlays.length,
      overlays: overlays
    };
  }

  function dispatchBridgeResponse(requestId, payload, error) {
    document.dispatchEvent(new CustomEvent('komootOverlay:response', {
      bubbles: true,
      detail: {
        requestId: requestId,
        success: !error,
        payload: payload || {},
        error: error || null
      }
    }));
  }

  document.addEventListener('komootOverlay:request', function (event) {
    var detail = event.detail;
    if (!detail || !detail.requestId || typeof detail.action !== 'string' || detail.action === 'runDiagnostics') return;

    console.log('[komoot-overlay:debug] received action:', detail.action);

    var requestId = detail.requestId;
    var payload = detail.payload || {};

    try {
      if (detail.action === 'getStatus') {
        var map = currentAdapter ? currentAdapter._getMap() : null;
        dispatchBridgeResponse(requestId, {
          ready: !!(map && currentAdapter.isReady()),
          hasMap: !!map
        });
        return;
      }

      if (!currentAdapter) {
        var found = findMapInstance();
        if (found) currentAdapter = createAdapter(found);
      }

      if (!currentAdapter || !currentAdapter.isReady()) {
        dispatchBridgeResponse(requestId, {}, 'Map not ready');
        return;
      }

      if (detail.action === 'applyOverlay') {
        var sourceApplied = currentAdapter.setSource(payload.sourceId, payload.geojson);
        var layersApplied = currentAdapter.ensureLayers(payload.layers);
        if (!sourceApplied || !layersApplied) {
          dispatchBridgeResponse(requestId, {}, 'Overlay creation was not confirmed');
          return;
        }
        activeOverlayDefinitions[payload.layerId] = {
          sourceId: payload.sourceId,
          geojson: payload.geojson,
          layers: payload.layers
        };
        dispatchBridgeResponse(requestId, { applied: true });
        return;
      }

      if (detail.action === 'setVisibility') {
        var layers = payload.layers || [];
        for (var i = 0; i < layers.length; i++) {
          try {
            currentAdapter.setLayerVisibility(layers[i].id, payload.visible);
          } catch (e) {
            console.warn('setVisibility failed for layer ' + layers[i].id, e);
          }
          layers[i].visible = payload.visible;
        }
        if (activeOverlayDefinitions[payload.layerId]) {
          activeOverlayDefinitions[payload.layerId].layers = layers;
        }
        dispatchBridgeResponse(requestId, { applied: true });
        return;
      }

      if (detail.action === 'removeOverlay') {
        var definition = activeOverlayDefinitions[payload.layerId];
        if (definition) {
          for (var j = 0; j < definition.layers.length; j++) {
            currentAdapter.removeLayer(definition.layers[j].id);
          }
          currentAdapter.removeSource(definition.sourceId);
          delete activeOverlayDefinitions[payload.layerId];
        }
        if (!currentAdapter) { clearMapInstancePolling(); }
        dispatchBridgeResponse(requestId, { removed: true });
        return;
      }

      if (detail.action === 'registerTooltipHandler') {
        // Set up a mousemove listener on the map to show tooltips.
        console.log('[komoot-overlay:debug] registerTooltipHandler called');

        // Remove any existing handler before registering a new one (e.g. after style reload).
        if (tooltipMouseHandler) {
          var currentMap = currentAdapter ? currentAdapter._getMap() : null;
          try { currentMap.off('mousemove', tooltipMouseHandler); } catch (_) {}
        }

        tooltipMouseHandler = function (e) {
          console.log('[komoot-overlay:debug] map mousemove fired, tooltipEnabled:', tooltipEnabled);
          if (!tooltipEnabled) {
            console.log('[komoot-overlay:debug] hiding tooltip (enabled:', tooltipEnabled, ')');
            hideTooltip();
            return;
          }

          // Collect layer IDs dynamically so newly loaded overlays are included.
          var layerIds = [];
          for (var oid in activeOverlayDefinitions) {
            if (!activeOverlayDefinitions.hasOwnProperty(oid)) continue;
            var ol = activeOverlayDefinitions[oid];
            for (var li = 0; li < ol.layers.length; li++) {
              layerIds.push(ol.layers[li].id);
            }
          }
          console.log('[komoot-overlay:debug] layerIds for tooltip:', layerIds);

          if (!layerIds.length) {
            console.log('[komoot-overlay:debug] hiding tooltip (no layerIds)');
            hideTooltip();
            return;
          }

          var map = currentAdapter ? currentAdapter._getMap() : null;
          if (!map) { hideTooltip(); return; }

          var features = map.queryRenderedFeatures(e.point, { layers: layerIds });
          console.log('[komoot-overlay:debug] queryRenderedFeatures returned', features ? features.length : 0, 'features');

          if (features && features.length > 0) {
            console.log('[komoot-overlay:debug] showing tooltip with properties:', Object.keys(features[0].properties));
            // Show properties from the first hit feature.
            showTooltip(features[0].properties, e.originalEvent.clientX, e.originalEvent.clientY);
          } else {
            console.log('[komoot-overlay:debug] no features at point, hiding tooltip');
            hideTooltip();
          }
        };

        var map = currentAdapter ? currentAdapter._getMap() : null;
        try { map && map.on('mousemove', tooltipMouseHandler); } catch (err) { console.warn('[komoot-overlay:debug] failed to register mousemove:', err.message); }

        // Also listen on the canvas element directly.  When the map is wrapped
        // by Leaflet (leaflet-maplibregl), MapLibre's map.on('mousemove')
        // never fires because Leaflet intercepts DOM events on its own pane.
        // Registering on the canvas catches the event regardless.
        (function registerCanvasListener() {
          var canvas = null;
          try { canvas = map.getCanvas(); } catch (_) {}
          if (!canvas) return;
          canvas.addEventListener('mousemove', function (domEvent) {
            // Create a synthetic MapLibre event with point coordinates.
            var rect = canvas.getBoundingClientRect();
            var point = {
              x: domEvent.clientX - rect.left,
              y: domEvent.clientY - rect.top
            };
            var maplibreEvent = Object.create(domEvent);
            maplibreEvent.point = point;
            maplibreEvent.originalEvent = domEvent;
            tooltipMouseHandler(maplibreEvent);
          });
        })();

        // Re-register canvas listener on style.load in case Leaflet destroys
        // and recreates the canvas (e.g. during a zoom animation).
        (function registerCanvasOnLoad() {
          try {
            map.on('style.load', function onCanvasChange() {
              map.off('style.load', onCanvasChange);
              setTimeout(function () { map.on('style.load', onCanvasChange); }, 100);
              (function rebindCanvas() {
                var canvas = null;
                try { canvas = map.getCanvas(); } catch (_) {}
                if (!canvas) return;
                canvas.onmousemove = null;
                canvas.addEventListener('mousemove', function (domEvent) {
                  var rect = canvas.getBoundingClientRect();
                  var point = {
                    x: domEvent.clientX - rect.left,
                    y: domEvent.clientY - rect.top
                  };
                  var maplibreEvent = Object.create(domEvent);
                  maplibreEvent.point = point;
                  tooltipMouseHandler(maplibreEvent);
                });
              })();
            });
          } catch (_) {}
        })();

        // Wait for all GeoJSON sources to finish loading before reporting
        // registration complete. This prevents queryRenderedFeatures from
        // returning empty arrays for just-loaded overlays.
        function sourcesLoaded() {
          for (var oid in activeOverlayDefinitions) {
            if (!activeOverlayDefinitions.hasOwnProperty(oid)) continue;
            var src = map ? map.getSource(activeOverlayDefinitions[oid].sourceId) : null;
            if (!src) return false;
            // Maplibre/Mapbox GL exposes source.loaded() starting from v2.x.
            if (typeof src.loaded === 'function' && !src.loaded()) return false;
          }
          return true;
        }

        // Poll until sources are loaded, with a safety timeout.
        (function checkSources(retries) {
          if (retries <= 0 || sourcesLoaded()) {
            dispatchBridgeResponse(requestId, { registered: true });
            return;
          }
          setTimeout(function () { checkSources(retries - 1); }, 50);
        })(40);  // Up to 2 seconds (40 * 50ms).
        return;
      }

      if (detail.action === 'setTooltipEnabled') {
        console.log('[komoot-overlay:debug] setTooltipEnabled called with:', payload.enabled);
        tooltipEnabled = payload.enabled;
        dispatchBridgeResponse(requestId, { enabled: tooltipEnabled });
        return;
      }

      dispatchBridgeResponse(requestId, {}, 'Unknown bridge action');
    } catch (err) {
      dispatchBridgeResponse(requestId, {}, err && err.message ? err.message : 'Bridge action failed');
    }
  });

  function reapplyActiveOverlays() {
    if (!currentAdapter) return;
    var map = currentAdapter._getMap();
    if (!map || !currentAdapter.isReady()) return;

    for (var overlayId in activeOverlayDefinitions) {
      if (!activeOverlayDefinitions.hasOwnProperty(overlayId)) continue;
      var overlay = activeOverlayDefinitions[overlayId];
      try {
        currentAdapter.setSource(overlay.sourceId, overlay.geojson);
        currentAdapter.ensureLayers(overlay.layers);
      } catch (_) {}
    }
  }

  observeNavigation(function () {
    setTimeout(function () {
      refreshMapReference(function (adapter) {
        if (adapter) reapplyActiveOverlays();
      });
    }, 250);
  });

  var lastObservedMap = currentAdapter ? currentAdapter._getMap() : null;
  mapInstanceInterval = setInterval(function () {
    var discovered = findMapInstance();
    if (!discovered) return;
    if (discovered !== lastObservedMap) {
      lastObservedMap = discovered;
      currentAdapter = createAdapter(discovered);
      reapplyActiveOverlays();
      dispatchBridgeEvent('mapFound', { adapterId: 'main-bridge-' + Date.now() });
    }
  }, 1000);

  // Auto-discover on load (for pages that already have the map rendered).
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      setTimeout(startDiscovery, 1000); // Delay to let Komoot initialize.
    });
  } else {
    setTimeout(startDiscovery, 1000);
  }

})();
