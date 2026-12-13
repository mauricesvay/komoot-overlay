# Firefox Support

Firefox support looks feasible without rewriting the overlay logic. The main work is in the manifest, script injection, and release/testing setup.

## Required changes

- **Add a Firefox manifest/build target.** The current [manifest.json](../manifest.json) declares only `background.service_worker`, which Firefox does not support. Provide `background.scripts: ["service-worker.js"]` for Firefox's MV3 event-page model, either in a Firefox-specific manifest or through generated manifests. The worker already registers its event listeners at startup; verify it does not depend on in-memory state surviving idle unloads. See [MDN's background manifest documentation](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background).

- **Add Firefox signing metadata.** For AMO distribution, add `browser_specific_settings.gecko.id`; current Firefox submission requirements also call for `gecko.data_collection_permissions` (likely `required: ["none"]` if the extension continues not to collect or transmit user data). See [MDN's browser-specific settings documentation](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings).

- **Resolve the two main-world script-loading paths.** The manifest already declares `page-world.js` and `diagnostics.js` with `world: "MAIN"`, while [content.js](../content.js) also injects them using extension-URL script tags. Prefer one approach. If retaining the script-tag injection, declare those files as `web_accessible_resources`, restricted to Komoot pages. Test the main-world and custom-event bridge in Firefox; if passing event-detail objects across worlds causes issues, use a clone-safe messaging format.

- **Keep the existing `chrome.*` API calls initially.** [popup.js](../popup.js) and [service-worker.js](../service-worker.js) use callback-style `chrome.*` APIs, which Firefox supports. A migration to `browser.*` and a polyfill is optional, not a prerequisite.

- **Validate permissions and behavior in Firefox.** The existing Komoot and Paris host permissions appear to cover the current page injection and data-fetching features. Test popup-to-tab messaging, storage, alarms, Paris data fetching, and overlay rendering on Firefox itself, including the supported minimum version.

- **Add a Firefox packaging/release check.** The repository currently has no apparent build or test configuration, so there is no existing Firefox target to extend. At minimum, validate both manifests and install/run the Firefox package locally before publishing.

The key compatibility blockers are the Firefox background-script declaration and verifying the existing main-world bridge—not a wholesale port of the JavaScript.
