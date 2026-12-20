// JavaScript errors in the browser, sent to RIDE's API so they reach the
// backend's log as client_error lines (src/webapp/apps/shared/views.py):
// uncaught errors, unhandled promise rejections and whatever the route
// ErrorBoundary in root.jsx catches.
//
// A report is the error's message and stack and the page's path: never the
// query string or hash.  A broken render can throw the same error over and
// over, so each message is sent once per page load, and no more than
// MAX_REPORTS in all.
//
// The endpoint needs a signed-in user.  Once it answers a report 401 or 403
// it would refuse the rest too, so no more are sent for this page load;
// signing in loads the page again.

import { API_HOST } from '../env.js';
import { apiFetch } from './correlation.js';
import { getCookie } from './helpers.js';

// The server logs 500 and 4000 characters.  It is sent a little more, so an
// email address lying across the cut is whole when the server scrubs it
const MAX_MESSAGE = 820;
const MAX_STACK = 4320;
const MAX_REPORTS = 10;

// The browser saying a layout pass ran long, not a fault in RIDE
const IGNORED_START = 'ResizeObserver loop';

const reported = new Set();
let installed = false;
let refused = false;  // a report came back 401 or 403

function pathOf(url) {
  try {
    return new URL(url, globalThis.location.origin).pathname;
  } catch {
    return '';
  }
}

function describe(reason) {
  if (typeof reason === 'string') {
    return { message: reason };
  }
  if (typeof reason?.message === 'string') {
    return { message: reason.message || reason.name, stack: reason.stack };
  }
  // slices/client.js rejects with the response's details, not an Error
  if (typeof reason?.status === 'number') {
    return { message: `Request failed: ${reason.status} ${pathOf(reason.url)}` };
  }
  return { message: String(reason) };
}

// `kind` is error, unhandledrejection or boundary; `reason` is whatever was
// thrown.  Never throws, and a report that fails is dropped, not reported
export function reportError(kind, reason) {
  try {
    const { message, stack } = describe(reason);
    const text = String(message || 'Unknown error').slice(0, MAX_MESSAGE);
    if (refused || text.startsWith(IGNORED_START) || reported.has(text) || reported.size >= MAX_REPORTS) {
      return;
    }
    reported.add(text);

    apiFetch(`${API_HOST}/api/client-errors`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRFToken': getCookie('csrftoken'),
      },
      credentials: 'include',
      keepalive: true,  // so a report still goes out when the page is closing
      body: JSON.stringify({
        kind,
        message: text,
        stack: String(stack || '').slice(0, MAX_STACK),
        page: globalThis.location.pathname,
      }),
    }).then((response) => {
      if (response.status === 401 || response.status === 403) {
        refused = true;
      }
    }).catch(() => {});
  } catch {
    // an error here would be reported too, and loop
  }
}

// Called once, from root.jsx
export function installErrorReporting() {
  if (installed || typeof window === 'undefined') {
    return;
  }
  installed = true;

  window.addEventListener('error', (event) => {
    reportError('error', { message: event.message, stack: event.error?.stack });
  });
  window.addEventListener('unhandledrejection', (event) => {
    reportError('unhandledrejection', event.reason);
  });
}
