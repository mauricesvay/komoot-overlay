/**
 * page-world.js — Main-world bridge for discovering the Komoot Mapbox/MapLibre map.
 *
 * This script runs in the page's own context (main world) where it has direct
 * access to Mapbox GL JS globals and the active map instance. It exchanges
 * requests and responses with the isolated content script via DOM events.
 */

(function () {
  'use strict';

  /**
   * @typedef {object} OverlayDefinition
   * @property {string} sourceId - Map source ID.
   * @property {object} geojson - GeoJSON source data.
   * @property {object[]} layers - Map layer definitions.
   */

  /** Render feature tooltips and manage map and canvas listeners. */
  class TooltipController {
    /**
     * @param {Object<string, OverlayDefinition>} activeOverlayDefinitions - Shared overlay state.
     * @param {function(): ?object} getMap - Return the currently adapted map.
     */
    constructor(activeOverlayDefinitions, getMap) {
      this.activeOverlayDefinitions = activeOverlayDefinitions;
      this.getMap = getMap;
      this.tooltipMap = null;
      this.tooltipCanvas = null;
      this.tooltipMouseHandler = this.tooltipMouseHandler.bind(this);
      this.tooltipCanvasMouseHandler = this.tooltipCanvasMouseHandler.bind(this);
      this.bindTooltipCanvas = this.bindTooltipCanvas.bind(this);
    }

    /** Inject tooltip styles into the page (once). */
    injectTooltipStyles() {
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
    ensureTooltipElement() {
      if (document.getElementById('komoot-overlay-tooltip')) return;
      console.log('[komoot-overlay:debug] creating tooltip DOM element');
      this.injectTooltipStyles();
      var tt = document.createElement('div');
      tt.id = 'komoot-overlay-tooltip';
      document.body.appendChild(tt);
    }

    /**
     * Show displayable feature properties near the pointer.
     * @param {Object<string, *>} properties - Feature properties.
     * @param {number} clientX - Pointer viewport X coordinate.
     * @param {number} clientY - Pointer viewport Y coordinate.
     */
    showTooltip(properties, clientX, clientY) {
      console.log('[komoot-overlay:debug] showTooltip called with properties:', Object.keys(properties), 'at', clientX, clientY);
      this.ensureTooltipElement();
      var tt = document.getElementById('komoot-overlay-tooltip');
      if (!tt) {
        console.warn('[komoot-overlay:debug] tooltip element not found after ensureTooltipElement');
        return;
      }

      var keys = Object.keys(properties);
      keys = keys.filter(function (k) {
        var lower = k.toLowerCase();
        return lower !== 'id' && lower !== '_id';
      });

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
        if (val == null || val === '' || typeof val === 'boolean') continue;
        html += '<div class="tt-prop"><span class="tt-label">' + this.escapeHtml(keys[i]) + ':</span><span>' + this.escapeHtml(String(val)) + '</span></div>';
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
    hideTooltip() {
      var tt = document.getElementById('komoot-overlay-tooltip');
      if (tt) {
        console.log('[komoot-overlay:debug] hiding tooltip');
        tt.style.display = 'none';
      }
    }

    /**
     * Escape text before inserting it into tooltip HTML.
     * @param {string} text - Text to escape.
     * @returns {string} HTML-escaped text.
     */
    escapeHtml(text) {
      var map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
      return String(text).replace(/[&<>"']/g, function (ch) { return map[ch]; });
    }

    /**
     * Query active overlay layers and update the tooltip for a map pointer event.
     * @param {object} e - Map event with point and originalEvent properties.
     */
    tooltipMouseHandler(e) {
      var layerIds = [];
      for (var oid in this.activeOverlayDefinitions) {
        if (!this.activeOverlayDefinitions.hasOwnProperty(oid)) continue;
        var layers = this.activeOverlayDefinitions[oid].layers;
        for (var i = 0; i < layers.length; i++) {
          layerIds.push(layers[i].id);
        }
      }

      var map = this.getMap();
      if (!map || !layerIds.length) { this.hideTooltip(); return; }

      var features = map.queryRenderedFeatures(e.point, { layers: layerIds });
      if (features && features.length > 0) {
        this.showTooltip(features[0].properties, e.originalEvent.clientX, e.originalEvent.clientY);
      } else {
        this.hideTooltip();
      }
    }

    /**
     * Translate a canvas pointer event into map-relative coordinates.
     * @param {MouseEvent} event - Canvas mousemove event.
     */
    tooltipCanvasMouseHandler(event) {
      var rect = this.tooltipCanvas.getBoundingClientRect();
      this.tooltipMouseHandler({
        point: { x: event.clientX - rect.left, y: event.clientY - rect.top },
        originalEvent: event
      });
    }

    /** Bind the current canvas; Leaflet can intercept map mouse events. */
    bindTooltipCanvas() {
      var canvas = this.tooltipMap.getCanvas();
      if (canvas === this.tooltipCanvas) return;
      if (this.tooltipCanvas) this.tooltipCanvas.removeEventListener('mousemove', this.tooltipCanvasMouseHandler);
      this.tooltipCanvas = canvas;
      if (this.tooltipCanvas) this.tooltipCanvas.addEventListener('mousemove', this.tooltipCanvasMouseHandler);
    }

    /**
     * Bind tooltip listeners to a map, removing listeners from the previous map.
     * @param {object} map - Mapbox GL JS or MapLibre map.
     */
    registerTooltipHandler(map) {
      if (map === this.tooltipMap) {
        this.bindTooltipCanvas();
        return;
      }
      if (this.tooltipMap) {
        this.tooltipMap.off('mousemove', this.tooltipMouseHandler);
        this.tooltipMap.off('style.load', this.bindTooltipCanvas);
      }
      if (this.tooltipCanvas) this.tooltipCanvas.removeEventListener('mousemove', this.tooltipCanvasMouseHandler);
      this.tooltipCanvas = null;
      this.tooltipMap = map;
      map.on('mousemove', this.tooltipMouseHandler);
      map.on('style.load', this.bindTooltipCanvas);
      this.bindTooltipCanvas();
    }
  }

  /** Locate Komoot's map using page globals, canvas handles, or React context. */
  class MapDetector {
    /**
     * Try to locate the Mapbox / MapLibre map instance that Komoot is using.
     *
     * @returns {?object} The first usable map, or null.
     */
    static findMapInstance() {
      if (typeof window.mapboxgl !== 'undefined' || typeof window.maplibregl !== 'undefined') {
        var mapInstance = this.detectMapFromGlobals();
        if (mapInstance) return mapInstance;
      }
      return this.detectMapFromCanvas();
    }

    /**
     * Inspect library instances and map handles on canvases and their containers.
     * @returns {?object} The first usable map, or null.
     */
    static detectMapFromGlobals() {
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

    /**
     * Inspect canvas handles, then the Komoot React context.
     * @returns {?object} The first usable map, or null.
     */
    static detectMapFromCanvas() {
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

      return this.detectMapFromKomootReactContext();
    }

    /**
     * Follow only the bounded React Fiber return chain from a recognized map
     * canvas to Komoot's named MapGl context provider.
     * @returns {?object} A matching map, or null.
     */
    static detectMapFromKomootReactContext() {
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

            if (this.isMapInstanceForCanvas(map, canvas)) return map;
          }
        }
      }

      return null;
    }

    /**
     * Confirm a provider's map exposes the adapter API and owns the canvas.
     * @param {object} map - Candidate map.
     * @param {HTMLCanvasElement} canvas - Canvas being inspected.
     * @returns {boolean} Whether the map matches the canvas.
     */
    static isMapInstanceForCanvas(map, canvas) {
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
  }

  /** Wrap a discovered Mapbox GL JS map instance. */
  class MapOverlayAdapter {
    /**
     * @param {object} map - Mapbox GL JS or MapLibre map.
     * @param {Object<string, OverlayDefinition>} activeOverlayDefinitions - Shared overlay state.
     */
    constructor(map, activeOverlayDefinitions) {
      this.map = map;
      this.activeOverlayDefinitions = activeOverlayDefinitions;
      this.registerStyleLoadHandler();
    }

    /** Restore active sources and layers when the map style reloads. */
    registerStyleLoadHandler() {
      var map = this.map;
      var activeOverlayDefinitions = this.activeOverlayDefinitions;
      try {
        map.on('style.load', function onStyleLoad() {
          map.off('style.load', onStyleLoad);
          setTimeout(function () { map.on('style.load', onStyleLoad); }, 100);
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

    /**
     * Check whether the map is ready for overlay operations.
     * @returns {boolean} Whether the map style is ready.
     */
    isReady() {
      var map = this.map;
      try {
        return map.isStyleLoaded ? map.isStyleLoaded() : true;
      } catch (_) {
        return false;
      }
    }

    /**
     * Add or update a GeoJSON source.
     * @param {string} id - Source ID.
     * @param {object} geojson - GeoJSON source data.
     * @returns {boolean} True if the source was added or updated.
     * @throws {Error} If the source cannot be added or updated.
     */
    setSource(id, geojson) {
      var map = this.map;
      try {
        if (!map.addSource) throw new Error('Map does not support addSource');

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
    }

    /**
     * Create missing layers or update existing layers' visibility and paint.
     * @param {object[]} layers - Map layer definitions.
     * @returns {boolean} True if all layers were processed.
     * @throws {Error} If a layer cannot be added or updated.
     */
    ensureLayers(layers) {
      var map = this.map;
      try {
        if (!map.addLayer) throw new Error('Map does not support addLayer');
        for (var i = 0; i < layers.length; i++) {
          var layer = layers[i];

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
    }

    /**
     * Remove a layer.
     * @param {string} id - Layer ID.
     * @returns {boolean} True if removal succeeded.
     * @throws {Error} If the map cannot remove the layer.
     */
    removeLayer(id) {
      var map = this.map;
      try {
        if (!map.removeLayer) throw new Error('Map does not support removeLayer');
        map.removeLayer(id);
        return true;
      } catch (err) {
        console.warn('[komoot-overlay] removeLayer error:', err.message);
        throw err;
      }
    }

    /**
     * Remove a source.
     * @param {string} id - Source ID.
     * @returns {boolean} True if removal succeeded.
     * @throws {Error} If the map cannot remove the source.
     */
    removeSource(id) {
      var map = this.map;
      try {
        if (!map.removeSource) throw new Error('Map does not support removeSource');
        map.removeSource(id);
        return true;
      } catch (err) {
        console.warn('[komoot-overlay] removeSource error:', err.message);
        throw err;
      }
    }

    /**
     * Get the current map bounds.
     * @returns {?object} Bounds, or null if unavailable.
     */
    getBounds() {
      try {
        return this.map.getBounds ? this.map.getBounds() : null;
      } catch (_) {
        return null;
      }
    }

    /**
     * Get the underlying map.
     * @returns {object} Mapbox GL JS or MapLibre map.
     */
    _getMap() { return this.map; }
  }

  /** Coordinate map discovery, overlay state, navigation, and DOM messaging. */
  class PageWorldBridge {
    /** Initialize bridge state and the tooltip controller. */
    constructor() {
      this.currentAdapter = null;
      this.isSearching = false;
      this.pollAttempts = 0;
      this.activeOverlayDefinitions = {};
      this.tooltip = new TooltipController(
        this.activeOverlayDefinitions,
        () => this.currentAdapter ? this.currentAdapter._getMap() : null
      );
    }

    /** Poll for a map until one is found or the attempt limit is reached. */
    tryFindAndAdapt() {
      if (this.isSearching) return;
      this.isSearching = true;

      const poll = () => {
        if (this.pollAttempts >= 60) { // ~30 seconds at 500ms intervals.
          this.isSearching = false;
          console.warn('[komoot-overlay] Could not find a Mapbox map instance on this page.');
          return;
        }

        var mapInstance = MapDetector.findMapInstance();
        if (mapInstance) {
          this.currentAdapter = new MapOverlayAdapter(mapInstance, this.activeOverlayDefinitions);
          this.isSearching = false;

          return;
        }

        this.pollAttempts++;
        setTimeout(poll, 500);
      };

      poll();
    }

    /** Start map discovery unless the current adapter is ready. */
    startDiscovery() {
      if (this.currentAdapter && this.currentAdapter.isReady()) return;

      this.pollAttempts = 0;
      this.tryFindAndAdapt();
    }

    /**
     * Reuse a ready adapter or find a new map.
     * @param {function(?MapOverlayAdapter): void} [callback] - Receives the adapter or null.
     */
    refreshMapReference(callback) {
      if (this.currentAdapter && this.currentAdapter.isReady()) {
        if (typeof callback === 'function') {
          callback(this.currentAdapter);
        }
        return;
      }

      var mapInstance = MapDetector.findMapInstance();
      if (mapInstance) {
        this.currentAdapter = new MapOverlayAdapter(mapInstance, this.activeOverlayDefinitions);
        if (typeof callback === 'function') {
          callback(this.currentAdapter);
        }
      } else if (typeof callback === 'function') {
        callback(null);
      }
    }

    /**
     * Observe history changes and map-canvas mutations.
     * @param {function(): void} onNavigate - Called when navigation is detected.
     * @returns {function(): void} Disconnects the mutation observer, if installed.
     */
    observeNavigation(onNavigate) {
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

      try {
        var observer = new MutationObserver((mutations) => {
          for (var i = 0; i < mutations.length; i++) {
            var mutation = mutations[i];
            if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
              for (var j = 0; j < mutation.addedNodes.length; j++) {
                var node = mutation.addedNodes[j];
                if (node.nodeType === 1 && node.classList) {
                  var selector = 'canvas.mapboxgl-canvas, canvas.maplibregl-canvas';
                  var isMapCanvas = node.matches && node.matches(selector);
                  var canvases = node.querySelectorAll ? node.querySelectorAll(selector) : [];
                  if ((isMapCanvas || canvases.length > 0) && this.currentAdapter && !this.currentAdapter.isReady()) {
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

    /**
     * Dispatch a response to an isolated-world request.
     * @param {string} requestId - Request correlation ID.
     * @param {object} [payload] - Response data.
     * @param {string} [error] - Error message, if the request failed.
     */
    dispatchBridgeResponse(requestId, payload, error) {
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

    /**
     * Process a bridge request and dispatch its response.
     * @param {CustomEvent} event - Request event containing an action and payload.
     */
    handleRequest(event) {
      var detail = event.detail;
      if (!detail || !detail.requestId || typeof detail.action !== 'string') return;

      console.log('[komoot-overlay:debug] received action:', detail.action);

      var requestId = detail.requestId;
      var payload = detail.payload || {};

      try {
        if (detail.action === 'getStatus') {
          var map = this.currentAdapter ? this.currentAdapter._getMap() : null;
          this.dispatchBridgeResponse(requestId, {
            ready: !!(map && this.currentAdapter.isReady()),
            hasMap: !!map
          });
          return;
        }

        if (!this.currentAdapter) {
          var found = MapDetector.findMapInstance();
          if (found) this.currentAdapter = new MapOverlayAdapter(found, this.activeOverlayDefinitions);
        }

        if (!this.currentAdapter || !this.currentAdapter.isReady()) {
          this.dispatchBridgeResponse(requestId, {}, 'Map not ready');
          return;
        }

        if (detail.action === 'applyOverlay') {
          var sourceApplied = this.currentAdapter.setSource(payload.sourceId, payload.geojson);
          var layersApplied = this.currentAdapter.ensureLayers(payload.layers);
          if (!sourceApplied || !layersApplied) {
            this.dispatchBridgeResponse(requestId, {}, 'Overlay creation was not confirmed');
            return;
          }
          this.activeOverlayDefinitions[payload.layerId] = {
            sourceId: payload.sourceId,
            geojson: payload.geojson,
            layers: payload.layers
          };
          this.tooltip.registerTooltipHandler(this.currentAdapter._getMap());
          this.dispatchBridgeResponse(requestId, { applied: true });
          return;
        }

        if (detail.action === 'removeOverlay') {
          var definition = this.activeOverlayDefinitions[payload.layerId];
          if (definition) {
            for (var j = 0; j < definition.layers.length; j++) {
              this.currentAdapter.removeLayer(definition.layers[j].id);
            }
            this.currentAdapter.removeSource(definition.sourceId);
            delete this.activeOverlayDefinitions[payload.layerId];
          }
          this.dispatchBridgeResponse(requestId, { removed: true });
          return;
        }

        this.dispatchBridgeResponse(requestId, {}, 'Unknown bridge action');
      } catch (err) {
        this.dispatchBridgeResponse(requestId, {}, err && err.message ? err.message : 'Bridge action failed');
      }
    }

    /** Restore active overlays and tooltip listeners on the current ready map. */
    reapplyActiveOverlays() {
      if (!this.currentAdapter) return;
      var map = this.currentAdapter._getMap();
      if (!map || !this.currentAdapter.isReady()) return;
      if (Object.keys(this.activeOverlayDefinitions).length) this.tooltip.registerTooltipHandler(map);

      for (var overlayId in this.activeOverlayDefinitions) {
        if (!this.activeOverlayDefinitions.hasOwnProperty(overlayId)) continue;
        var overlay = this.activeOverlayDefinitions[overlayId];
        try {
          this.currentAdapter.setSource(overlay.sourceId, overlay.geojson);
          this.currentAdapter.ensureLayers(overlay.layers);
        } catch (_) {}
      }
    }

    /** Expose the bridge, register listeners, and start map discovery. */
    start() {
      window.__komootOverlayBridge = {
        observeNavigation: this.observeNavigation.bind(this),
        _getMap: () => this.currentAdapter ? this.currentAdapter._getMap() : null
      };

      document.addEventListener('komootOverlay:request', this.handleRequest.bind(this));

      this.observeNavigation(() => {
        setTimeout(() => {
          this.refreshMapReference((adapter) => {
            if (adapter) this.reapplyActiveOverlays();
          });
        }, 250);
      });

      var lastObservedMap = this.currentAdapter ? this.currentAdapter._getMap() : null;
      setInterval(() => {
        var discovered = MapDetector.findMapInstance();
        if (!discovered) return;
        if (discovered !== lastObservedMap) {
          lastObservedMap = discovered;
          this.currentAdapter = new MapOverlayAdapter(discovered, this.activeOverlayDefinitions);
          this.reapplyActiveOverlays();
        }
      }, 1000);

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
          setTimeout(() => this.startDiscovery(), 1000);
        });
      } else {
        setTimeout(() => this.startDiscovery(), 1000); // Delay to let Komoot initialize.
      }
    }
  }

  new PageWorldBridge().start();
})();
