/**
 * lib/pageType.js — Shared page type detection.
 *
 * Detects the current Komoot page type (route planner or tour edit) by
 * parsing window.location.pathname.  Both content.js and diagnostics.js
 * must keep an inline copy because Chrome extension scripts run in
 * separate JavaScript contexts with no shared module system.
 */

/** Detect the current Komoot page type (route planner or tour edit). */
function detectPageType() {
  var path = window.location.pathname.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/)/i, '');

  if (/^\/plan(?:\/|$)/.test(path)) {
    return 'plan';
  }

  // Match /tour/<id>/edit pattern.
  if (/^\/tour\/[^/]+\/edit(?:\/|$)/.test(path)) {
    return 'tour_edit';
  }

  return '/unknown';
}
