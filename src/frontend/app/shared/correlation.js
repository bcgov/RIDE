// An id for each user action (a click, tap or Enter key), sent to RIDE's API as
// X-Correlation-ID so the backend's log lines for every request that action
// makes share it (src/webapp/apps/shared/request_logging.py).
//
// An action is a time window, not a trace: requests starting within
// ACTION_WINDOW_MS of the last interaction carry its id, so a poll that
// happens to start then shares it too.  The header goes only to RIDE's own
// API paths, never to the geocoder, router, DriveBC or other services.

import { API_HOST } from '../env.js';

const ACTION_WINDOW_MS = 5000;
const API_PATHS = /^\/(api|session|accounts)(\/|$)/;

let actionId = null;
let actionAt = 0;
let installed = false;

function newId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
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

// fetch(), adding X-Correlation-ID for RIDE's API during a user action
export function apiFetch(url, options = {}) {
  const id = currentActionId(url);
  if (!id) {
    return globalThis.fetch(url, options);
  }

  const headers = new Headers(options.headers || {});
  headers.set('X-Correlation-ID', id);
  return globalThis.fetch(url, { ...options, headers });
}
