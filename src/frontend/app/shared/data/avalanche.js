import { API_HOST } from '../../env.js';
import { patch, post } from "../helpers.js";

// DBC22-7472: record that an approver checked the event; resolves to its updated row
export function reconfirmAvalancheEvent(id) {
  return post(`${API_HOST}/api/avalanche-events/${id}/reconfirm`, {});
}

// Clears the event, or approves the clear a non-approver asked for
export function clearEvent(id) {
  return patch(`${API_HOST}/api/events/${id}`, { status: 'Inactive' });
}
