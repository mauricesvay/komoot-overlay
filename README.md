# Komoot GeoJSON Overlay

A Chrome extension that displays GeoJSON overlays on Komoot route-planning and tour-editing maps. It can load a local GeoJSON file, fetch a GeoJSON URL, or show Paris roadworks data.

## Run from source in Chrome

The extension uses Manifest V3. Building the Chrome-ready copy also converts the source SVG icons into PNG files, which Chrome requires for extension icons.

1. Install Node.js 20 or later.
2. From the repository root, install the build dependencies and build the Chrome-ready copy:

   ```sh
   npm ci
   npm run build:chrome-store
   ```

3. Open `chrome://extensions` in desktop Chrome.
4. Turn on **Developer mode**.
5. Click **Load unpacked** and select `dist/chrome-store`.
6. If Chrome prompts for access, allow the permissions needed for Komoot and the Paris data source.
7. Open a Komoot route planner (`https://www.komoot.com/plan/...`) or tour editor (`https://www.komoot.com/tour/.../edit`), then click the extension icon.
8. Load a GeoJSON file or URL, or enable the Paris roadworks overlay.

After changing source files, rerun `npm run build:chrome-store`, click the extension's **Reload** button in `chrome://extensions`, and refresh the Komoot page.

### Troubleshooting

- Confirm the extension is enabled and that the Komoot page URL matches one of the patterns in `manifest.json`.
- On `chrome://extensions`, check the extension's error details. Use **Inspect views: service worker** to inspect background errors.
- Refresh the Komoot tab after reloading the extension; content scripts are attached when the page loads.

## Package for the Chrome Web Store

1. Verify the extension works when loaded unpacked.
2. Update the `version` in the source `manifest.json` for each release.
3. From the repository root, run:

   ```sh
   npm run build:chrome-store
   ```

   The command creates `dist/komoot-geojson-overlay-<version>.zip` and the unpacked Chrome-ready files in `dist/chrome-store`. The ZIP has `manifest.json` at its root, includes only extension runtime files, and uses generated PNG icons without changing the source SVGs.
4. Inspect the ZIP (for example, with `unzip -l dist/komoot-geojson-overlay-<version>.zip`) and confirm it contains the manifest, scripts, popup assets, and PNG icons referenced by the packaged manifest.
5. In the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole/), create or select the extension, upload the ZIP, complete the listing and privacy disclosures, provide any requested permission justifications and store artwork, and submit it for review.

For subsequent releases, increment the manifest version and rerun `npm run build:chrome-store` before uploading the new ZIP.
