/**
 * service-worker.js — Background service worker for the Komoot GeoJSON Overlay.
 *
 * Handles Paris roadworks data fetching, caching (localStorage via storage API),
 * once-per-day refresh scheduling, and message routing between popup and tabs.
 */

(function () {
  'use strict';

  // ---------- Constants ---------------------------------------------------

  var PARIS_DATA_URL = 'https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/chantiers-perturbants/exports/geojson?limit=-1';
  var CACHE_KEY = 'paris_data_cache';
  var METADATA_KEY = 'paris_data_metadata';
  var CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours.
  var MAX_RESPONSE_SIZE = 50 * 1024 * 1024; // 50 MB response size limit.

  // Maximum features to accept from the Paris dataset (performance safeguard).
  var MAX_FEATURES = 50000;

  // ---------- Paris data fetching -----------------------------------------

  /**
   * Fetch the latest Paris roadworks data from the Opendatasoft export.
   *
   * @returns {Promise<{geojson: object, skippedFeatureCount: number}>}
   */
  function fetchParisData(options) {
    options = options || {};
    return fetch(PARIS_DATA_URL, { signal: AbortSignal.timeout(30000) })
      .then(function (response) {
        if (!response.ok) throw new Error('Network response was not ok: ' + response.status);
        if (!response.url || new URL(response.url).protocol !== 'https:') {
          throw new Error('Paris data redirect resolved to a non-HTTPS URL');
        }

        // Check content length before reading body.
        var contentLength = parseInt(response.headers.get('content-length'), 10);
        if (contentLength > MAX_RESPONSE_SIZE) {
          throw new Error('Response exceeds size limit of ' + (MAX_RESPONSE_SIZE / 1024 / 1024) + ' MB');
        }

        return response.text().then(function (text) {
          // Check actual size.
          if (text.length > MAX_RESPONSE_SIZE) {
            throw new Error('Response exceeds size limit of ' + (MAX_RESPONSE_SIZE / 1024 / 1024) + ' MB');
          }

          return parseAndValidateParisData(text, options);
        });
      })
      .catch(function (err) {
        console.warn('[komoot-overlay] Paris data fetch failed:', err.message);
        throw err;
      });
  }

  /** Parse Paris GeoJSON, skip unrenderable records, and apply the active filters. */
  function parseAndValidateParisData(text, options) {
    options = options || {};
    var geojson;

    try {
      geojson = JSON.parse(text);
    } catch (err) {
      throw new Error('Failed to parse GeoJSON: ' + err.message);
    }

    if (!geojson || !Array.isArray(geojson.features)) {
      throw new Error('Invalid GeoJSON: expected a FeatureCollection with features array');
    }

    var skippedFeatureCount = filterParisFeaturesWithoutGeometry(geojson);

    // Keep active records after excluding features that cannot be mapped.
    var filteredFeatures = geojson.features.filter(function (feature) {
      if (!feature.properties) return false;

      var statut = feature.properties.statut || '';
      // Accept "En cours" (active) status by default.
      return statut === 'En cours';
    });

    if (options.dateFilter === true) {
      var today = new Date();
      today.setHours(0, 0, 0, 0);

      filteredFeatures = filteredFeatures.filter(function (feature) {
        if (!feature.properties) return true;

        var dateDebut = parseDateProperty(feature.properties.date_debut);
        var dateFin = parseDateProperty(feature.properties.date_fin);

        if (dateDebut && dateFin) {
          return !((today < dateDebut) || (today > dateFin));
        }
        return true;
      });
    }

    // Enforce feature limit for performance.
    if (filteredFeatures.length > MAX_FEATURES) {
      console.warn('[komoot-overlay] Paris data exceeds feature limit: ' + filteredFeatures.length + ', capping at ' + MAX_FEATURES);
      filteredFeatures = filteredFeatures.slice(0, MAX_FEATURES);
    }

    return {
      geojson: { type: 'FeatureCollection', features: filteredFeatures },
      skippedFeatureCount: skippedFeatureCount
    };
  }

  /** Remove Paris records without geometry, which cannot be rendered as map features. */
  function filterParisFeaturesWithoutGeometry(geojson) {
    var skippedFeatureCount = 0;
    geojson.features = geojson.features.filter(function (feature) {
      if (!feature || !feature.geometry) {
        skippedFeatureCount++;
        return false;
      }
      return true;
    });
    return skippedFeatureCount;
  }

  /** Parse a date property string to a Date object, handling null/invalid values. */
  function parseDateProperty(value) {
    if (!value || typeof value !== 'string') return null;

    try {
      var parsed = new Date(value);
      return isNaN(parsed.getTime()) ? null : parsed;
    } catch (_) {
      return null;
    }
  }

  // ---------- Caching -----------------------------------------------------

  /** Save Paris data to local storage with metadata. */
  function cacheParisData(geojson, options, skippedFeatureCount) {
    options = options || {};
    var metadata = {
      fetchedAt: Date.now(),
      featureCount: geojson.features ? geojson.features.length : 0,
      skippedFeatureCount: skippedFeatureCount || 0,
      stale: false,
      error: null,
      dateFilter: options.dateFilter === true
    };

    try {
      chrome.storage.local.set({
        [CACHE_KEY]: JSON.stringify(geojson),
        [METADATA_KEY]: JSON.stringify(metadata)
      });
    } catch (err) {
      console.warn('[komoot-overlay] Failed to cache Paris data:', err.message);
    }
  }

  /** Retrieve cached Paris data, or null if not available. */
  function getCachedParisData() {
    return new Promise(function (resolve) {
      chrome.storage.local.get([CACHE_KEY, METADATA_KEY], function (result) {
        var cacheStr = result[CACHE_KEY];
        var metadataStr = result[METADATA_KEY];

        if (!cacheStr || !metadataStr) {
          resolve({ data: null, metadata: null });
          return;
        }

        try {
          var geojson = JSON.parse(cacheStr);
          var metadata = JSON.parse(metadataStr);
          var skippedFeatureCount = filterParisFeaturesWithoutGeometry(geojson);
          metadata.featureCount = geojson.features.length;
          metadata.skippedFeatureCount =
            (typeof metadata.skippedFeatureCount === 'number' ? metadata.skippedFeatureCount : 0) +
            skippedFeatureCount;

          // Check if cache is stale.
          var now = Date.now();
          metadata.stale = (now - metadata.fetchedAt) > CACHE_MAX_AGE_MS;

          resolve({ data: geojson, metadata: metadata });
        } catch (err) {
          console.warn('[komoot-overlay] Failed to parse cached data:', err.message);
          resolve({ data: null, metadata: null });
        }
      });
    });
  }

  /** Clear the Paris data cache. */
  function clearParisCache() {
    chrome.storage.local.remove([CACHE_KEY, METADATA_KEY]);
  }

  // ---------- Service worker lifecycle ------------------------------------

  /** Handle extension installation: schedule the first Paris data refresh. */
  chrome.runtime.onInstalled.addListener(function (details) {
    if (details.reason === 'install' || details.reason === 'update') {
      scheduleParisRefresh();
    }

    // Wake up on extension install/update: refresh Paris data.
    refreshParisData();
  });

  /** Handle alarms for scheduled Paris data refreshes. */
  chrome.alarms.onAlarm.addListener(function (alarm) {
    if (alarm.name === 'paris_refresh') {
      refreshParisData();
    }
  });

  /** Schedule a once-per-day Paris data refresh alarm. */
  function scheduleParisRefresh() {
    chrome.alarms.create('paris_refresh', { periodInMinutes: 1440 }); // Once per day.
  }

  /** Refresh Paris data: fetch, cache, and notify all popup listeners. */
  function refreshParisData(options) {
    options = options || { dateFilter: false };
    fetchParisData(options)
      .then(function (result) {
        cacheParisData(result.geojson, options, result.skippedFeatureCount);

        // Notify all popup listeners about the successful refresh.
        notifyPopupListeners({ type: 'PARIS_DATA_STATUS', payload: { status: 'refreshed', featureCount: result.geojson.features.length, skippedFeatureCount: result.skippedFeatureCount, fetchedAt: Date.now(), stale: false } });

        console.log('[komoot-overlay] Paris data refreshed: ' + result.geojson.features.length + ' features; skipped ' + result.skippedFeatureCount + ' without geometry');
      })
      .catch(function (err) {
        // Network failure: use cached data if available, mark it stale.
        getCachedParisData().then(function (cached) {
          var status = 'error';
          var errorMessage = err.message;
          var featureCount = 0;
          var skippedFeatureCount = 0;
          var fetchedAt = null;

          if (cached.data && cached.metadata) {
            status = 'stale';
            featureCount = cached.metadata.featureCount;
            skippedFeatureCount = cached.metadata.skippedFeatureCount || 0;
            fetchedAt = cached.metadata.fetchedAt;
            errorMessage = null; // Use cached data, don't report error.

            notifyPopupListeners({ type: 'PARIS_DATA_STATUS', payload: { status: 'stale', featureCount: featureCount, skippedFeatureCount: skippedFeatureCount, fetchedAt: fetchedAt, stale: true } });
          } else {
            notifyPopupListeners({ type: 'PARIS_DATA_STATUS', payload: { status: 'error', error: errorMessage } });
          }

          console.warn('[komoot-overlay] Paris data refresh failed, status:', status, errorMessage || '(using cached)');
        });
      });
  }

  /** Notify all popup listeners about Paris data status. */
  function notifyPopupListeners(message) {
    // Notify all open popup windows via their runtime connections.
    try {
      chrome.storage.local.get([CACHE_KEY, METADATA_KEY], function (result) {
        // Also broadcast to any tabs that have content scripts.
        chrome.tabs.query({}, function (tabs) {
          for (var i = 0; i < tabs.length; i++) {
            var tab = tabs[i];
            if (tab.url && /^https:\/\/www\.komoot\.com/.test(tab.url)) {
              try {
                chrome.tabs.sendMessage(tab.id, message, function () {
                  // Some Komoot URLs do not have the content script.
                  if (chrome.runtime.lastError) return;
                });
              } catch (_) {}
            }
          }
        });
      });
    } catch (err) {
      // Silently ignore errors during notification.
    }
  }

  // ---------- Popup message routing ---------------------------------------

  /** Handle messages from the popup UI. */
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    // Only accept messages from our popup.
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ success: false, error: 'Unauthorized sender' });
      return false;
    }

    switch (message.type) {
      case 'GET_PARIS_DATA':
        handleGetParisData(message.payload, sendResponse);
        return true; // Async response.

      case 'REFRESH_PARIS_DATA':
        refreshParisData();
        sendResponse({ success: true });
        return false;

      case 'CLEAR_PARIS_CACHE':
        clearParisCache();
        sendResponse({ success: true });
        return false;

      case 'GET_PARIS_STATUS':
        handleGetParisStatus(sendResponse);
        return true;

      case 'GET_TAB_ID':
        sendResponse({ success: true, tabId: sender.tab ? sender.tab.id : null });
        return false;

      case 'FETCH_URL_GEOJSON':
        handleFetchUrlGeoJSON(message.payload, sendResponse);
        return true; // Async response.

      default:
        sendResponse({ success: false, error: 'Unknown message type' });
        return false;
    }
  });

  /** Handle a GET_PARIS_DATA request from the popup. */
  function handleGetParisData(payload, sendResponse) {
    var forceRefresh = payload && payload.forceRefresh === true;
    var dateFilter = payload && payload.dateFilter === true;
    var options = { dateFilter: dateFilter };

    if (forceRefresh) {
      // Force a network refresh.
      fetchParisData(options)
        .then(function (result) {
          cacheParisData(result.geojson, options, result.skippedFeatureCount);

          // Notify popup of success.
          chrome.runtime.sendMessage({ type: 'PARIS_DATA_STATUS', payload: { status: 'refreshed', featureCount: result.geojson.features.length, skippedFeatureCount: result.skippedFeatureCount, fetchedAt: Date.now(), stale: false } }, function () {
            // The popup may close before the refresh finishes.
            if (chrome.runtime.lastError) return;
          });
          sendResponse({ success: true, geojson: result.geojson, featureCount: result.geojson.features.length, skippedFeatureCount: result.skippedFeatureCount, fetchedAt: Date.now() });
        })
        .catch(function (err) {
          // Fall back to cached data.
          getCachedParisData().then(function (cached) {
            if (cached.data && cached.metadata) {
              sendResponse({ success: true, geojson: cached.data, featureCount: cached.metadata.featureCount, skippedFeatureCount: cached.metadata.skippedFeatureCount || 0, fetchedAt: cached.metadata.fetchedAt, stale: true });
            } else {
              sendResponse({ success: false, error: err.message });
            }
          });
        });

      return true; // Async response.

    } else {
      getCachedParisData().then(function (cached) {
        var cachedMatchesFilter = cached.metadata &&
          (cached.metadata.dateFilter === true) === dateFilter;
        if (cached.data && cachedMatchesFilter) {
          sendResponse({ success: true, geojson: cached.data, metadata: cached.metadata, skippedFeatureCount: cached.metadata.skippedFeatureCount || 0 });
        } else {
          fetchParisData(options).then(function (result) {
            cacheParisData(result.geojson, options, result.skippedFeatureCount);
            sendResponse({ success: true, geojson: result.geojson, skippedFeatureCount: result.skippedFeatureCount, metadata: {
              fetchedAt: Date.now(),
              featureCount: result.geojson.features.length,
              skippedFeatureCount: result.skippedFeatureCount,
              stale: false,
              dateFilter: dateFilter
            }});
          }).catch(function (err) {
            if (cached.data && cached.metadata) {
              sendResponse({ success: true, geojson: cached.data, featureCount: cached.metadata.featureCount, skippedFeatureCount: cached.metadata.skippedFeatureCount || 0, fetchedAt: cached.metadata.fetchedAt, stale: true });
            } else {
              sendResponse({ success: false, error: err.message });
            }
          });
        }
      });

      return true; // Async response.
    }
  }

  /** Handle a URL fetch request from the popup (user-provided GeoJSON URLs). */
  function handleFetchUrlGeoJSON(payload, sendResponse) {
    var url = payload && payload.url;

    if (!url) {
      sendResponse({ success: false, error: 'No URL provided' });
      return true;
    }

    // Validate: HTTPS only.
    try {
      var parsed = new URL(url);
      if (parsed.protocol !== 'https:') {
        sendResponse({ success: false, error: 'Only HTTPS URLs are accepted' });
        return true;
      }
    } catch (err) {
      sendResponse({ success: false, error: 'Invalid URL' });
      return true;
    }

    // Fetch the GeoJSON from the URL.
    fetch(url, { signal: AbortSignal.timeout(30000) })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        if (!response.url || new URL(response.url).protocol !== 'https:') {
          throw new Error('GeoJSON URL redirect resolved to a non-HTTPS URL');
        }

        return response.text().then(function (text) {
          if (text.length > MAX_RESPONSE_SIZE) {
            throw new Error('Response exceeds size limit');
          }

          var geojson = JSON.parse(text);

          // Validate basic GeoJSON structure.
          if (!geojson || !Array.isArray(geojson.features)) {
            throw new Error('Not a valid FeatureCollection');
          }

          if (geojson.features.length > MAX_FEATURES) {
            throw new Error('Too many features (' + geojson.features.length + '). Maximum is ' + MAX_FEATURES);
          }

          sendResponse({ success: true, geojson: geojson });
        });
      })
      .catch(function (err) {
        sendResponse({ success: false, error: err.message });
      });

    return true; // Async response.
  }

  /** Handle a GET_PARIS_STATUS request from the popup. */
  function handleGetParisStatus(sendResponse) {
    getCachedParisData().then(function (cached) {
      sendResponse({ success: true, metadata: cached.metadata });
    });

    return true; // Async response.
  }

  // ---------- Cleanup on extension uninstall/reload -----------------------

  chrome.tabs.onRemoved.addListener(function (tabId) {
    chrome.storage.local.remove('komootOverlay_tab_' + tabId);
  });

  // ---------- Initialize --------------------------------------------------

  // Schedule the initial Paris data refresh on install.
  scheduleParisRefresh();

})();
