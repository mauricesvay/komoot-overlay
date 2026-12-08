/**
 * lib/validation.js — Shared GeoJSON validation.
 *
 * Used by content.js and popup.js to validate FeatureCollections before
 * attempting to render them on a map.  Both files must keep an inline copy
 * of this module (injected by the build process) because Chrome extension
 * content scripts and popups run in separate JavaScript contexts with no
 * shared module system.
 */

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
