/**
 * popup.js — Popup UI logic for the Komoot GeoJSON Overlay extension.
 *
 * Handles Paris data fetching and display, and the Paris toggle.
 */

(function () {
  'use strict';

  // ---------- DOM references ----------------------------------------------

  var parisToggle = document.getElementById('paris-toggle');
  var parisInfo = document.getElementById('paris-info');
  var parisRefreshBtn = document.getElementById('paris-refresh-btn');

  var featureCountEl = document.getElementById('feature-count');

  // ---------- State -------------------------------------------------------

  var parisStatus = { status: 'idle', featureCount: 0, fetchedAt: null };
  var userPreferences = { parisEnabled: false };

  // ---------- Initialization ----------------------------------------------

  function init() {
    loadUserPreferences();
    applyPreferencesToUI();

    // Wire up event listeners.
    wireEventListeners();

    // Load Paris data status from service worker.
    loadParisStatus();
  }

  /** Wire up all event listeners on DOM elements. */
  function wireEventListeners() {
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

    chrome.runtime.sendMessage({ type: 'GET_PARIS_DATA', payload: { forceRefresh: true } }, function (response) {
      if (!chrome.runtime.lastError) {
        if (response && response.success) {
          parisStatus = { status: response.stale ? 'stale' : 'loaded', featureCount: response.featureCount, fetchedAt: response.fetchedAt };

          if (response.stale) {
            updateStatus('Using cached data (' + response.featureCount + ' features, last refreshed: ' + formatTimestamp(response.fetchedAt) + ')' +
              (response.skippedFeatureCount ? '; skipped ' + response.skippedFeatureCount + ' records without geometry' : ''));
          } else {
            updateStatus('Paris data refreshed: ' + response.featureCount + ' features' +
              (response.skippedFeatureCount ? '; skipped ' + response.skippedFeatureCount + ' records without geometry' : ''));
          }

          updateParisUI();
        } else {
          var error = response && response.error ? response.error : 'Unknown error';
          parisStatus = { status: 'error', error: error };
          updateParisUI();
          updateStatus('Refresh failed: ' + error);
        }
      } else {
        updateStatus('Could not reach the service worker: ' + chrome.runtime.lastError.message);
      }
    });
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
      chrome.runtime.sendMessage({ type: 'GET_PARIS_DATA' }, function (response) {
        if (chrome.runtime.lastError) {
          updateStatus('Could not retrieve Paris data: ' + chrome.runtime.lastError.message);
          return;
        }
        if (response && response.success && response.geojson) {
          var layerId = 'paris-roadworks';

          chrome.tabs.sendMessage(tabs[0].id, { type: 'LOAD_GEOJSON', payload: { layerId: layerId, geojson: response.geojson } }, function (loadResponse) {
            if (chrome.runtime.lastError) {
              updateStatus('Could not reach the Komoot page script: ' + chrome.runtime.lastError.message);
            } else if (loadResponse && loadResponse.success) {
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
          updateStatus('Paris roadworks removed');
        } else {
          updateStatus('Could not remove Paris roadworks: ' + (response && response.error ? response.error : 'No response from the page script'));
        }
      });
    });
  }

  /** Apply user preferences to the UI controls. */
  function applyPreferencesToUI() {
    parisToggle.checked = userPreferences.parisEnabled;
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

        if (typeof prefs.parisEnabled === 'boolean') userPreferences.parisEnabled = prefs.parisEnabled;
        applyPreferencesToUI();
      }
    });
  }

  /** Save user preferences to chrome.storage.local. */
  function saveUserPreferences() {
    chrome.storage.local.set({ komootOverlay_prefs: userPreferences });
  }

  // ---------- Utility helpers -------------------------------------------

  /** Format a timestamp for human-readable display. */
  function formatTimestamp(timestamp) {
    if (!timestamp) return 'unknown';

    var date = new Date(timestamp);
    var day = date.getDate();
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    return day + ' ' + months[date.getMonth()] + ' ' + date.getFullYear();
  }

  // ---------- Start on DOM ready ------------------------------------------

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
