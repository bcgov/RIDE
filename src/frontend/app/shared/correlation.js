// An id for each user action (a click, tap or Enter key), sent to RIDE's API as
// X-Correlation-ID so the backend's log lines for every request that action
// makes share it (src/webapp/apps/shared/request_logging.py).
//
// An action is a time window, not a trace: requests starting within
// ACTION_WINDOW_MS of the last interaction carry its id.  Polls are the
// exception: they're made with `background: true`, and get X-Background
// instead, so the backend can keep them out of its request log and a poll
// doesn't borrow a click's id.  Both headers go only to RIDE's own API paths,
// never to the geocoder, router, DriveBC or other services.

import { API_HOST } from '../env.js';

const ACTION_WINDOW_MS = 5000;
const API_PATHS = /^\/(api|session|accounts)(\/|$)/;

let actionId = null;
let actionAt = 0;
let actionCount = 0;
let installed = false;

function newId() {
  const crypto = globalThis.crypto;
  // randomUUID is only there on HTTPS and localhost
  if (crypto?.randomUUID) {
    return crypto.randomUUID();
  }
  if (crypto?.getRandomValues) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  // No Web Crypto at all: the id only has to tell this page's actions apart
  actionCount += 1;
  return `${Date.now().toString(36)}-${actionCount.toString(36).padStart(4, '0')}`;
}

export function startAction() {
  actionId = newId();
  actionAt = Date.now();
}

function onKeyDown(event) {
  if (event.key === 'Enter' || event.key === ' ') {
    startAction();
  }
}

// Called once when the app mounts; capture phase, so it runs before handlers
export function installActionTracking() {
  if (installed || typeof document === 'undefined') {
    return;
  }
  installed = true;
  document.addEventListener('pointerdown', startAction, true);
  document.addEventListener('keydown', onKeyDown, true);
}

export function isRideApi(url) {
  try {
    const origin = globalThis.location.origin;
    const target = new URL(String(url), origin);
    const api = new URL(API_HOST || origin, origin);
    return target.origin === api.origin && API_PATHS.test(target.pathname);
  } catch {
    return false;
  }
}

export function currentActionId(url) {
  if (actionId && Date.now() - actionAt <= ACTION_WINDOW_MS && isRideApi(url)) {
    return actionId;
  }
  return null;
}

// fetch(), adding X-Correlation-ID for RIDE's API during a user action, or
// X-Background for a poll.  `background` isn't one of fetch's options, so it
// stops here
export function apiFetch(url, { background = false, ...options } = {}) {
  let header;
  if (background) {
    header = isRideApi(url) ? ['X-Background', '1'] : null;
  } else {
    const id = currentActionId(url);
    header = id ? ['X-Correlation-ID', id] : null;
  }

  if (!header) {
    return globalThis.fetch(url, options);
  }

  const headers = new Headers(options.headers || {});
  headers.set(...header);
  return globalThis.fetch(url, { ...options, headers });
}
