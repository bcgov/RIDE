import { API_HOST } from '../../env.js';
import { get, patch, post } from "../helpers.js";

// DBC22-7472: whether Edit takes an approver to the Avalanche page: an event in an
// avalanche area and in one of their service areas, as only those are listed there
export function editsOnAvalanchePage(event, authContext) {
  if (!event.location?.avalanche || !authContext?.is_approver) { return false; }

  return !!authContext.is_superuser ||
    (authContext.service_areas || []).some((id) => String(id) === String(event.service_area));
}

// One event's row, as /api/avalanche-events lists it
export function getAvalancheEvent(id) {
  return get(`${API_HOST}/api/avalanche-events/${id}`);
}

// Record that an approver checked the event; resolves to its updated row
export function reconfirmAvalancheEvent(id) {
  return post(`${API_HOST}/api/avalanche-events/${id}/reconfirm`, {});
}

// Clears the event, or approves the clear a non-approver asked for
export function clearEvent(id) {
  return patch(`${API_HOST}/api/events/${id}`, { status: 'Inactive' });
}
