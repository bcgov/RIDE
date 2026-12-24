// Sends the browser's reports for the log to RIDE's API: its errors
// (errorReporting.js) and its calls to other services (externalCalls.js).

import { API_HOST } from '../env.js';
import { apiFetch } from './correlation.js';
import { getCookie } from './helpers.js';

// The endpoints need a signed-in user.  Once one answers 401 or 403 it would
// refuse the rest too, so no more are sent to it for this page load; signing
// in loads the page again
const refused = new Set();

// Resolves to the response, or null when the endpoint has refused already
export async function sendReport(path, body, options = {}) {
  if (refused.has(path)) {
    return null;
  }

  const response = await apiFetch(`${API_HOST}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRFToken': getCookie('csrftoken'),
    },
    credentials: 'include',
    keepalive: true,  // so a report still goes out when the page is closing
    body: JSON.stringify(body),
    ...options,
  });
  if (response.status === 401 || response.status === 403) {
    refused.add(path);
  }
  return response;
}
