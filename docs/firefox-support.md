# Firefox Support

Firefox support looks feasible without rewriting the overlay logic. The main work is in the manifest, script injection, and release/testing setup.

## Applied changes (branch `firefox-support`)

Three edits to [manifest.json](../manifest.json) — zero JavaScript changes.

1. **`background.service_worker` → `background.scripts`.**
   Chrome accepts both; Firefox requires `scripts`. The worker registers its event listeners at startup regardless of declaration style.

2. **`browser_specific_settings`.**
   Added `gecko.id` (placeholder UUID — replace before AMO submission) and `gecko_data_collection_permissions`. Chrome ignores this key entirely.

3. **Removed two `"world": "MAIN"` content_script entries.**
   `content.js` already injects `page-world.js` and `diagnostics.js` via `<script>` tags at runtime. The manifest entries were silently ignored by Firefox and caused double-injection on Chrome.

## Remaining considerations (no code change needed)

- **`AbortSignal.timeout()`** — available in Firefox 119+ and Chrome 103+. If an older Firefox target is needed, a fallback must be added.
- **Service-worker unloading** — Firefox may unload the background script more aggressively than Chrome. The current code uses `chrome.alarms` to wake it, which is supported in Firefox 121+.
- **AMO submission** — replace the placeholder UUID with a real one, then package and test via `about:debugging` → "This Firefox".

The key compatibility blockers are the Firefox background-script declaration and verifying the existing main-world bridge—not a wholesale port of the JavaScript.
