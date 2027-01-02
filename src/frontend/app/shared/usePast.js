import { useCallback, useSyncExternalStore } from 'react';

import { ONE_SECOND_MS } from '.';

const CHECK_EVERY = 10 * ONE_SECOND_MS;

// One timer for every component that waits for a time to pass
const listeners = new Set();
let timer = null;

function subscribe(listener) {
  listeners.add(listener);
  timer ??= setInterval(() => listeners.forEach((check) => check()), CHECK_EVERY);

  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/* Whether a date has passed, checked again every ten seconds, so the component
 * re-renders when it does. False without a date.
 */
export default function usePast(date) {
  const time = date ? new Date(date).getTime() : Number.NaN;
  const isPast = useCallback(() => Date.now() > time, [time]);

  return useSyncExternalStore(subscribe, isPast, () => false);
}
