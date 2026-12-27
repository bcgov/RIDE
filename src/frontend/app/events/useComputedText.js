// React
import { useEffect, useState } from 'react';

// Internal imports
import { API_HOST } from '../env';
import { post } from '../shared/helpers';

// The server's text for an event as it is now; empty when it can't be had
export function getComputedText(event) {
  return post(`${API_HOST}/api/events/description`, event)
    .then((data) => ({ description: data.description || '', ivr: data.ivr || '' }))
    .catch(() => ({ description: '', ivr: '' }));
}

// Description / IVR with EventPreview (build_event_description). A saved event's
// text is asked for once per version, so polling doesn't post it again. A past
// version shows its own; null until known. Nothing is asked without an event.
export default function useComputedText(event) {
  const [computed, setComputed] = useState({});  // the last text, and the key it was asked for with

  const past = event?.preview;
  const saved = event?.id && !event.showForm && !event.showHistory;
  const requestKey = saved ? `${event.id} ${event.version} ${event.last_updated}` : event;
  useEffect(() => {
    if (!event || past) { return; }

    let ignore = false;
    const handle = setTimeout(() => {
      // it never fails: without an answer the text is empty
      void getComputedText(event).then((value) => { if (!ignore) { setComputed({ key: requestKey, value }); } });
    }, 250);

    return () => {
      ignore = true;
      clearTimeout(handle);
    };
  }, [requestKey, past]);

  if (past) { return { description: past.description || '', ivr: past.ivr || '' }; }
  return (computed.key === requestKey && computed.value) || null;
}
