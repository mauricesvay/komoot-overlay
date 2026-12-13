# Komoot GeoJSON Overlay Architecture

## 1. Purpose and Runtime Context

Komoot GeoJSON Overlay is a Manifest V3 browser extension that adds GeoJSON sources and Mapbox/MapLibre-compatible layers to the Komoot route planner and tour editor.

The extension does not modify Komoot routing or serve as a replacement map. It:

- provides an on-demand Paris roadworks dataset;
- converts mixed geometry into circle, line, and fill layers;
- retains overlays across SPA navigation and map style reloads;
- exposes optional, local diagnostics for compatibility problems.

The runtime is split across browser extension worlds because page JavaScript cannot be accessed directly by an isolated content script:

```mermaid
flowchart LR
    User[User]
    Popup[popup.html + popup.js]
    Worker[MV3 service worker]
    Content[Isolated content script]
    Main[Main-world bridge]
    Map[Komoot Mapbox/MapLibre map]
    Paris[Paris open data API]

    User --> Popup
    Popup -->|chrome.tabs.sendMessage| Content
    Popup -->|chrome.runtime.sendMessage| Worker
    Worker -->|HTTPS fetch| Paris
    Worker -->|GET_PARIS_DATA response| Popup
    Content -->|Custom DOM events| Main
    Main -->|Mapbox/MapLibre APIs| Map
    Main -->|Custom DOM response events| Content
    Content -->|LAYER_STATUS / status events| Popup
```

## 2. Repository and Module Map

| Part | File | Responsibility |
|---|---|---|
| Extension registration | `manifest.json` | Manifest V3 declarations, permissions, host permissions, content scripts, popup, and service worker |
| Popup UI | `popup.html`, `popup.css` | Extension controls and status presentation |
| Popup behavior | `popup.js` | Preferences, Paris controls, paint settings, diagnostics |
| Background logic | `service-worker.js` | Paris fetching/filtering/cache, refresh alarm, extension message routing |
| Isolated bridge | `content.js` | Tab message routing, overlay state, validation, persistence, SPA reapplication |
| Main-world bridge | `page-world.js` | Map discovery, Mapbox/MapLibre adapter, source/layer operations, tooltips, navigation hooks |
| Diagnostics | `diagnostics.js` | Opt-in compatibility checks and optional overlay probe |
| Shared validation | `lib/validation.js` | Full GeoJSON `FeatureCollection` and geometry validation |
| Shared page detection | `lib/pageType.js` | Locale-tolerant route planner/tour editor URL detection |
| Packaging | `scripts/build-chrome-store.mjs` | Creates unpacked Chrome package and ZIP, including PNG icon conversion |
| Specifications | `docs/specification.md` | Feature and technical requirements |

The source tree is loaded directly for unpackaged development. The build command packages a separate Chrome-ready copy under `dist/chrome-store/`.

## 3. Extension Entry Points

### 3.1 Manifest V3

`manifest.json` declares:

- `activeTab`, `storage`, and `alarms` permissions;
- Komoot and Paris host permissions;
- `popup.html` as the toolbar action;
- `content.js` and shared libraries as isolated-world content scripts;
- `page-world.js` and `diagnostics.js` as `MAIN` world content scripts;
- `service-worker.js` as the background service worker.

The content scripts target planner and tour editor URLs, with optional locale prefixes.

### 3.2 Popup

The popup is the only direct user control surface. It:

1. loads preferences from `chrome.storage.local`;
2. activates or refreshes Paris roadworks;
3. sends overlay paint and removal commands to the active tab;
4. requests Paris data and status from the service worker;
5. runs opt-in diagnostics against the active Komoot tab.

Popup code communicates with the tab through `chrome.tabs.sendMessage`. It communicates with the service worker through `chrome.runtime.sendMessage`.

### 3.3 Service Worker

The service worker is the network and cache boundary. It does not access the page map directly.

Its main startup/lifecycle behavior is:

- install/update scheduling of a once-per-day `paris_refresh` alarm;
- immediate refresh attempt after install/update;
- daily alarm refresh;
- cleanup of persisted tab overlay state when a tab closes;
- message routing for Paris status/data.

## 4. Main Component Responsibilities

## 4.1 Isolated Content Script: `content.js`

`content.js` runs in the extension's isolated world on supported Komoot pages. It is the orchestration layer between popup/service-worker APIs and the page-world map bridge.

It owns:

- active overlay definitions in memory;
- popup message routing;
- GeoJSON validation;
- mixed-geometry-to-layer conversion;
- per-tab overlay persistence;
- SPA navigation reapplication;
- map readiness polling;
- forwarding status and errors to the popup.

Supported tab message types include:

| Message | Purpose |
|---|---|
| `LOAD_GEOJSON` | Validate and add/update an overlay |
| `REMOVE_LAYER` | Remove an overlay and its in-tab state |
| `GET_OVERLAY_STATUS` | Return active overlay summaries |
| `RUN_DIAGNOSTICS` | Run the main-world diagnostics module |
| `UPDATE_PAINT` | Rebuild and reapply an overlay's paint configuration |

### Active Overlay Model

An active overlay has this logical shape:

```text
activeOverlays[layerId]
├── sourceId
├── geojson
├── config
└── layers[]
    ├── id
    ├── type
    ├── source
    ├── paint
    └── visible
```

Geometry is split before rendering:

| GeoJSON geometry | Mapbox/MapLibre layer |
|---|---|
| Point, MultiPoint | `circle` |
| LineString, MultiLineString | `line` |
| Polygon, MultiPolygon | `fill` |

No GeometryCollection is supported; it is rejected by shared validation.

### Persistence

Overlay definitions are serialized under a tab-specific key:

```text
komootOverlay_tab_<tabId>
```

The tab ID is obtained from the service worker. Persistence allows overlays to be restored after content-script reload or page initialization. Restored Paris layers are made visible, including layers hidden by the former separate visibility buttons. Tab removal deletes this key. Paris data is cached separately.

## 4.2 Main-World Bridge: `page-world.js`

`page-world.js` is injected into Komoot's own JavaScript world. It can inspect page globals and call map APIs that isolated content scripts cannot call directly.

Its responsibilities are:

- detect a Mapbox GL or MapLibre map;
- create a narrow map adapter;
- add/update/remove GeoJSON sources;
- ensure line, fill, and circle layers exist;
- apply visibility changes;
- react to style reloads;
- retain active overlay definitions;
- observe SPA navigation;
- register a feature tooltip handler;
- exchange request/response records through custom DOM events.

Map discovery uses several fallback sources:

1. Mapbox/MapLibre globals;
2. library `activeInstances`;
3. map handles attached to canvases or canvas containers;
4. React context on canvas ancestors;
5. direct canvas and library heuristics.

Once found, the implementation creates an adapter with operations such as `isReady`, `hasSource`, `setSource`, `ensureLayers`, `removeLayer`, `removeSource`, `onStyleLoad`, and `onMapChange`.

### DOM Event Protocol

The isolated and main worlds do not share JavaScript objects. They use DOM custom events:

```mermaid
sequenceDiagram
    participant C as content.js
    participant D as DOM
    participant P as page-world.js

    C->>D: dispatch komootOverlay:request
    Note over C,D: action, payload, requestId
    P->>D: listen for request
    P->>P: execute map operation
    P->>D: dispatch komootOverlay:response
    D->>C: match requestId and resolve Promise
```

Bridge request types include `getStatus`, `applyOverlay`, `removeOverlay`, and diagnostics. Tooltips are registered automatically when overlays are applied or restored.

## 4.3 Paris Data Path

The Paris preset comes from:

```text
https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/chantiers-perturbants/exports/geojson?limit=-1
```

The service worker:

1. fetches over HTTPS with a 30-second timeout;
2. rejects oversize or non-HTTPS responses;
3. removes features without geometry;
4. keeps records whose `statut` is `En cours`;
5. optionally filters by `date_debut` and `date_fin`;
6. caps the result at 50,000 features;
7. caches the GeoJSON and metadata in `chrome.storage.local`;
8. marks cached data stale after 24 hours;
9. broadcasts refresh status to open popups and Komoot tabs.

## 4.4 Diagnostics

`diagnostics.js` is injected as `MAIN` world code and exposes:

```javascript
window.__komootOverlayDiagnostics.run(options)
```

When requested by the popup, it reports:

- page type;
- detected canvas and map library;
- active map discovery hints;
- map and bridge handle availability;
- overlay state;
- style reload support;
- optional temporary overlay probe results.

Diagnostics are opt-in and run locally. Results are returned to the popup through the normal content-script/DOM-event bridge.

## 5. End-to-End Flows

### 5.1 Activating Paris Roadworks

```mermaid
sequenceDiagram
    participant P as Popup
    participant W as Service worker
    participant C as content.js

    P->>W: GET_PARIS_DATA(forceRefresh/dateFilter)
    alt Valid cache matching filter
        W->>P: cached GeoJSON + metadata
    else Cache missing/mismatched
        W->>W: Fetch/filter/cap data
        W->>P: GeoJSON + metadata
    end
    P->>C: LOAD_GEOJSON(layerId paris-roadworks)
    C->>C: Apply using same overlay pipeline
```

The Paris toggle uses the fixed layer ID `paris-roadworks`.

### 5.2 SPA Navigation or Style Reload

```mermaid
flowchart TD
    Trigger[URL change, canvas change, or style.load] --> Main[page-world.js]
    Main -->|refresh or rebind map adapter| Map[Active map]
    Main -->|reapply active definitions| Map
    Content[content.js] -->|persisted overlay state| State[activeOverlays]
    State --> Main
```

The main-world bridge observes `pushState`, `replaceState`, `popstate`, canvas mutations, and map style events. The isolated content script also polls for a map handle and re-registers style-load handlers during initialization.

## 6. Storage Model

| Key | Owner | Contents |
|---|---|---|
| `komootOverlay_prefs` | Popup | Colors, widths, opacity, Paris toggle/filter |
| `komootOverlay_tab_<tabId>` | Content script | Serialized active overlay definitions |
| `paris_data_cache` | Service worker | Latest successful Paris GeoJSON JSON string |
| `paris_data_metadata` | Service worker | Fetch time, count, skipped count, stale/error/filter state |

All values use `chrome.storage.local`.

## 7. Security and Isolation

- Paris responses are limited and validated before rendering.
- Paris redirects must resolve to HTTPS.
- The popup uses `chrome.*` APIs; no remote script is loaded as extension code.
- Main-world scripts communicate only through custom DOM events and request IDs.
- Content-script and service-worker receivers validate the extension sender ID.
- Namespaced source and layer IDs reduce collisions with Komoot and other extensions.
- Feature tooltip values are HTML-escaped before insertion.
- The extension CSP allows only extension-owned scripts and disallows inline objects.

The page-world and diagnostics worlds are the only runtime areas that execute in Komoot's JavaScript context. This separation prevents direct access by popup/service-worker code while allowing map API integration.

## 8. Build and Distribution

`npm run build:chrome-store`:

1. validates the Manifest V3 and version;
2. recreates `dist/chrome-store`;
3. copies the runtime JavaScript, HTML, CSS, and shared libraries;
4. converts source SVG icons to size-specific PNG icons;
5. rewrites the generated manifest icon paths;
6. creates `dist/komoot-geojson-overlay-<version>.zip`.

The source manifest can remain the unpackaged development manifest. The generated Chrome package uses PNG icons and contains a distribution-ready manifest at its root.

## 9. Firefox Status

The repository is currently Chrome-oriented. `docs/firefox-support.md` identifies the remaining Firefox considerations:

- Firefox support needs a `background.scripts` manifest entry or generated Firefox manifest;
- AMO signing metadata is needed for distribution;
- main-world script loading must be tested and avoided/removed if duplicated;
- callback-style `chrome.*` APIs are initially portable;
- permissions, alarms, storage, messaging, and overlay behavior require Firefox validation.

## 10. Architectural Invariants

When changing the extension, preserve these invariants:

1. Only `page-world.js` should perform direct map discovery and map API operations.
2. Only namespaced source/layer IDs should be added to the map.
3. Every GeoJSON load should pass shared full validation.
4. Every DOM bridge request should carry a unique request ID and receive a success/error response.
5. Overlay state in `content.js` and active definitions in `page-world.js` should remain synchronized.
6. Source creation/update must happen before dependent layers are added or updated.
7. Style reload and SPA navigation must reapply every active overlay.
8. Paris network failures should prefer a valid cached result and expose stale status.
9. The popup should receive explicit success or error responses rather than fire-and-forget updates.

