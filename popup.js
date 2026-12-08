/**
 * popup.js — Popup UI logic for the Komoot GeoJSON Overlay extension.
 *
 * Handles file picker interaction, URL loading, Paris data fetching and display,
 * layer setting controls, overlay toggle, and opt-in diagnostics.
 */

(function () {
  'use strict';

  // ---------- DOM references ----------------------------------------------

  var filePickerBtn = document.getElementById('file-picker-btn');
  var geojsonFileInput = document.getElementById('geojson-file-input');
  var geojsonUrlInput = document.getElementById('geojson-url');
  var loadUrlBtn = document.getElementById('load-url-btn');

  var parisToggle = document.getElementById('paris-toggle');
  var parisInfo = document.getElementById('paris-info');
  var parisRefreshBtn = document.getElementById('paris-refresh-btn');
  var parisDateFilter = document.getElementById('paris-date-filter');

  var lineColorPick = document.getElementById('line-color-pick');
  var lineWidthRange = document.getElementById('line-width-range');
  var lineWithValue = document.getElementById('line-width-value');
  var fillColorPick = document.getElementById('fill-color-pick');
  var fillOpacityRange = document.getElementById('fill-opacity-range');
  var fillWithValue = document.getElementById('fill-opacity-value');

  var overlayOnBtn = document.getElementById('overlay-on-btn');
  var overlayOffBtn = document.getElementById('overlay-off-btn');

  var featureCountEl = document.getElementById('feature-count');
  var diagnosticsBtn = document.getElementById('diagnostics-btn');
  var diagnosticsProbeCheckbox = document.getElementById('diagnostics-probe-checkbox');
  var diagnosticsResultEl = document.getElementById('diagnostics-result');

  // ---------- State -------------------------------------------------------

  var currentLayerId = null;
  var parisStatus = { status: 'idle', featureCount: 0, fetchedAt: null };
  var userPreferences = {
    lineColor: '#ff1493',
    lineWidth: 2.5,
    fillColor: '#ff1493',
    fillOpacity: 30,
    parisEnabled: false,
    parisDateFilter: false
  };

  // ---------- Initialization ----------------------------------------------

  function init() {
    loadUserPreferences();
    applyLayerSettingsToUI();

    // Wire up event listeners.
    wireEventListeners();

    // Load Paris data status from service worker.
    loadParisStatus();
    loadCurrentOverlay();
  }

  /** Wire up all event listeners on DOM elements. */
  function wireEventListeners() {
    // File picker.
    filePickerBtn.addEventListener('click', function () {
      updateStatus('Choose a GeoJSON file...');
      geojsonFileInput.click();
    });
    geojsonFileInput.addEventListener('change', handleFilePick);

    // URL input.
    loadUrlBtn.addEventListener('click', handleUrlLoad);

    // Paris toggle.
    parisToggle.addEventListener('change', function () {
      userPreferences.parisEnabled = parisToggle.checked;
      saveUserPreferences();

      if (parisToggle.checked) {
        activateParisOverlay();
      } else {
        deactivateParisOverlay();
      }
    });

    // Paris actions.
    parisRefreshBtn.addEventListener('click', refreshParisData);
    parisDateFilter.addEventListener('change', function () {
      userPreferences.parisDateFilter = parisDateFilter.checked;
      saveUserPreferences();
      if (parisToggle.checked) {
        activateParisOverlay();
      } else {
        refreshParisData();
      }
    });

    // Layer settings.
    lineColorPick.addEventListener('input', function () { userPreferences.lineColor = lineColorPick.value; saveUserPreferences(); });
    lineWidthRange.addEventListener('input', function () { updateSettingDisplay(lineWidthRange, lineWithValue, 'px'); userPreferences.lineWidth = parseFloat(lineWidthRange.value); saveUserPreferences(); });
    fillColorPick.addEventListener('input', function () { userPreferences.fillColor = fillColorPick.value; saveUserPreferences(); });
    fillOpacityRange.addEventListener('input', function () { updateSettingDisplay(fillOpacityRange, fillWithValue, '%'); userPreferences.fillOpacity = parseInt(fillOpacityRange.value); saveUserPreferences(); });

    // Overlay toggle.
    overlayOnBtn.addEventListener('click', function () { setOverlayVisible(true); });
    overlayOffBtn.addEventListener('click', function () { setOverlayVisible(false); });

    // Diagnostics.
    diagnosticsBtn.addEventListener('click', runDiagnostics);

  }

  // ---------- File handling -----------------------------------------------

  /** Handle a file picked via the file picker dialog. */
  function handleFilePick() {
    var file = geojsonFileInput.files[0];

    if (!file) {
      updateStatus('No file selected.');
      return;
    }

    var reader = new FileReader();

    reader.onload = function (event) {
      try {
        var geojson = JSON.parse(event.target.result);

        // Validate GeoJSON.
        var validationError = validateGeoJSON(geojson);
        if (validationError) {
          updateStatus('Validation error: ' + validationError);
          return;
        }

        updateStatus('Sending ' + file.name + ' to Komoot...');
        loadGeoJSONIntoTab(geojson, { name: file.name });

      } catch (err) {
        updateStatus('Could not process file: ' + err.message);
      } finally {
        geojsonFileInput.value = '';
      }
    };

    reader.onerror = function () {
      updateStatus('Failed to read file: ' + (reader.error ? reader.error.message : 'Unknown file read error'));
      geojsonFileInput.value = '';
    };
    reader.onabort = function () {
      updateStatus('File reading was cancelled.');
      geojsonFileInput.value = '';
    };

    // Enforce a size limit (5 MB for local files).
    if (file.size > 5 * 1024 * 1024) {
      updateStatus('File too large (max 5 MB). ' + file.name + ' is ' + formatFileSize(file.size));
      geojsonFileInput.value = '';
      return;
    }

    updateStatus('Reading ' + file.name + '...');
    try {
      reader.readAsText(file);
    } catch (err) {
      updateStatus('Failed to read file: ' + err.message);
      geojsonFileInput.value = '';
    }
  }

  /** Handle a URL entered in the text input. */
  function handleUrlLoad() {
    var url = geojsonUrlInput.value.trim();

    if (!url) return;

    // Validate URL format.
    try { new URL(url); } catch (_) { updateStatus('Invalid URL: ' + url); return; }

    // Enforce HTTPS.
    if (!url.startsWith('https://')) { updateStatus('Only HTTPS URLs are accepted: ' + url); return; }

    // Send to service worker for fetching.
    fetchUrlAndLoad(url);

    geojsonUrlInput.value = '';
  }

  /** Fetch a URL via the service worker and load the result as GeoJSON. */
  function fetchUrlAndLoad(url) {
    chrome.runtime.sendMessage({ type: 'FETCH_URL_GEOJSON', payload: { url: url } }, function (response) {
      if (!chrome.runtime.lastError) {
        if (response && response.success && response.geojson) {
          loadGeoJSONIntoTab(response.geojson, { url: url });
        } else if (response) {
          updateStatus('Failed to load URL: ' + (response.error || 'Unknown error'));
        } else {
          updateStatus('No response from extension');
        }
      } else {
        updateStatus('Could not reach the extension: ' + chrome.runtime.lastError.message);
      }
    });
  }

  // ---------- GeoJSON loading ---------------------------------------------

  /** Send a GeoJSON FeatureCollection to the active tab's content script. */
  function loadGeoJSONIntoTab(geojson, sourceInfo) {
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      if (chrome.runtime.lastError) {
        updateStatus('Could not find the active tab: ' + chrome.runtime.lastError.message);
        return;
      }
      if (!tabs || tabs.length === 0) {
        updateStatus('No active tab found.');
        return;
      }

      var layerId = 'user-' + Date.now().toString(36);

      var config = buildConfigFromSettings();
      config.visible = true;

      chrome.tabs.sendMessage(tabs[0].id, { type: 'LOAD_GEOJSON', payload: { layerId: layerId, geojson: geojson, config: config } }, function (response) {
        if (chrome.runtime.lastError) {
          updateStatus('Could not reach the tab: ' + chrome.runtime.lastError.message);
        } else if (response && response.success) {
          currentLayerId = layerId;
          setOverlayToggleState(true);
          updateStatus(response.featureCount + ' features loaded from ' + (sourceInfo.name || sourceInfo.url || 'data'));
        } else {
          updateStatus('Failed to load: ' + (response && response.error ? response.error : 'No response from the page script'));
        }
      });
    });
  }

  /** Build a layer config object from current UI settings. */
  function buildConfigFromSettings() {
    return {
      paint: {
        lineColor: userPreferences.lineColor,
        lineWidth: parseFloat(userPreferences.lineWidth),
        fillColor: userPreferences.fillColor,
        fillOpacity: parseInt(userPreferences.fillOpacity) / 100.0
      }
    };
  }

  // ---------- Paris data --------------------------------------------------

  /** Load the current Paris data status from the service worker. */
  function loadParisStatus() {
    chrome.runtime.sendMessage({ type: 'GET_PARIS_STATUS' }, function (response) {
      if (!chrome.runtime.lastError && response && response.success && response.metadata) {
        parisStatus = { status: response.metadata.stale ? 'stale' : (response.metadata.featureCount > 0 ? 'loaded' : 'empty'), featureCount: response.metadata.featureCount, fetchedAt: response.metadata.fetchedAt };
        updateParisUI();
      } else if (response && response.success) {
        // No cached data yet.
        parisStatus = { status: 'idle' };
        updateParisUI();

        // Try to load cached data.
        refreshParisData();
      } else {
        updateStatus('Could not reach the service worker: ' + (chrome.runtime.lastError ? chrome.runtime.lastError.message : ''));
      }
    });
  }

  /** Refresh Paris data from the service worker. */
  function refreshParisData() {
    updateStatus('Refreshing Paris data...');

    chrome.runtime.sendMessage({ type: 'GET_PARIS_DATA', payload: { forceRefresh: true, dateFilter: userPreferences.parisDateFilter } }, function (response) {
      if (!chrome.runtime.lastError) {
        if (response && response.success) {
          parisStatus = { status: 'loaded', featureCount: response.featureCount, fetchedAt: response.fetchedAt };

          if (response.stale) {
            updateStatus('Using cached data (' + response.featureCount + ' features, last refreshed: ' + formatTimestamp(response.fetchedAt) + ')' +
              (response.skippedFeatureCount ? '; skipped ' + response.skippedFeatureCount + ' records without geometry' : ''));
          } else {
            updateStatus('Paris data refreshed: ' + response.featureCount + ' features' +
              (response.skippedFeatureCount ? '; skipped ' + response.skippedFeatureCount + ' records without geometry' : ''));
          }

          updateParisUI();
        } else {
          parisStatus = { status: 'error', error: response.error };
          updateStatus('Refresh failed: ' + (response.error || 'Unknown error'));
        }
      } else {
        updateStatus('Could not reach the service worker: ' + chrome.runtime.lastError.message);
      }
    });

    // Listen for async Paris status updates from the service worker.
    var statusHandler = function (message) {
      if (message && message.type === 'PARIS_DATA_STATUS') {
        parisStatus = { status: message.payload.status, featureCount: message.payload.featureCount || 0, fetchedAt: message.payload.fetchedAt };
        updateParisUI();

        chrome.runtime.onMessage.removeListener(statusHandler);
      }
    };

    chrome.runtime.onMessage.addListener(statusHandler);
  }

  /** Activate or deactivate the Paris roadworks overlay on the map. */
  function activateParisOverlay() {
    updateStatus('Loading Paris roadworks...');
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      if (chrome.runtime.lastError) {
        updateStatus('Could not find the active tab: ' + chrome.runtime.lastError.message);
        return;
      }
      if (!tabs || tabs.length === 0) {
        updateStatus('No active tab found.');
        return;
      }

      // Load cached Paris data and send to the tab.
      chrome.runtime.sendMessage({ type: 'GET_PARIS_DATA', payload: { dateFilter: userPreferences.parisDateFilter } }, function (response) {
        if (chrome.runtime.lastError) {
          updateStatus('Could not retrieve Paris data: ' + chrome.runtime.lastError.message);
          return;
        }
        if (response && response.success && response.geojson) {
          var layerId = 'paris-roadworks';
          var config = buildConfigFromSettings();

          // Apply Paris-specific color coding based on impact_circulation.
          config.paint = {
            lineColor: userPreferences.lineColor,
            lineWidth: parseFloat(userPreferences.lineWidth),
            fillColor: '#ef4444', // Red tint for roadworks.
            fillOpacity: parseInt(userPreferences.fillOpacity) / 100.0,
            pointColor: '#f59e0b',
            circleRadius: 4
          };

          config.visible = true;

          chrome.tabs.sendMessage(tabs[0].id, { type: 'LOAD_GEOJSON', payload: { layerId: layerId, geojson: response.geojson, config: config } }, function (loadResponse) {
            if (chrome.runtime.lastError) {
              updateStatus('Could not reach the Komoot page script: ' + chrome.runtime.lastError.message);
            } else if (loadResponse && loadResponse.success) {
              currentLayerId = layerId;
              setOverlayToggleState(true);
              var featureCount = typeof response.featureCount === 'number'
                ? response.featureCount
                : response.geojson.features.length;
              updateStatus('Paris roadworks: ' + featureCount + ' features loaded' +
                (response.skippedFeatureCount ? '; skipped ' + response.skippedFeatureCount + ' records without geometry' : ''));
            } else {
              updateStatus('Failed to load Paris overlay: ' + (loadResponse && loadResponse.error ? loadResponse.error : 'No response from the page script'));
            }
          });

        } else {
          updateStatus('No Paris data available. ' + (response && response.error ? response.error : 'Try refreshing.'));
        }
      });
    });
  }

  /** Deactivate the Paris roadworks overlay on the map. */
  function deactivateParisOverlay() {
    updateStatus('Removing Paris roadworks...');
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      if (chrome.runtime.lastError) {
        updateStatus('Could not find the active tab: ' + chrome.runtime.lastError.message);
        return;
      }
      if (!tabs || tabs.length === 0) {
        updateStatus('No active tab found.');
        return;
      }

      chrome.tabs.sendMessage(tabs[0].id, { type: 'REMOVE_LAYER', payload: { layerId: 'paris-roadworks' } }, function (response) {
        if (chrome.runtime.lastError) {
          updateStatus('Could not reach the Komoot page script: ' + chrome.runtime.lastError.message);
        } else if (response && response.success) {
          if (currentLayerId === 'paris-roadworks') currentLayerId = null;
          updateStatus('Paris roadworks removed');
          loadCurrentOverlay();
        } else {
          updateStatus('Could not remove Paris roadworks: ' + (response && response.error ? response.error : 'No response from the page script'));
        }
      });
    });
  }

  // ---------- Layer settings ----------------------------------------------

  /** Apply user preferences to the UI controls. */
  function applyLayerSettingsToUI() {
    lineColorPick.value = userPreferences.lineColor;
    lineWidthRange.value = userPreferences.lineWidth;
    lineWithValue.textContent = userPreferences.lineWidth + ' px';
    fillColorPick.value = userPreferences.fillColor;
    fillOpacityRange.value = userPreferences.fillOpacity;
    fillWithValue.textContent = userPreferences.fillOpacity + '%';
    parisDateFilter.checked = userPreferences.parisDateFilter;
    parisToggle.checked = userPreferences.parisEnabled;
  }

  /** Update the display value for a range input. */
  function updateSettingDisplay(input, labelEl, suffix) {
    labelEl.textContent = input.value + (suffix ? ' ' + suffix : '');
  }

  // ---------- Overlay toggle ----------------------------------------------

  /** Set the overlay visibility (ON/OFF). */
  function setOverlayVisible(visible) {
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      if (chrome.runtime.lastError) {
        updateStatus('Could not find the active tab: ' + chrome.runtime.lastError.message);
        return;
      }
      if (!tabs || tabs.length === 0) {
        updateStatus('No active tab found.');
        return;
      }

      var tabId = tabs[0].id;
      function applyVisibility(layerId) {
        chrome.tabs.sendMessage(tabId, {
          type: 'SET_LAYER_VISIBILITY',
          payload: { layerId: layerId, visible: visible }
        }, function (response) {
          if (chrome.runtime.lastError) {
            updateStatus('Could not reach the Komoot page script: ' + chrome.runtime.lastError.message);
          } else if (response && response.success) {
            currentLayerId = layerId;
            setOverlayToggleState(visible);
            updateStatus(visible ? 'Overlay enabled' : 'Overlay disabled');
          } else {
            currentLayerId = null;
            updateStatus('Failed to toggle overlay: ' + (response && response.error ? response.error : 'No response from the page script'));
          }
        });
      }

      if (currentLayerId) {
        applyVisibility(currentLayerId);
        return;
      }

      chrome.tabs.sendMessage(tabId, { type: 'GET_OVERLAY_STATUS' }, function (response) {
        if (chrome.runtime.lastError) {
          updateStatus('Could not reach the Komoot page script: ' + chrome.runtime.lastError.message);
          return;
        }
        if (!response || !response.success || !response.overlays || response.overlays.length === 0) {
          updateStatus('No overlay loaded on this tab.');
          return;
        }

        applyVisibility(response.overlays[response.overlays.length - 1].layerId);
      });
    });
  }

  function loadCurrentOverlay() {
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      if (chrome.runtime.lastError || !tabs || tabs.length === 0) return;

      chrome.tabs.sendMessage(tabs[0].id, { type: 'GET_OVERLAY_STATUS' }, function (response) {
        if (chrome.runtime.lastError || !response || !response.success || !response.overlays) return;
        if (response.overlays.length === 0) {
          currentLayerId = null;
          overlayOnBtn.classList.remove('active');
          overlayOffBtn.classList.remove('active');
          return;
        }

        var overlay = response.overlays[response.overlays.length - 1];
        currentLayerId = overlay.layerId;
        if (typeof overlay.visible === 'boolean') setOverlayToggleState(overlay.visible);
      });
    });
  }

  function setOverlayToggleState(visible) {
    if (visible) {
      overlayOnBtn.classList.add('active');
      overlayOffBtn.classList.remove('active');
    } else {
      overlayOnBtn.classList.remove('active');
      overlayOffBtn.classList.add('active');
    }
  }

  // ---------- Diagnostics -----------------------------------------------

  /** Run the opt-in diagnostic compatibility check. */
  function runDiagnostics() {
    var runOverlayProbe = diagnosticsProbeCheckbox.checked;
    diagnosticsBtn.disabled = true;
    diagnosticsProbeCheckbox.disabled = true;
    diagnosticsResultEl.style.display = 'block';
    diagnosticsResultEl.textContent = 'Running compatibility check...';

    var requestId = 'diag-' + Date.now().toString(36);

    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      if (!tabs || tabs.length === 0) {
        diagnosticsResultEl.textContent = 'No active tab found.';
        diagnosticsBtn.disabled = false;
        diagnosticsProbeCheckbox.disabled = false;
        diagnosticsProbeCheckbox.checked = false;
        return;
      }

      chrome.tabs.sendMessage(tabs[0].id, { type: 'RUN_DIAGNOSTICS', payload: { requestId: requestId, runOverlayProbe: runOverlayProbe } }, function (response) {
        if (!chrome.runtime.lastError && response && response.success) {
          displayDiagnosticsReport(response);

        } else {
          diagnosticsResultEl.textContent = 'Could not reach the tab: ' + (chrome.runtime.lastError ? chrome.runtime.lastError.message : 'Unknown error');
        }

        diagnosticsBtn.disabled = false;
        diagnosticsProbeCheckbox.disabled = false;
        diagnosticsProbeCheckbox.checked = false;
      });
    });
  }

  /** Display a sanitized diagnostic report in the popup. */
  function displayDiagnosticsReport(report) {
    var parts = [];

    // Page match.
    parts.push('<strong>Page type:</strong> ' + escapeHtml(report.pageType));

    // Check summary.
    if (report.checks) {
      for (var checkName in report.checks) {
        if (report.checks.hasOwnProperty(checkName)) {
          var check = report.checks[checkName];
          parts.push('<strong>' + escapeHtml(checkName) + ':</strong> <span style="color:' + (check.result === 'pass' ? '#22c55e' : check.result === 'fail' ? '#ef4444' : '#f59e0b') + '">' + escapeHtml(check.result.toUpperCase()) + '</span> — ' + escapeHtml(check.detail));
        }
      }
    }

    diagnosticsResultEl.innerHTML = parts.join('<br>');
  }

  // ---------- Status display ----------------------------------------------

  /** Update the status text in the footer. */
  function updateStatus(message) {
    featureCountEl.textContent = message;
  }

  /** Update the Paris roadworks section UI based on current status. */
  function updateParisUI() {
    switch (parisStatus.status) {
      case 'idle':
        parisInfo.textContent = 'Click "Refresh" to load Paris roadworks data';
        break;
      case 'loaded':
        parisInfo.textContent = parisStatus.featureCount + ' active records — Updated ' + (parisStatus.fetchedAt ? formatTimestamp(parisStatus.fetchedAt) : '');
        break;
      case 'stale':
        parisInfo.textContent = 'Cached data: ' + parisStatus.featureCount + ' records (stale, last refresh: ' + (parisStatus.fetchedAt ? formatTimestamp(parisStatus.fetchedAt) : '') + ')';
        break;
      case 'error':
        parisInfo.textContent = 'Refresh failed: Paris data unavailable';
        break;
      case 'empty':
        parisInfo.textContent = 'No active records found';
        break;
    }
  }

  // ---------- User preferences ------------------------------------------

  /** Load user preferences from chrome.storage.local. */
  function loadUserPreferences() {
    chrome.storage.local.get(['komootOverlay_prefs'], function (result) {
      if (result.komootOverlay_prefs) {
        var prefs = result.komootOverlay_prefs;

        if (prefs.lineColor) userPreferences.lineColor = prefs.lineColor;
        if (prefs.lineWidth) userPreferences.lineWidth = parseFloat(prefs.lineWidth);
        if (prefs.fillColor) userPreferences.fillColor = prefs.fillColor;
        if (prefs.fillOpacity) userPreferences.fillOpacity = parseInt(prefs.fillOpacity);
        if (typeof prefs.parisEnabled === 'boolean') userPreferences.parisEnabled = prefs.parisEnabled;
        if (typeof prefs.parisDateFilter === 'boolean') userPreferences.parisDateFilter = prefs.parisDateFilter;
        applyLayerSettingsToUI();
      }
    });
  }

  /** Save user preferences to chrome.storage.local. */
  function saveUserPreferences() {
    chrome.storage.local.set({ komootOverlay_prefs: userPreferences });
  }

  // ---------- Utility helpers -------------------------------------------

  // ---------- GeoJSON validation (shared) -------------------------------

  /** Validate a GeoJSON FeatureCollection (full validation). */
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

  /** Escape HTML special characters for safe display. */
  function escapeHtml(text) {
    if (typeof text !== 'string') return '';

    var map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
    return text.replace(/[&<>"']/g, function (ch) { return map[ch]; });
  }

  /** Format a timestamp for human-readable display. */
  function formatTimestamp(timestamp) {
    if (!timestamp) return 'unknown';

    var date = new Date(timestamp);
    var day = date.getDate();
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    return day + ' ' + months[date.getMonth()] + ' ' + date.getFullYear();
  }

  /** Format a file size in human-readable form. */
  function formatFileSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  // ---------- Start on DOM ready ------------------------------------------

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
