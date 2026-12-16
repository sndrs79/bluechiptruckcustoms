import { milesBetween } from "./geo.js";
import { coordsOfShow } from "./filter.js";

/**
 * v1.2.4 "Search from my location".
 *
 * Privacy rules (tested in tests/test_nearme.mjs):
 * - navigator.geolocation is called only from requestPosition(), which app.js
 *   calls only from the button's click handler. Never on page load.
 * - The position lives in memory only, rounded to about 100 m. This module never
 *   touches localStorage, sessionStorage, cookies, IndexedDB, the URL, fetch,
 *   XMLHttpRequest or sendBeacon. Distances are computed on the device with the
 *   coordinates already in the public show list.
 */

export const PRIVACY_NOTE =
  "Your location stays on your device and is only used to sort shows. We don't save it.";

export const GEO_TIMEOUT_MS = 10000;

const FALLBACK = "Pick your city in the “Distance from” box instead.";

export const GEO_MESSAGES = Object.freeze({
  denied:
    `Location permission is off for this page, so we can’t sort by where you are. ${FALLBACK} To use your location, allow it for this site in your browser settings and tap the button again.`,
  unavailable:
    `Your device couldn’t find your location right now. ${FALLBACK} Or try again in a moment.`,
  timeout:
    `Finding your location took too long. Tap the button to try again, or pick your city in the “Distance from” box.`,
  insecure:
    `Your browser only shares location on the secure (https://) version of this page. ${FALLBACK}`,
  unsupported:
    `This browser can’t share your location. ${FALLBACK}`
});

// "cancelled" (v1.2.5) is internal: the user stopped or replaced the request, so no message is shown.

/** Round to 3 decimals (about 110 m) so the precise fix is never kept, even in memory. */
export function roundCoord(n) {
  return Math.round(Number(n) * 1000) / 1000;
}

/** Map a GeolocationPositionError (or our own pre-checks) to one of the GEO_MESSAGES keys. */
export function classifyGeoError(err) {
  if (!err) return "unavailable";
  if (err.kind && GEO_MESSAGES[err.kind]) return err.kind;
  // GeolocationPositionError codes: 1 PERMISSION_DENIED, 2 POSITION_UNAVAILABLE, 3 TIMEOUT.
  // Chrome reports an insecure origin as code 1 with a message about secure origins.
  if (err.code === 1) {
    return /secure|https|origin/i.test(String(err.message || "")) ? "insecure" : "denied";
  }
  if (err.code === 3) return "timeout";
  return "unavailable";
}

function geoError(kind) {
  const e = new Error(kind);
  e.kind = kind;
  return e;
}

/**
 * Ask the browser for one position. Resolves { lat, lng } (rounded) or rejects with
 * an Error whose .kind is a GEO_MESSAGES key. Our own timer backs up the browser's
 * timeout, because some browsers never call back while the permission prompt is open.
 */
export function requestPosition({ geolocation, secure = true, timeoutMs = GEO_TIMEOUT_MS, signal } = {}) {
  if (signal && signal.aborted) return Promise.reject(geoError("cancelled"));
  if (!secure) return Promise.reject(geoError("insecure"));
  if (!geolocation || typeof geolocation.getCurrentPosition !== "function") {
    return Promise.reject(geoError("unsupported"));
  }
  return new Promise((resolve, reject) => {
    let done = false;
    const guard = setTimeout(() => {
      if (done) return;
      done = true;
      reject(geoError("timeout"));
    }, timeoutMs + 5000);
    const onAbort = () => finish(reject, geoError("cancelled"));
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn(value);
    };
    // v1.2.5: an abort (Stop, a city choice, or a newer request) settles this request at
    // once and clears the backup timer. The browser cannot cancel getCurrentPosition, so
    // its late callback still fires, but finish() ignores it because done is already true.
    if (signal) signal.addEventListener("abort", onAbort);
    try {
      geolocation.getCurrentPosition(
        (pos) => {
          const lat = Number(pos && pos.coords && pos.coords.latitude);
          const lng = Number(pos && pos.coords && pos.coords.longitude);
          if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
            finish(reject, geoError("unavailable"));
            return;
          }
          finish(resolve, { lat: roundCoord(lat), lng: roundCoord(lng) });
        },
        (err) => {
          const kind = classifyGeoError(err);
          finish(reject, geoError(kind));
        },
        { enableHighAccuracy: false, timeout: timeoutMs, maximumAge: 300000 }
      );
    } catch (err) {
      finish(reject, geoError(classifyGeoError(err)));
    }
  });
}

/**
 * v1.2.5: one location session per page. Every start() gets a new generation number;
 * cancel() (Stop, a city choice) and every newer start() bump it and abort the request
 * in flight. A result whose generation is no longer the latest comes back as
 * { stale: true } and must be ignored by the caller, so a late fix can never switch
 * "My location" back on.
 */
export function createLocationSession({ request = requestPosition } = {}) {
  let generation = 0;
  let inFlight = null;
  function cancel() {
    generation += 1;
    if (inFlight) {
      inFlight.abort();
      inFlight = null;
    }
  }
  function start(options = {}) {
    cancel();
    const mine = generation;
    const controller = new AbortController();
    inFlight = controller;
    const settle = (outcome) => {
      if (mine !== generation) return { stale: true, ...outcome };
      if (inFlight === controller) inFlight = null;
      return { stale: false, ...outcome };
    };
    let p;
    try {
      p = Promise.resolve(request({ ...options, signal: controller.signal }));
    } catch (err) {
      p = Promise.reject(err);
    }
    return p.then(
      (point) => settle({ point }),
      (error) => settle({ error })
    );
  }
  return {
    start,
    cancel,
    get generation() {
      return generation;
    },
    get pending() {
      return inFlight !== null;
    }
  };
}

/**
 * Add the distance from `point` to each show, drop shows outside `radiusMiles`
 * (null / "any" keeps all) and sort nearest first, then by date and time.
 * Shows with no usable coordinates are left out and counted, never guessed in.
 */
export function nearestShows(shows, point, radiusMiles = null) {
  const rows = Array.isArray(shows) ? shows : [];
  const problems = [];
  if (!point || !Number.isFinite(Number(point.lat)) || !Number.isFinite(Number(point.lng))) {
    return { shows: [], count: 0, excludedNoCoords: 0, problems: ["Your location is not available."] };
  }
  let radius = null;
  if (radiusMiles != null && radiusMiles !== "" && radiusMiles !== "any") {
    radius = Number(radiusMiles);
    if (!Number.isFinite(radius) || radius < 0) {
      return {
        shows: [],
        count: 0,
        excludedNoCoords: 0,
        problems: ["Distance radius must be a number of miles, 0 or greater."]
      };
    }
  }
  let excludedNoCoords = 0;
  const kept = [];
  for (const s of rows) {
    const c = coordsOfShow(s);
    const d = c ? milesBetween(point.lat, point.lng, c.lat, c.lng) : null;
    if (d == null) {
      excludedNoCoords += 1;
      continue;
    }
    if (radius != null && d > radius + 1e-9) continue;
    kept.push({ ...s, _distance_miles: Math.round(d * 10) / 10, _distance_exact: d });
  }
  kept.sort((a, b) => {
    if (a._distance_exact !== b._distance_exact) return a._distance_exact - b._distance_exact;
    const ad = a.date || "";
    const bd = b.date || "";
    if (ad !== bd) return ad < bd ? -1 : 1;
    const at = a.start_time || "";
    const bt = b.start_time || "";
    if (at !== bt) return at < bt ? -1 : 1;
    return String(a.title || "").localeCompare(String(b.title || ""));
  });
  for (const s of kept) delete s._distance_exact;
  return { shows: kept, count: kept.length, excludedNoCoords, problems };
}

/** Card label: "Under 1 mi away", "3.3 mi away" (under 10) or "38 mi away". */
export function distanceLabel(miles) {
  const n = Number(miles);
  if (miles == null || !Number.isFinite(n)) return "";
  if (n < 1) return "Under 1 mi away";
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} mi away`;
}
