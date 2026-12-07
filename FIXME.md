# Komoot GeoJSON Overlay — Code Review Findings

**Date:** 2025-01-XX
**Scope:** Full codebase review (source files only, excluding `node_modules/` and `dist/`)
**Last commit:** `3cb86fb Add Chrome Web Store release build`

This is the audit report for the Komoot GeoJSON Overlay, a Manifest V3 Chrome extension that overlays user-loaded or Paris open-data GeoJSON onto Komoot's Mapbox/MapLibre maps. The extension has four JavaScript modules (content script, main-world bridge page script, diagnostics module, service worker) plus a popup UI.

**Assumed load:** One user running the extension on a single desktop Chrome browser, occasionally loading GeoJSON files or toggling the Paris roadworks overlay.

---

## What this change does:

The extension detects the current Komoot map, adds GeoJSON sources and layers above the base map, and keeps those layers after Komoot SPA navigation and style changes. It supports loading a local GeoJSON file, fetching a GeoJSON URL, or showing Paris roadworks data.

---

## 1. Missing feature count validation in `content.js` (`content.js:L403-425`)

**What this is:** The content script's `validateGeoJSON` validates structure and coordinates but does not check the number of features. Popup.js and service-worker.js both enforce a 50,000-feature cap.

**Problem:** If content.js receives a massive GeoJSON through any code path that bypasses popup validation (e.g., direct `chrome.tabs.sendMessage` calls, or if the content script is called from another extension), there is no cap. This could freeze the browser tab rendering 50,000+ map layers.

**Fix:** Add `if (geojson.features.length > 50000) return 'Too many features (' + geojson.features.length + '). Maximum is 50,000.';` to `validateGeoJSON` in content.js at line 412. One line.

**If we skip it:** A user (or another extension) could inject a massive GeoJSON directly, freezing the Komoot tab.

---

## 2. Memory leak: 1-second map instance polling never stops (`page-world.js:L774-783`)

**What this is:** A `setInterval` calls `findMapInstance()` every second to detect when Komoot swaps its map instance, and reapplies overlays if needed.

**Problem:** There is no `clearInterval` anywhere. This timer runs for the entire lifetime of every Komoot tab, even when no overlays are active and the popup is closed.

**Fix:** Store the interval ID in a variable and clear it when `currentAdapter` is reset (for example, after the 60-poll timeout in `content.js:poll` gives up). Or limit it to fire only for the first 2 minutes after page load, when Komoot is most likely to swap its map instance.

**If we skip it:** Each open Komoot tab burns a timer for its entire lifetime. On a power user with 20+ tabs, this adds up to 20 idle timers firing forever. Negligible CPU impact but unnecessary resource use.

---

## 3. MutationObserver in page-world.js is never disconnected (`page-width.js:L544-573`) — **FIXED**

**What this is:** `observeNavigation` creates a MutationObserver watching the document body for SPA navigation. It returns a cleanup function that calls `observer.disconnect()`.

**Problem:** The content script (content.js) called `observeNavigation` but never stored or called the returned cleanup function. The observer ran for every tab's entire lifetime, checking every DOM mutation.

**Fix:** Store the cleanup function in content.js and call it when all overlays are removed (line 679–681, 275–277). The observer now disconnects when the last overlay is removed.

**If we skip it:** Ran for every tab lifetime, triggering on every DOM mutation. Small CPU cost but adds to the leak from finding 2 above.

---

## 4. Partial failure in `setVisibility` bridge action (`page-world.js:L719-728`)

**What this is:** The `setVisibility` handler iterates over all layers in an overlay and calls `setLayerVisibility` for each one individually. If any layer fails (throws), the error propagates up and the whole operation rejects, but earlier layers were already modified.

**Problem:** The overlay ends up with mixed visibility states — some layers hidden, others still visible. The user sees an inconsistent state and must toggle again to recover.

**Fix:** Collect all layer IDs first, then apply visibility in a single batch `map.setLayoutProperty` call if the map supports it, or wrap each iteration in a try/catch and report which layers succeeded vs failed. The simplest fix: use the adapter-level `setVisibility` (content.js sends one message with all layer IDs) instead of per-layer calls in the bridge.

**If we skip it:** Rare visual glitch — one layer shows while another is hidden. User fixes by toggling again.

---

## 5. 30-second polling timeout blocks all overlay operations (`content.js:L342-356`)

**What this is:** `getAdapterOrCreate` polls the map bridge every 500ms for up to 60 attempts (30 seconds) before giving up.

**Problem:** While polling, no overlay can be applied — every `LOAD_GEOJSON`, visibility toggle, and layer removal is blocked. The user sees no progress indicator during this wait.

**Fix:** Reduce from 60 attempts (30 seconds) to 20 attempts (10 seconds), and dispatch a `MAP_NOT_FOUND` status after the timeout so the popup can show "Map not ready" instead of a frozen UI.

**If we skip it:** User loads GeoJSON on a page where Komoot's map is slow to initialize (or broken). They wait 30 seconds with no feedback.

---

## Verdict: Ship after fixing 1, 3 (or remove the MutationObserver), and optionally 5.

## Lean: -100 lines possible.
- The MutationObserver in `page-world.js` (lines 543–573) is redundant with the existing 1-second polling and SPA navigation handler. Removing it eliminates both findings 2 and 3 simultaneously, since the polling interval (finding 2) is already tracked and can be bounded.
- `content.js` duplicates `validateGeoJSON` logic from popup.js (line 403 vs popup.js line 614). Extract to a shared utility.
- `splitGeometryTypes` in content.js builds paint objects inline with hardcoded pink defaults — the spec calls for this but hardcoding `#ff1493` across 5 layer definitions is fragile; one variable.

## Not checked: Firefox compatibility. The `docs/firefox-support.md` file outlines required changes (background script declaration, `browser_specific_settings`, main-world bridge testing) but was not tested against an actual Firefox build.
