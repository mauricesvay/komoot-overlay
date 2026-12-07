# Komoot GeoJSON Overlay — Extension Specification

## 1. Overview

A Chrome/Chromium Manifest V3 extension that displays geographic overlays on Komoot maps. Version 1 supports:
- User-supplied GeoJSON loaded from a local file or HTTPS URL.
- The Paris open-data dataset “Travaux perturbants la circulation” (`chantiers-perturbants`) as a built-in data source.

The extension detects the current Komoot map, adds GeoJSON sources and layers above the base map, and keeps those layers after Komoot SPA navigation and style changes. It must not mutate Komoot's routing or base-map style.

### 1.1 Target URL
- `https://www.komoot.com/plan/...` and `https://www.komoot.com/<locale>/plan/...` (route planner)
- `https://www.komoot.com/tour/<tour-id>/edit` and `https://www.komoot.com/<locale>/tour/<tour-id>/edit` (editing an existing route)

Both route-planning views use the same overlay lifecycle. The tour ID and edit state must not be used to identify or modify the overlay; overlays are rendered independently above the active map. The extension must not assume that latitude, longitude, or zoom are encoded in the URL. Pan/zoom state must be obtained from the active map adapter, if needed, rather than parsed from the route or URL.

### 1.2 Existing Precedents
- **StatsHunter** — overlays Strava tile data on Komoot using a content script that hooks into the Mapbox canvas
- **Wandrer Map Overlay** — same technique, overlays user activity tiles
- **Komoot Routing Buddy / Squadrats Recolor** — injects custom styling into Komoot's Mapbox style via content scripts
- **Veloviewer + Komoot** — canvas-based tile overlay on top of the existing map

All of these confirm that Komoot renders its maps with **Mapbox GL JS**, making programmatic layer injection feasible.

This is a technical hypothesis, not an API guarantee. The implementation must first validate the current Komoot build and adapt the map-discovery bridge to the map library actually exposed. The extension must not depend on undocumented global variables outside a main-world bridge.

---

## 2. Technical Architecture

### 2.1 Core Approach

```
┌──────────────┐  ┌───────────────┐  ┌────────────────────┐
│ Popup / UI   │──│ MV3 service   │──│ Paris Data API or  │
│             │  │ worker        │  │ local/HTTPS source │
└──────┬───────┘  └───────┬───────┘  └────────────────────┘
       │                  │
       └──────── chrome.tabs.sendMessage / runtime messaging
                          │
                          ▼
             ┌─────────────────────────┐
             │ Isolated content script │
             └────────────┬────────────┘
                          │ Custom DOM event / response
                          ▼
             ┌─────────────────────────┐
             │ Main-world bridge       │
             │ finds Map instance      │
             └────────────┬────────────┘
                          ▼
             ┌─────────────────────────┐
             │ map.addSource/layers    │
             └─────────────────────────┘
```

### 2.2 Mapbox GL JS Integration

Komoot is expected to use Mapbox GL JS or MapLibre-compatible APIs, but this must be confirmed. The implementation should abstract a narrow `MapOverlayAdapter` interface:

```typescript
interface MapOverlayAdapter {
  isReady(): boolean;
  hasSource(id: string): boolean;
  setSource(id: string, data: GeoJSON.FeatureCollection): void;
  ensureLayers(layers: OverlayLayer[]): void;
  setLayerVisibility(id: string, visible: boolean): void;
  removeLayer(id: string): void;
  removeSource(id: string): void;
  onStyleLoad(listener: () => void): () => void;
  onMapChange(listener: () => void): () => void;
}
```

The initial implementation may use the Mapbox-style methods below:
- `map.isStyleLoaded()` / `map.once('load')` / `map.on('style.load')`
- `map.addSource()` / `map.getSource()` / `map.setData()` / `map.removeSource()`
- `map.addLayer()` / `map.getLayer()` / `map.setLayoutProperty()` / `map.removeLayer()`

Sources and layers must be created in this order: source first, then line/fill/circle layers. Layer IDs and source IDs must be namespaced, for example `komoot-overlay:paris-work`, and must not collide with Komoot or other extensions.

### 2.3 Manifest V3 Structure

```
komoot-geojson-overlay/
├── manifest.json          # Manifest V3, permissions and host_permissions
├── service-worker.js      # Paris Data fetching, refresh, cache, message routing
├── content.js             # Isolated-world messaging and SPA/navigation bridge
├── page-world.js          # Main-world map discovery and Mapbox adapter
├── diagnostics.js         # Opt-in, local-only compatibility checks and report
├── popup.html             # Popup UI — file picker + layer config
├── popup.js               # Popup logic — read GeoJSON, pass to content script via messaging
├── popup.css              # Popup styling
└── icons/                 # Extension icons (16, 48, 128)
```

### 2.4 Content Script Logic (detailed)

The content script must handle Komoot's SPA navigation:

```javascript
// Pseudocode for the main-world bridge
const adapter = await findMapAdapter();

function applyOverlay(definition) {
  if (!adapter.isReady()) {
    queueUntilStyleReady(definition);
    return;
  }

  if (adapter.hasSource(definition.sourceId)) {
    adapter.setSource(definition.sourceId, definition.geojson);
  } else {
    adapter.addSource(definition.sourceId, definition.geojson);
  }

  adapter.ensureLayers(definition.layers);
}

// Reapply sources and layers after style/load transitions.
adapter.onStyleLoad(() => reapplyAllOverlays());

// Watch SPA transitions and map replacement, not only body mutations.
observeNavigation(() => adapter.refreshMapReference(reapplyAllOverlays));
```

### 2.5 Message Passing (Popup ↔ Content Script)

| From | To | Message Type | Payload |
|------|----|-------------|---------|
| Popup | Service Worker (`chrome.runtime.sendMessage`) | `GET_PARIS_DATA` | `{ forceRefresh?: boolean }` |
| Popup | Tab (`chrome.tabs.sendMessage`) | `LOAD_GEOJSON` | `{ layerId, geojson, config }` |
| Popup | Tab | `SET_LAYER_VISIBILITY` | `{ layerId, visible }` |
| Popup | Tab | `REMOVE_LAYER` | `{ layerId }` |
| Tab Bridge | Popup/Service Worker | `LAYER_STATUS` | `{ layerId, status, featureCount?, error? }` |
| Service Worker | Popup | `PARIS_DATA_STATUS` | `{ status, featureCount, fetchedAt, stale, error? }` |
| Popup | Tab | `RUN_DIAGNOSTICS` | `{ requestId, runOverlayProbe: boolean }` |
| Tab Bridge | Popup | `DIAGNOSTICS_RESULT` | `{ requestId, pageType, checks, completedAt }` |

Every request must include a unique request ID. Every response must include success/error status and must never rely on fire-and-forget delivery.

---

## 3. User Interface & UX

### 3.1 Extension Popup

The popup opens when the user clicks the extension icon:

```
┌─────────────────────────────┐
│  📂 Load GeoJSON File       │  ← file picker button (accept .geojson, .json)
│                             │
│  ▶ Or enter URL:            │  ← text input + "Load" button
│    https://example.com/...  │
├─────────────────────────────┤
│  ○ Paris roadworks          │  ← built-in preset, off by default
│    68 active records        │
│    Updated 07 Dec 2026     │
│    [Refresh]                │
│    Source: data.paris.fr    │
├─────────────────────────────┤
│  Layer Settings             │  ← collapsible section
│    Line Color:   [pink]     │  ← color picker
│    Line Width:   [3 px]     │  ← number slider
│    Fill Color:   [pink]    │  ← color picker
│    Fill Opacity: [60%]      │  ← number slider
├─────────────────────────────┤
│  [● Overlay ON]  [○ OFF]   │  ← toggle buttons
├─────────────────────────────┤
│  Status: 3 features loaded  │  ← info text
│  [Run compatibility check]  │  ← opt-in diagnostic mode
│  Result: map handle found   │  ← sanitized check summary
└─────────────────────────────┘
```

### 3.2 User Flow

1. **Install** the extension from Chrome Web Store
2. **Open** the route planner or tour editor, with or without a locale prefix (for example, `/fr-fr/plan/...`)
3. **Click** the extension icon in the toolbar
4. **Enable Paris roadworks** or load GeoJSON via file picker/URL
5. **Configure** colors, opacity, date/status filters, and layer types
6. **Toggle** each overlay independently
7. **Pan/zoom** — the overlay follows automatically (handled by Mapbox GL JS)

### 3.3 Supported Geometry Types

| GeoJSON Type | Map Layer Type | Purpose |
|-------------|---------------|---------|
| `LineString` / `MultiLineString` | `line` | Route paths, trails, boundaries |
| `Polygon` / `MultiPolygon` | `fill` | Area overlays, zoning, regions |
| `Point` / `MultiPoint` | `circle` | Waypoints, POIs, markers |

Mixed-geometry GeoJSON files should split into multiple Mapbox layers automatically.

GeometryCollection is not a base-map geometry type and must be flattened or rejected with a clear validation error. Topology and GML are not GeoJSON and are out of scope.

### 3.4 Paris Roadworks Preset

The built-in preset loads the Opendatasoft dataset export as a GeoJSON `FeatureCollection`:

```text
https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/chantiers-perturbants/exports/geojson?limit=-1
```

Requirements:
- By default, filter the exported data to records whose `statut` is `En cours`.
- Optionally filter using `date_debut <= today <= date_fin`; this must be clearly labeled separately from the status filter.
- Display and preserve source properties for tooltips and detail views.
- Use fill color based on `impact_circulation` or `niveau_perturbation`, with an accessible legend.
- Show `voie`, `impact_circulation_detail`, `date_debut`, `date_fin`, `niveau_perturbation`, and `statut` when available.
- Handle null properties gracefully.
- Cache the latest successful response locally.
- Refresh on demand, once per day, and after the service worker wakes for the extension.
- Show “stale” and “last successful refresh” states if network refresh fails.
- Preserve ODbL attribution and link to the source and its license.

### 3.5 Opt-in Diagnostic Mode

Diagnostic mode is a development/compatibility feature for confirming how Komoot's map behaves without requiring users to inspect DevTools. It is off by default and can be started from the popup on the active Komoot tab.

The report should include separate pass/fail/inconclusive results for:
- Supported page match (`/[<locale>/]plan/...` or `/[<locale>/]tour/<id>/edit`), reported as a page type only.
- Map canvas presence, dimensions, and available rendering context.
- Map-library identification evidence, distinguishing a confirmed exposed API from URL/script-name hints.
- Read-only map discovery hints: map-related global names and types, sanitized script asset origin/filenames, and map-canvas DOM ancestry using tag/class names only.
- Main-world adapter discovery may use Komoot's named `@komoot/MapGl.ContextProvider` through a bounded React Fiber return-chain walk starting from a recognized map canvas. It must validate that the provider's map exposes the required MapLibre methods and that `map.getCanvas()` is the same canvas.
- Whether the main-world bridge responds and can obtain a usable active-map handle.
- Whether a temporary, namespaced marker at map center appears in rendered map output and is cleaned up, if the user explicitly opts into the visible overlay probe.
- For extension overlays already registered on the active map, whether their sources and layers exist, are visible, have nonzero numeric opacity, and return rendered features in the current viewport. This report must not include source/layer IDs, feature properties, or coordinates.
- Whether an observed style reload or map replacement is detected and the overlay is reapplied.

The mode may observe normal page activity while enabled, but must not navigate Komoot, alter route data, traverse arbitrary page objects, or patch page functions to guess at private map internals. The single permitted internal traversal is the bounded React Fiber `return` chain from a recognized map canvas ancestor to the exact `@komoot/MapGl.ContextProvider`. It inspects only the component display name, parent link, provider `memoizedProps.mapGl.map` data properties, and validates the map's public methods and canvas identity. A missing map handle must be reported as “not detected” or “inconclusive”; a canvas or bundle-name match alone does not confirm that map-layer injection is possible. The temporary marker probe must be visibly identifiable, cleaned up after the test, and skipped unless explicitly enabled. If the main-world diagnostics module does not respond, the fallback must not claim that rendering was tested.

Diagnostic data is local to the tab and is not uploaded. The report must exclude full URLs, tour IDs, coordinates, route contents, page text, cookies, and authentication data. Script evidence must be sanitized to origin and filename without query strings or fragments. The user may inspect and explicitly export the sanitized report; diagnostic data must be cleared when the tab closes or diagnostics are stopped.

---

## 4. Permissions & Security (Manifest V3)

### 4.1 Required Permissions

```json
{
  "permissions": ["activeTab", "storage", "alarms"],
  "host_permissions": [
    "https://www.komoot.com/*",
    "https://opendata.paris.fr/*"
  ]
}
```

- **`activeTab`** — grant access to the selected Komoot tab
- **`storage`** — persist user preferences (colors, last loaded file URL) in `chrome.storage.local`
- **`alarms`** — schedule the once-per-day Paris Data refresh

### 4.2 Host Permissions

- `https://www.komoot.com/*` — support the route planner and other Komoot map pages
- `https://opendata.paris.fr/*` — fetch the Paris GeoJSON export from the service worker

### 4.3 Security Considerations

- GeoJSON is parsed **inside the extension** — no third-party server upload
- User-provided URLs use HTTPS only; reject redirects to non-HTTPS origins
- Fetches must enforce a response size limit and validate the top-level GeoJSON shape
- Coordinate values must be finite numbers and within longitude/latitude limits
- No user tracking, no analytics
- Diagnostic mode is opt-in and local-only; no diagnostic data or page content is transmitted
- Validate and constrain messages crossing between the isolated content script and main-world bridge; never treat page-provided events as privileged extension commands
- The extension does not modify Komoot's own layers or styling (only adds on top)

---

## 5. Edge Cases & Robustness

| Scenario | Handling Strategy |
|----------|-----------------|
| **Map library not loaded yet** | Poll with bounded exponential back-off and report a recoverable map-not-ready error |
| **Map instance cannot be found** | Isolate discovery in the adapter and show “overlay unavailable on this page” |
| **SPA route or map replacement** | Observe pushState/replaceState, popstate, map replacement, and map-change callbacks; reapply overlays |
| **URL view changes** | Mapbox handles pan/zoom once sources/layers exist; do not reparse or re-inject data solely on URL changes |
| **Large GeoJSON files** | Enforce a documented size/feature limit and show clear validation/performance errors |
| **Mixed geometry types** | Add separate fill, outline, line, and circle layers from one source |
| **User switches map style** | Listen for style-load events and reapply namespaced sources/layers |
| **Paris network refresh fails** | Keep cached data, mark it stale, and show the last successful refresh timestamp |
| **Paris dataset returns no active records** | Keep an explicit empty state and do not show stale active-record counts |
| **Invalid or incomplete GeoJSON** | Reject the import with actionable validation errors and preserve the previous valid layer |
| **Extension reloaded** | Re-register content scripts and restore persisted layer definitions |
| **Multiple Komoot tabs** | Keep layer state per tab and never apply one tab's overlay to another |
| **Map compatibility remains uncertain** | Run opt-in diagnostics and report evidence and confidence without claiming support from canvas/script hints alone |
| **Diagnostic overlay probe fails** | Remove any partially added test resources and report the failing adapter operation |

---

## 6. Non-Goals (Out of Scope)

These are intentionally excluded from v1:

- **Server-side processing** — data fetching and GeoJSON handling remain in extension code
- **GPX/KML conversion** — no GPX or KML support in v1
- **User accounts / authentication** — no sign-up, no cloud sync
- **Mobile support** — Chrome extensions do not run on mobile; out of scope
- **Route-aware filtering** — no intersection of construction polygons with a calculated route in v1
- **Offline mode** — only the latest successful Paris response may be cached
- **Performance optimization** — no simplification or vector-tile conversion in v1

---

## 7. Future Enhancements (v2+)

1. **Multiple overlay layers** — load and toggle several GeoJSON files independently
2. **GPX/KML import** — convert GPX tracks and KML placemarks to GeoJSON client-side
3. **Layer controls panel** — inline UI on the map for per-layer visibility, color, and opacity
4. **Custom icon markers** — support icon-based Point symbols with custom images
5. **Offline mode** — cache GeoJSON in IndexedDB for use without internet
6. **Export overlay** — save current visible state (GeoJSON + config) as a downloadable file
7. **Route intersection** — highlight datasets or obstacles intersecting the active route or route corridor
8. **Scheduled status notifications** — notify users when a construction period or impact changes

---

## 8. Implementation Checklist

- [ ] `manifest.json` — Manifest V3 with minimal content-script and network permissions
- [ ] Validate the active Komoot map implementation and implement a main-world adapter
- [ ] Add opt-in, local-only diagnostic mode with sanitized compatibility report
- [ ] Test diagnostic checks on both route planner and existing-tour edit pages
- [ ] Test diagnostic probe cleanup after success, failure, style reload, and tab close
- [ ] Add source/layer lifecycle, cleanup, and style-load reapplication
- [ ] Handle SPA navigation and map replacement with bounded retries
- [ ] Implement tab-scoped popup-to-content-script messaging with acknowledgements
- [ ] Implement service-worker fetch, cache, stale-state, and once-per-day alarm for Paris Data
- [ ] Add a built-in Paris roadworks preset with status/date filters and a legend
- [ ] Implement feature tooltip/details for Paris construction properties
- [ ] Display ODbL/source attribution
- [ ] `popup.html/js/css` — file picker, HTTPS URL input, layer controls, and status states
- [ ] `chrome.storage.local` — persist per-tab preferences and cache policy
- [ ] Test with mixed-geometry GeoJSON files (lines, polygons, points in one file)
- [ ] Test against the live Paris export, including null properties and empty results
- [ ] Test large GeoJSON imports, network failures, invalid JSON, and stale cache behavior
- [ ] Test map style changes, Komoot SPA navigation, and multiple tabs
- [ ] Chrome Web Store listing (description, screenshots, icon)

---

## Appendix: How Existing Extensions Do It

| Extension | Technique | Komoot Map API Used |
|-----------|-----------|-------------------|
| **StatsHunter** | Injects tile overlay via content script; hooks into Mapbox canvas rendering cycle | `mapboxgl.Map`, custom tile source via `addSource(type: 'raster')` |
| **Wandrer Map Overlay** | Same approach — adds a tile layer to the existing Mapbox instance | `mapboxgl.Map`, custom raster tile source |
| **Squadrats Recolor** | Overrides Mapbox style properties via content script; modifies layer colors/styles at runtime | `mapboxgl.Map.getStyle()`, mutates style JSON, re-applies via `map.setStyle()` |
| **Komoot Routing Buddy** | Injects custom style layers (trail colors, hazard markers) into Komoot's Mapbox style | `map.addSource()`, `map.addLayer()` with slot positioning |
| **Veloviewer** (canvas overlay) | Draws a separate canvas element on top of Komoot's map canvas; listens to pan/zoom events | Raw DOM — overlays a `<canvas>` element, reads map bounds from URL or DOM |

**Key takeaway**: Existing extensions demonstrate feasible map injection, but direct access to page JavaScript and global objects is fragile. The implementation should isolate map discovery in a main-world bridge, keep extension messaging in the isolated/content world, and reapply overlays after style or SPA transitions. No canvas duplication or manual pan/zoom redraw loop is required.
