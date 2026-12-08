# Refactoring Opportunities

**Scope:** Komoot GeoJSON Overlay — all source files (~2,300 lines of JavaScript across 5 modules).
**Assumed load:** Single user running the extension in a Chrome browser tab.

---

## Must fix

### 1. GeoJSON validation is duplicated and inconsistent between content.js and popup.js

- **Where:** `content.js:L283-318`, `popup.js:L456-470`
- **What this is:** Both files implement a `validateGeoJSON` function. content.js's version fully validates each feature's geometry and coordinates. popup.js's version only checks `type` and `features.length` — it skips all geometry validation.
- **Problem:** If popup.js's version is used first (which happens when a user picks a file), invalid geometry passes through silently. content.js's validation will catch it later, but the popup shows no error until then — a confusing user experience. Worse, if content.js's validation changes, popup.js would silently accept different data shapes without notice.
- **Fix:** Extract one `validateGeoJSON` into a shared module (e.g., `lib/validation.js`) and import it from both content.js and popup.js. The popup can call the same full validator to show errors immediately.
- **If we skip it:** Users get confusing late-stage validation errors instead of immediate feedback.

### 2. Page type detection is duplicated between content.js and diagnostics.js

- **Where:** `content.js:L275-280`, `diagnostics.js:L138-149`
- **What this is:** Both files contain the identical regex-based path parsing: stripping locale prefix, matching `/plan` and `/tour/.../edit`.
- **Problem:** If Komoot changes their URL structure (e.g., a new locale format), one file gets fixed and the other silently detects pages wrong — diagnostics would report "unknown" for valid pages, or vice versa.
- **Fix:** Extract `detectPageType(pathname)` into a shared module, import in both files.
- **If we skip it:** URL changes break diagnostics independently from overlay functionality, creating false alarms.

### 3. Canvas detection and map library detection are duplicated between content.js (fallback diagnostics) and diagnostics.js

- **Where:** `content.js:L362-408`, `diagnostics.js:L157-229`
- **What this is:** content.js's `sendFallbackDiagnostics` re-implements canvas detection, script tag inspection, and mapboxgl/maplibregl global checks — the same things diagnostics.js does properly.
- **Problem:** The fallback lives in content.js (45 lines) but produces a less useful report because it runs before the bridge is ready. It should delegate to `__komootOverlayDiagnostics.run()` instead of re-implementing partial checks.
- **Fix:** Remove `sendFallbackDiagnostics` from content.js and have it call `window.__komootOverlayDiagnostics.run({})` as the fallback path, or simply return an "inconclusive" result without re-doing work diagnostics.js already does.
- **If we skip it:** 45 lines of dead-end code that duplicate diagnostics.js but produce worse results.

---

## Should fix

### 4. `content_scripts.matches` repeated 3 times in manifest.json

- **Where:** `manifest.json:L18-42`
- **What this is:** The exact same 4 URL patterns are copy-pasted into three separate content_script entries (content.js, page-world.js, diagnostics.js).
- **Problem:** Adding or removing a URL pattern requires editing 3 places. Any mismatch causes scripts to run on wrong pages or not at all.
- **Fix:** Use a single entry with `"js": ["content.js", "page-world.js", "diagnostics.js"]`. The `world: "MAIN"` key already distinguishes page-world and diagnostics. If file ordering matters for injection, use separate entries — but the patterns should at least be in a variable referenced by the build script.
- **Impact:** Reduces manifest.json from 42 lines to ~18 for this section.

### 5. Tab query + error handling pattern is repeated 6+ times across popup.js and service-worker.js

- **Where:** `popup.js:L234-251`, `L296-310`, `L382-396`, `L417-431`, `service-worker.js:L205-220`
- **What this is:** Every function that communicates with a tab follows the same 15-line pattern: `chrome.tabs.query(...)` → check lastError → check tabs.length → send message → handle response.
- **Problem:** This is copy-pasted boilerplate that buries the actual business logic. If Chrome changes error handling, all 6 instances need updating.
- **Fix:** Extract a helper: `function sendMessageToActiveTab(message, callback) { chrome.tabs.query(...), check, send, handle errors. }`. This one helper replaces all 6 instances (saving ~60 lines).
- **If we skip it:** 6 copies of the same error handling to maintain.

### 6. `options = options || {}` default parameter pattern is repeated across 20+ functions

- **Where:** `service-worker.js:L38,51,74,91,126,140`, `content.js:L382-383`, popup.js (multiple)
- **What this is:** Every function that accepts an optional object starts with `options = options || {}`. This is the pre-ES6 way to write default parameters.
- **Problem:** Modern JavaScript (the project targets Node 20+) supports `function foo(options = {})`. The old pattern also silently accepts `null` or `false` (truthy/falsy bugs).
- **Fix:** Replace all instances with ES6 default parameters: `function foo(options = {})`.
- **If we skip it:** No runtime bug, but 20+ instances of outdated syntax.

### 7. Polling mechanisms are duplicated between content.js and page-world.js

- **Where:** `content.js:L342-356`, `page-world.js:L278-290`
- **What this is:** Both files implement a polling loop to find the Mapbox/MapLibre map instance. content.js polls for 10 seconds (20 attempts × 500ms). page-world.js polls for 30 seconds (60 attempts × 500ms).
- **Problem:** Two independent polling loops run simultaneously. They race to find the map, each creating their own adapter. This wastes resources and creates two competing bridges.
- **Fix:** Have content.js delegate to `window.__komootOverlayBridge.startDiscovery()` (from page-world.js) instead of re-implementing polling. content.js currently calls `getAdapterOrCreate()` which does its own polling — remove this and use the bridge's single source of truth.
- **If we skip it:** Wasted CPU, two adapters racing, potential for one to overwrite the other's state.

### 8. `try { ... } catch (_) {}` silent error swallowing is pervasive (every file)

- **What this is:** Dozens of `try/catch` blocks with empty catch bodies or only a `console.warn`. This pattern appears in content.js (injection, polling), page-world.js (every adapter method), diagnostics.js (every check).
- **Problem:** Real errors (memory corruption, unexpected exceptions) are silently discarded. Debugging becomes impossible because the only evidence is a console warning that may scroll off screen.
- **Fix:** At minimum, add `console.error` with stack trace in catch blocks: `catch (err) { console.error('[komoot-overlay]', err); }`. For adapter methods, re-throw after logging: `catch (err) { console.warn(...); throw err; }`.
- **If we skip it:** Silent failures make debugging impossible. Users see "overlay not working" with no diagnostic path.

### 9. GeoJSON is stored in 3 places simultaneously

- **Where:** `content.js:L263-270` (activeOverlays), `service-worker.js:L145-154` (Paris cache), `content.js:L376-382` (persistActiveOverlays)
- **What this is:** Each overlay's full GeoJSON is stored in `activeOverlays` (in-memory), persisted to `chrome.storage.local` (on every change), and the Paris dataset is cached in a separate storage key.
- **Problem:** For large datasets (50K features), this means 3 copies in memory + storage, tripling memory usage. Every overlay change re-serializes the entire GeoJSON to JSON string for storage persistence.
- **Fix:** Store in memory only; persist on tab close (or use `chrome.tabs.onUpdated`/`onRemoved`). For Paris data, the current caching approach is reasonable but could deduplicate the in-memory + storage copies.
- **If we skip it:** Large GeoJSON files (close to 50K features) could cause memory pressure on low-end devices.

### 10. `buildConfigFromSettings()` in popup.js duplicates paint defaults from `splitGeometryTypes()` in content.js

- **Where:** `popup.js:L297-305`, `content.js:L384-436`
- **What this is:** popup.js builds a `paint` config object (lineColor, lineWidth, fillColor, fillOpacity). content.js's `splitGeometryTypes()` then reads the same properties from this config and builds Mapbox layer definitions.
- **Problem:** The paint config is built in popup.js, sent to content.js as a payload, then destructured again into layer definitions. The intermediate format (popup config) and the final format (content.js layers) are different shapes, requiring conversion at each hop.
- **Fix:** Either build layer definitions directly in popup.js (sending them to content.js), or have content.js accept the paint config and build layers — but document/standardize the intermediate format. Currently popup sends `{ paint: { lineColor, ... } }` and content.js maps it to `{ type: 'circle', paint: { 'circle-color': ... } }`.
- **If we skip it:** No functional bug, but the conversion layer makes changes harder to reason about.

---

## Nice to have

11. **Constants (`MAX_FEATURES`, `MAX_RESPONSE_SIZE`) should be shared** — `service-worker.js:L15-20` defines these, but content.js's `validateGeoJSON` hardcodes `50000`. Moving to a shared constants module would unify limits.

12. **`escapeHtml()` in popup.js is unused** — the diagnostics display uses `innerHTML` with raw strings from `displayDiagnosticsReport()`. The function exists but is never called. Dead code — remove it (8 lines).

13. **`formatTimestamp()` and `formatFileSize()` in popup.js** could be shared utilities if diagnostics.js ever needs to display them (currently it doesn't, but the spec mentions timestamps).

14. **`dispatchBridgeEvent('mapFound', ...)` in page-world.js is called from 3 places** with identical structure (L257-264, L281-288, L340-345). Extract to `dispatchMapFound(bounds)`.

15. **`chrome.runtime.lastError` checks** appear in ~30 callback functions across all files. A single helper `checkRuntimeError(callback)` wrapping the check would reduce boilerplate by ~60 lines.

16. **`options = options || {}`** — All instances could be replaced with ES6 default parameters in one pass (20+ replacements). The project already requires Node 20+.

17. **`if (!tabs || tabs.length === 0)`** — Same empty-check pattern repeated in popup.js (4 places) and service-worker.js (1 place).

---

**Verdict:** Ship, but fix findings 1–3 first.

**Lean: ~200-300 lines possible.** Removing duplicated validation (15 lines), duplicated page type detection (12 lines), the fallback diagnostics re-implementation in content.js (~45 lines), manifest pattern duplication (~15 lines), tab-query boilerplate extraction saving ~60 lines, and removing dead `escapeHtml()` (8 lines) gets you there. The 20+ instances of `options = options || {}` → ES6 defaults save another ~40 lines.

**Not checked:** Firefox compatibility path described in `docs/firefox-support.md` was not audited for duplication against the Chrome code (it describes differences, not shared code). The build script (`scripts/build-chrome-store.mjs`) was reviewed but no runtime bugs found — it's a straightforward build pipeline.
