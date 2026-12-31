// Whether what someone does to an event waits for an approver: it does when the event is major
// or a closure, or is published as one, whatever has been asked for since
export function needsApproval(event, authContext) {
  if (!event || authContext?.is_approver) { return false; }
  return !event.details?.severity?.startsWith('Minor') || !!event.is_closure || !!event.changes_need_approval;
}
