import { cityNames } from "./js/cities.js";
import { chicagoYmd } from "./js/clock.js";
import { filterShows } from "./js/filter.js";
import { API_BASE } from "./js/config.js";
import {
  escapeHtml,
  isUnverified,
  safeHref,
  timeLabelOf,
  unverifiedBadgeHtml,
  tentativeTagHtml,
  sourceLinkHtml,
  unverifiedNoticeHtml
} from "./js/badge.js";
import {
  PRIVACY_NOTE,
  GEO_MESSAGES,
  createLocationSession,
  nearestShows,
  distanceLabel
} from "./js/nearme.js";

// The Unverified badge styles live in their own file so a site restyle of styles.css
// cannot drop them. If the file is missing the badge still shows as a plain tag.
if (!document.querySelector('link[data-unverified-css]')) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/shows/unverified.css?v=1.2.3";
  link.setAttribute("data-unverified-css", "");
  document.head.append(link);
}
// v1.2.4: styles for the "Search from my location" button.
if (!document.querySelector('link[data-nearme-css]')) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/shows/nearme.css?v=1.2.5";
  link.setAttribute("data-nearme-css", "");
  document.head.append(link);
}

const listEl = document.getElementById("list");
const emptyEl = document.getElementById("empty");
const statusEl = document.getElementById("status");
const problemsEl = document.getElementById("filter-problems");
const detailEl = document.getElementById("detail");
const form = document.getElementById("filters");

let catalog = { shows: [], disclaimer: "" };
let today = chicagoYmd();

// ---- v1.2.4 Search from my location -------------------------------------
// The position is kept only in this variable for the current page view. It is
// never written to storage, cookies, the URL, or sent anywhere.
const MY_LOCATION = "__my_location__";
let myPoint = null;
let locating = false;
// v1.2.5: generation-checked requests. Stop, a city choice or a newer request makes
// any older success or error callback stale, and stale results are discarded.
const geoSession = createLocationSession();
const nearMe = buildNearMeControls();

function buildNearMeControls() {
  const originSel = document.getElementById("origin");
  const radiusSel = document.getElementById("radius");
  const originLabel = originSel && originSel.closest("label");
  if (!originSel || !radiusSel || !originLabel) return null;
  if (!radiusSel.querySelector('option[value="any"]')) {
    const any = document.createElement("option");
    any.value = "any";
    any.textContent = "Any distance";
    radiusSel.append(any);
  }
  const box = document.createElement("div");
  box.className = "nearme";
  box.id = "near-me";
  box.innerHTML = `
    <div class="nearme-row">
      <button type="button" class="btn nearme-btn" id="near-me-btn" aria-describedby="near-me-privacy">
        <span class="nearme-icon" aria-hidden="true"></span><span class="nearme-label">Search from my location</span>
      </button>
      <button type="button" class="btn btn-ghost nearme-clear" id="near-me-clear" hidden>Stop using my location</button>
    </div>
    <p class="nearme-privacy" id="near-me-privacy">${escapeHtml(PRIVACY_NOTE)}</p>
    <p class="nearme-status" id="near-me-status" role="status" aria-live="polite"></p>
  `;
  // Place it right after the "Within" radius control so it sits with the distance filter.
  const radiusLabel = radiusSel.closest("label");
  (radiusLabel || originLabel).after(box);
  const btn = box.querySelector("#near-me-btn");
  const clearBtn = box.querySelector("#near-me-clear");
  const status = box.querySelector("#near-me-status");
  btn.addEventListener("click", onNearMeClick);
  clearBtn.addEventListener("click", () => {
    stopUsingMyLocation();
    nearMeStatus("Stopped using your location. Shows are back in date order.", "info");
    render();
    btn.focus();
  });
  return { box, btn, clearBtn, status, label: box.querySelector(".nearme-label"), originSel, radiusSel };
}

function nearMeStatus(text, tone = "info", { pointToCity = false } = {}) {
  if (!nearMe) return;
  nearMe.status.className = "nearme-status" + (tone === "error" ? " nearme-error" : tone === "ok" ? " nearme-ok" : "");
  nearMe.status.textContent = text;
  if (pointToCity) {
    const go = document.createElement("button");
    go.type = "button";
    go.className = "nearme-link";
    go.textContent = "Go to the “Distance from” box";
    go.addEventListener("click", () => nearMe.originSel.focus());
    nearMe.status.append(" ", go);
  }
}

function setLocating(on) {
  locating = on;
  if (!nearMe) return;
  nearMe.btn.disabled = on;
  nearMe.btn.setAttribute("aria-busy", on ? "true" : "false");
  nearMe.box.classList.toggle("is-loading", on);
  nearMe.label.textContent = on ? "Finding your location…" : myPoint ? "Update my location" : "Search from my location";
}

function ensureMyLocationOption() {
  const sel = nearMe.originSel;
  let o = sel.querySelector(`option[value="${MY_LOCATION}"]`);
  if (!o) {
    o = opt(MY_LOCATION, "My location");
    sel.insertBefore(o, sel.options[1] || null);
  }
  return o;
}

function stopUsingMyLocation() {
  geoSession.cancel();
  myPoint = null;
  if (locating) setLocating(false);
  if (!nearMe) return;
  const o = nearMe.originSel.querySelector(`option[value="${MY_LOCATION}"]`);
  if (nearMe.originSel.value === MY_LOCATION) nearMe.originSel.value = "";
  if (o) o.remove();
  nearMe.radiusSel.disabled = !nearMe.originSel.value;
  nearMe.clearBtn.hidden = true;
  nearMe.label.textContent = "Search from my location";
}

async function onNearMeClick() {
  if (locating) return;
  setLocating(true);
  nearMeStatus("Finding your location… Your browser may ask for permission.");
  const outcome = await geoSession.start({
    geolocation: typeof navigator !== "undefined" ? navigator.geolocation : undefined,
    secure: window.isSecureContext !== false
  });
  // A Stop, a city choice or a newer request happened while we waited: drop this result.
  if (outcome.stale) return;
  if (outcome.point) {
    myPoint = outcome.point;
    ensureMyLocationOption();
    nearMe.originSel.value = MY_LOCATION;
    nearMe.radiusSel.disabled = false;
    nearMe.clearBtn.hidden = false;
    setLocating(false);
    render();
    return;
  }
  const kind = (outcome.error && outcome.error.kind) || "unavailable";
  setLocating(false);
  if (kind === "cancelled") return;
  if (!myPoint) stopUsingMyLocation();
  nearMeStatus(GEO_MESSAGES[kind] || GEO_MESSAGES.unavailable, "error", { pointToCity: true });
  if (nearMe) nearMe.box.dataset.geoError = kind;
}

function opt(value, label) {
  const o = document.createElement("option");
  o.value = value;
  o.textContent = label;
  return o;
}

function fillCitySelects(shows) {
  const citySel = document.getElementById("city");
  const originSel = document.getElementById("origin");
  const savedCity = citySel.value;
  const savedOrigin = originSel.value;
  citySel.length = 1;
  originSel.length = 1;
  const citiesInData = [...new Set(shows.map((s) => s.city).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b)
  );
  for (const c of citiesInData) citySel.append(opt(c, c));
  for (const c of cityNames()) originSel.append(opt(c, c));
  if (savedCity) citySel.value = savedCity;
  if (savedOrigin === MY_LOCATION && myPoint) {
    ensureMyLocationOption();
    originSel.value = MY_LOCATION;
  } else if (savedOrigin) originSel.value = savedOrigin;
}

function selectedFilters() {
  const classic = document.getElementById("classic").checked;
  const origin = document.getElementById("origin").value;
  const radius = document.getElementById("radius");
  return {
    dateFrom: document.getElementById("date-from").value,
    dateTo: document.getElementById("date-to").value,
    city: document.getElementById("city").value,
    classicTrucksWelcome: classic || undefined,
    originCity: origin === MY_LOCATION ? "" : origin,
    // "Any distance" (added in v1.2.4) with a city keeps every mapped show and still shows miles.
    radiusMiles: origin && origin !== MY_LOCATION ? (radius.value === "any" ? 100000 : Number(radius.value)) : null,
    myLocation: origin === MY_LOCATION && myPoint ? myPoint : null,
    myRadius: radius.value === "any" ? null : Number(radius.value)
  };
}

function fee(label) {
  return label || "Not listed";
}

function card(show) {
  const el = document.createElement("article");
  el.className = "card" + (show.status === "cancelled" ? " cancelled" : "");
  el.id = `show-${show.id}`;
  el.innerHTML = `
    <div class="card-top">
      <p class="when">${escapeHtml(show.date_label)}${show.end_date_label && show.end_date !== show.date ? " – " + escapeHtml(show.end_date_label) : ""} · ${escapeHtml(whenTime(show))}</p>
      <div class="tags">
        ${unverifiedBadgeHtml(show)}
        ${tentativeTagHtml(show)}
        ${show.status === "cancelled" ? '<span class="tag tag-cancelled">Cancelled</span>' : ""}
        ${show.classic_trucks_welcome ? '<span class="tag tag-classic">Classic trucks welcome</span>' : ""}
        ${show.is_test ? '<span class="tag tag-test">TEST</span>' : ""}
        ${show._distance_miles != null ? `<span class="tag tag-distance">${escapeHtml(distanceLabel(show._distance_miles))}</span>` : ""}
      </div>
    </div>
    <h2>${escapeHtml(show.title)}</h2>
    <dl class="facts">
      <div><dt>Address</dt><dd>${escapeHtml(show.full_address)}</dd></div>
      <div><dt>Venue</dt><dd>${escapeHtml(show.venue_name || "Not listed")}</dd></div>
      <div><dt>Spectator fee</dt><dd>${escapeHtml(fee(show.spectator_fee_label))}</dd></div>
      <div><dt>Car-entry fee</dt><dd>${escapeHtml(fee(show.car_entry_fee_label))}</dd></div>
      <div><dt>Rain</dt><dd>${escapeHtml(show.rain || "Not listed")}</dd></div>
      <div><dt>${isUnverified(show) ? "Confirmed by organizer" : "Last confirmed"}</dt><dd>${escapeHtml(isUnverified(show) ? "Not yet" : show.last_confirmed || "Not listed")}</dd></div>
    </dl>
    <div class="card-actions">
      ${safeHref(show.organizer_page_url) ? `<a href="${escapeAttr(show.organizer_page_url)}" rel="noopener noreferrer">Organizer page</a>` : ""}
      ${sourceLinkHtml(show)}
      <a href="${escapeAttr(show.directions_url)}" rel="noopener noreferrer">Directions</a>
      <a href="${escapeAttr(reportHref(show))}">Report a problem</a>
      <a href="?show=${encodeURIComponent(show.id)}">Open listing</a>
    </div>
  `;
  return el;
}

function renderDetail(show) {
  if (!show) {
    detailEl.hidden = true;
    detailEl.innerHTML = "";
    return;
  }
  detailEl.hidden = false;
  detailEl.innerHTML = `
    <p class="eyebrow">Listing</p>
    <p class="when">${escapeHtml(show.date_label)} · ${escapeHtml(whenTime(show))}</p>
    <h2>${escapeHtml(show.title)}</h2>
    <div class="tags">${unverifiedBadgeHtml(show)}${tentativeTagHtml(show)}</div>
    ${unverifiedNoticeHtml(show)}
    ${show.status === "cancelled" ? '<p class="tag tag-cancelled">Cancelled — this page stays up so a saved link still shows the status.</p>' : ""}
    <dl class="facts">
      <div><dt>Full street address</dt><dd>${escapeHtml(show.full_address)}</dd></div>
      <div><dt>Venue</dt><dd>${escapeHtml(show.venue_name || "Not listed")}</dd></div>
      <div><dt>Date (with year)</dt><dd>${escapeHtml(show.date_label)}${show.end_date_label && show.end_date !== show.date ? " – " + escapeHtml(show.end_date_label) : ""}</dd></div>
      <div><dt>Times</dt><dd>${escapeHtml(show.start_time_label && show.end_time_label ? `${show.start_time_label} to ${show.end_time_label}` : whenTime(show))}</dd></div>
      ${show.recurrence ? `<div><dt>Schedule</dt><dd>${escapeHtml(show.recurrence)}</dd></div>` : ""}
      <div><dt>Spectator fee</dt><dd>${escapeHtml(fee(show.spectator_fee_label))}</dd></div>
      <div><dt>Car-entry fee</dt><dd>${escapeHtml(fee(show.car_entry_fee_label))}</dd></div>
      <div><dt>Rain date or rain or shine</dt><dd>${escapeHtml(show.rain || "Not listed")}</dd></div>
      <div><dt>${isUnverified(show) ? "Confirmed by organizer" : "Last confirmed"}</dt><dd>${escapeHtml(isUnverified(show) ? "Not yet" : show.last_confirmed || "Not listed")}</dd></div>
      <div><dt>Organizer</dt><dd>${escapeHtml(show.organizer_name || "Not listed")}</dd></div>
      <div><dt>Classic trucks welcome</dt><dd>${show.classic_trucks_welcome ? "Yes (filter tag)" : "Not tagged"}</dd></div>
    </dl>
    <div class="card-actions">
      ${safeHref(show.organizer_page_url) ? `<a href="${escapeAttr(show.organizer_page_url)}" rel="noopener noreferrer">Organizer’s own page</a>` : ""}
      ${sourceLinkHtml(show)}
      <a href="${escapeAttr(show.directions_url)}" rel="noopener noreferrer">Directions (opens maps)</a>
      <a href="${escapeAttr(reportHref(show))}">Report a problem</a>
      <a href="/shows/">Back to the list</a>
    </div>
  `;
  detailEl.scrollIntoView({ block: "start" });
}

function render() {
  if (loadState !== "ok") return;
  const filters = selectedFilters();
  let result = filterShows(catalog.shows || [], filters, today);
  if (filters.myLocation) {
    const near = nearestShows(result.shows, filters.myLocation, filters.myRadius);
    result = { ...near, problems: [...result.problems, ...near.problems] };
  }
  const params = new URLSearchParams(location.search);
  const wanted = params.get("show");
  const allForDetail = catalog.shows || [];
  const detail = wanted ? allForDetail.find((s) => s.id === wanted || s.slug === wanted) : null;

  if (detail && isHiddenPast(detail)) {
    renderDetail(detail);
  } else {
    renderDetail(detail && !isHiddenPast(detail) ? detail : wanted && detail ? detail : null);
  }

  listEl.innerHTML = "";
  for (const show of result.shows) listEl.append(card(show));
  if (!(catalog.shows || []).length) {
    emptyEl.hidden = false;
    emptyEl.textContent = "No upcoming shows are listed yet.";
  } else {
    emptyEl.textContent = filters.myLocation && filters.myRadius != null
      ? `No upcoming shows within ${filters.myRadius} miles of your location. Try a larger distance in “Within”, or “Any distance”.`
      : "No upcoming shows match these filters.";
    emptyEl.hidden = result.count !== 0;
  }
  const cancelled = result.shows.filter((s) => s.status === "cancelled").length;
  statusEl.innerHTML = `<strong>${result.count}</strong> upcoming show${result.count === 1 ? "" : "s"}${
    cancelled ? `, including ${cancelled} cancelled` : ""
  }${result.excludedNoCoords ? `. ${result.excludedNoCoords} listing${result.excludedNoCoords === 1 ? " was" : "s were"} left out of the distance filter because they have no mapped city.` : "."}`;
  if (filters.myLocation && nearMe) {
    nearMeStatus(
      `Showing ${result.count} show${result.count === 1 ? "" : "s"} nearest you first${
        filters.myRadius != null ? `, within ${filters.myRadius} miles` : ""
      }. Distances are approximate, measured on your device.`,
      "ok"
    );
    delete nearMe.box.dataset.geoError;
  }
  if (result.problems.length) {
    problemsEl.hidden = false;
    problemsEl.textContent = result.problems.join(" ");
  } else {
    problemsEl.hidden = true;
    problemsEl.textContent = "";
  }
}

function isHiddenPast(show) {
  return show && show.is_past && show.status !== "cancelled";
}

function reportHref(show) {
  const raw = show.report_url || "";
  if (/^https?:/i.test(raw)) return raw;
  const apiBase = String(API_BASE || "").replace(/\/+$/, "");
  const id = show.id || "";
  return `${apiBase}/shows/report/?id=${encodeURIComponent(id)}`;
}

/** Older API responses have no time_label; fall back to the v1.2.2 composition. */
function whenTime(show) {
  if (show.time_label) return show.time_label;
  return timeLabelOf(show);
}

function escapeAttr(value) {
  return escapeHtml(value).replaceAll("'", "&#39;");
}

document.getElementById("origin").addEventListener("change", () => {
  const value = document.getElementById("origin").value;
  document.getElementById("radius").disabled = !value;
  // Picking a city (or no distance filter) drops the in-memory location.
  if (value !== MY_LOCATION && (myPoint || locating)) {
    stopUsingMyLocation();
    document.getElementById("origin").value = value;
    document.getElementById("radius").disabled = !value;
    nearMeStatus("Stopped using your location.", "info");
  }
});
form.addEventListener("change", render);
form.addEventListener("submit", (e) => {
  e.preventDefault();
  render();
});

const LOAD_TIMEOUT_MS = 8000;
const errorEl = document.getElementById("load-error");
const retryBtn = document.getElementById("retry-shows");
let loadState = "loading";

function showLoadError() {
  loadState = "error";
  listEl.innerHTML = "";
  if (detailEl) {
    detailEl.hidden = true;
    detailEl.innerHTML = "";
  }
  emptyEl.hidden = true;
  if (errorEl) errorEl.hidden = false;
  statusEl.textContent = "";
}

function clearLoadError() {
  if (errorEl) errorEl.hidden = true;
}

async function loadShows({ fresh = false } = {}) {
  loadState = "loading";
  clearLoadError();
  emptyEl.hidden = true;
  listEl.innerHTML = "";
  statusEl.textContent = "Loading shows…";
  const apiBase = String(API_BASE || "").replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOAD_TIMEOUT_MS);
  try {
    // The API answers with Cache-Control: public, max-age=60, so the browser may reuse a
    // response for a minute. Retry asks for a fresh copy.
    const res = await fetch(`${apiBase}/api/shows`, { cache: fresh ? "reload" : "default", signal: controller.signal });
    if (!res.ok) throw new Error("bad-status");
    const body = await res.json();
    if (!body || !Array.isArray(body.shows)) throw new Error("bad-json");
    catalog = body;
    if (catalog.today) today = catalog.today;
    loadState = "ok";
    fillCitySelects(catalog.shows || []);
    render();
  } catch {
    showLoadError();
  } finally {
    clearTimeout(timer);
  }
}

if (retryBtn) retryBtn.addEventListener("click", () => loadShows({ fresh: true }));

await loadShows();
