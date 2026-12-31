// The calls the browser makes to other services (the Route Planner, the
// geocoder and so on), reported to RIDE's API so they reach the backend's log
// beside its own as external_request lines (src/webapp/apps/shared/views.py).
//
// apiFetch hands over every call that isn't to RIDE.  Placing one pin can make
// over a hundred, so matching calls are added up and sent as one group, every
// SEND_AFTER_MS and when the page is hidden or closed.  A group has the
// service, the URL's host and path, how it was answered and how long it took:
// never the query string, which holds addresses, coordinates and keys.
//
// Not sent: calls made while signed out, calls cut off by leaving the page,
// what the map library loads itself (tiles and sprites), and polls that worked
// (nginx logs DriveBC's signs, where it proxies them).

import {
  API_HOST, DMS_API_URL, GEOCODER_HOST, MAP_STYLE_URL, ROUTABLE_LOCATIONS_HOST, ROUTER_URL,
} from '../env.js';
import { setCallRecorder } from './correlation.js';
import { sendReport } from './reporting.js';

const PATH = '/api/external-calls';
const SEND_AFTER_MS = 10000;
const MAX_GROUPS = 20;  // the endpoint reads no more
const MAX_MS = 24 * 60 * 60 * 1000;  // nor a time longer than this
const LEAVING_MS = 10000;
const RETRIED = new Set([429, 502, 503, 504]);

// The names are the endpoint's too (BROWSER_SERVICES)
const SERVICES = [
  ['route_planner', ROUTER_URL],
  ['geocoder', GEOCODER_HOST],
  ['geocoder', 'https://geocoder.api.gov.bc.ca'],
  ['geobc_wfs', 'https://openmaps.gov.bc.ca/geo'],
  ['bcgnws', 'https://apps.gov.bc.ca/pub/bcgnws'],
  ['routable_locations', ROUTABLE_LOCATIONS_HOST],
  ['drivebc_dms', DMS_API_URL],
  ['map_style', MAP_STYLE_URL],
];

let services = null;
let groups = new Map();
let dropped = 0;       // calls that found no room in `groups`
let signedIn = null;   // null until /session says
let timer = null;
let leavingAt = null;  // when the page last started to unload
let installed = false;

function resolve(url) {
  try {
    return new URL(String(url), globalThis.location.href);
  } catch {
    return null;
  }
}

// Worked out on first use: the build loads this file where there's no page
function getServices() {
  services ??= SERVICES
    .filter(([, url]) => url)  // an empty setting would match RIDE's own pages
    .map(([name, url]) => ({ name, base: resolve(url) }))
    .filter(({ base }) => base)
    .sort((a, b) => b.base.pathname.length - a.base.pathname.length);  // the closest match first
  return services;
}

function isUnder(target, base) {
  const folder = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  return target.origin === base.origin
    && (target.pathname === base.pathname || target.pathname.startsWith(folder));
}

// null for RIDE's own: DriveBC's signs are the only service behind its address
function getService(target) {
  const match = getServices().find(({ base }) => isUnder(target, base));
  if (match) {
    return match.name;
  }
  const own = [globalThis.location.origin, resolve(API_HOST)?.origin];
  return own.includes(target.origin) ? null : 'other';
}

function getOutcome(response) {
  if (!response) {
    return { status: null, error: globalThis.navigator?.onLine === false ? 'Offline' : 'NetworkError' };
  }
  // every service is asked for JSON; GeoServer can answer 200 with an XML error
  const isMarkup = /xml|html/i.test(response.headers.get('content-type') || '');
  return { status: response.status, error: isMarkup && response.status < 400 ? 'UnexpectedContent' : null };
}

function isLeaving() {
  return leavingAt !== null && Date.now() - leavingAt < LEAVING_MS;
}

function schedule() {
  if (signedIn && timer === null && groups.size) {
    timer = setTimeout(send, SEND_AFTER_MS);
  }
}

function addGroup(group) {
  const { service, method, url, status, error, correlation_id: action } = group;
  const key = JSON.stringify([service, method, url, status, error, action]);
  const existing = groups.get(key);

  if (existing) {
    existing.count += group.count;
    existing.total += group.total;
    existing.longest = Math.max(existing.longest, group.longest);
    existing.startedAt = Math.min(existing.startedAt, group.startedAt);
  } else if (groups.size < MAX_GROUPS) {
    groups.set(key, group);
  } else {
    dropped += group.count;
  }
}

function toMs(value) {
  return Math.min(Math.max(Math.round(value * 10) / 10, 0), MAX_MS);
}

function describeGroup({ total, longest, startedAt, ...group }) {
  return {
    ...group,
    duration_ms: toMs(total / group.count),
    max_duration_ms: toMs(longest),
    age_ms: toMs(Date.now() - startedAt),  // not the time: this clock may be wrong
  };
}

async function send() {
  clearTimeout(timer);
  timer = null;
  if (!signedIn || !groups.size) {
    return;
  }

  const sent = [...groups.values()];
  const sentDropped = dropped;
  groups = new Map();
  dropped = 0;

  let retry;
  try {
    // background: not for whatever the user did last
    const body = { calls: sent.map(describeGroup), dropped: sentDropped };
    const response = await sendReport(PATH, body, { background: true });
    retry = RETRIED.has(response?.status);
  } catch {
    retry = true;  // no answer
  }

  if (retry) {
    sent.forEach(addGroup);
    dropped += sentDropped;
    schedule();
  }
}

// `call` is from apiFetch: the URL, method and action, when it started, how
// long it took and the response, if there was one
function record({ url, method, background, action, startedAt, duration, response, error }) {
  const target = resolve(url);
  const service = target && getService(target);
  if (signedIn === false || !service || error?.name === 'AbortError') {
    return;
  }

  const outcome = getOutcome(response);
  if (background && outcome.status < 400 && response && !outcome.error) {
    return;
  }

  const add = () => {
    addGroup({
      service,
      method,
      url: target.origin + target.pathname,
      ...outcome,
      correlation_id: action,
      count: 1,
      total: duration,
      longest: duration,
      startedAt,
    });
    schedule();
  };

  if (response) {
    add();
    return;
  }
  // Leaving the page fails its calls just as an outage does, sometimes before
  // the page is told.  Wait and see
  setTimeout(() => {
    if (!isLeaving()) {
      add();
    }
  }, 1000);
}

// Called with what /session says.  Calls made before that are held until then
export function setCallReporting(isSignedIn) {
  signedIn = isSignedIn;
  if (signedIn) {
    schedule();
  } else {
    groups = new Map();
    dropped = 0;
  }
}

// Called once, from root.jsx
export function installCallReporting() {
  if (installed || typeof window === 'undefined') {
    return;
  }
  installed = true;

  setCallRecorder(record);
  window.addEventListener('beforeunload', () => {
    leavingAt = Date.now();
    void send();  // signing out ends the session before pagehide
  });
  window.addEventListener('pagehide', () => {
    leavingAt = Date.now();
    void send();
  });
  window.addEventListener('pageshow', () => { leavingAt = null; });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      void send();
    }
  });
}
