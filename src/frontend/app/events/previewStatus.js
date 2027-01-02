// 'awaiting' or 'clearing' while a change needs approval, 'expired' when the event reached
// its end time on its own, 'cleared' when someone cleared it; null for an active event
export function previewStatus(displayed) {
  const isInactive = displayed.status === 'Inactive';
  const { endTime } = displayed.timing;
  const endedOnItsOwn = isInactive && !!endTime && !!displayed.last_inactivated &&
    new Date(displayed.last_inactivated).getTime() === new Date(endTime).getTime();

  if (displayed.approved === false) { return isInactive && !endedOnItsOwn ? 'clearing' : 'awaiting'; }
  if (!isInactive) { return null; }
  return endedOnItsOwn ? 'expired' : 'cleared';
}
