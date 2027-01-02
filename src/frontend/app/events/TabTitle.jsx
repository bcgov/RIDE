// React
import { use, useEffect, useRef, useState } from 'react';

// Redux
import { useSelector } from 'react-redux';

// Internal imports
import { AuthContext } from '../contexts';
import { selectAllEvents, selectEventsLoaded } from '../slices/events';
import { getActiveEvents, withTiming } from './listHelpers';

const ALERT_ICON = '/favicon-alert.ico';  // the page's icon with a red dot

// A flash goes off, on, off and on again, in ms from its start. Longer than five seconds would
// need a way to stop it (WCAG 2.2.2)
const FLASH_CHANGES = [1000, 2000, 3000, 4000];

const isMotionReduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function getTitle(page, approvalCount, overdueCount) {
  if (approvalCount) { return `${approvalCount} approval${approvalCount === 1 ? '' : 's'} required - ${page}`; }
  if (overdueCount) { return `${overdueCount} overdue - ${page}`; }
  return page;
}

// The timers are all set at the start. In a tab that has been hidden for a while, Chrome holds back
// a timer that repeats or sets the next one for up to a minute, which would leave the flash off.
// Returns a function that ends the flash
function startFlash(setIsOff) {
  const timers = FLASH_CHANGES.map((delay, i) => setTimeout(() => setIsOff(i % 2 === 0), delay));

  return () => {
    timers.forEach(clearTimeout);
    setIsOff(false);
  };
}

// The browser tab's title counts what needs the user: approvals, else overdue events. While
// there are approvals, the tab's icon has a red dot. When one comes in while the user is on
// another tab, both flash for a moment. Renders nothing.
// Props:
//   page: the page's own title
//   approvals: ids of the events that await the user's approval; the same array until they change
export default function TabTitle(props) {
  /* Setup */
  // Props
  const { page, approvals } = props;

  /* Hooks */
  // Contexts
  const { authContext } = use(AuthContext);

  // Refs
  const knownRef = useRef(null);  // the approvals as last seen, null until the events have loaded

  // States
  const [ flash, setFlash ] = useState(0);  // the number of flashes so far
  const [ isOff, setIsOff ] = useState(false);  // in a flash, the moments without count and dot

  // Selectors
  const loaded = useSelector(selectEventsLoaded);
  const overdueCount = useSelector((state) => {
    const now = new Date();
    return getActiveEvents(selectAllEvents(state), authContext.service_areas)
      .filter((event) => withTiming(event, now).delta < 0).length;
  });

  const title = isOff ? page : getTitle(page, approvals.length, overdueCount);
  const hasDot = !isOff && approvals.length > 0;

  // Effects
  useEffect(() => {
    document.title = title;

    return () => {
      // Leaving, the next page may have set its own title already
      if (document.title === title) { document.title = page; }
    };
  }, [title, page]);

  useEffect(() => {
    const link = hasDot && document.querySelector('link[rel="icon"]');
    if (!link) { return; }

    const plainIcon = link.getAttribute('href');
    link.setAttribute('href', ALERT_ICON);
    return () => link.setAttribute('href', plainIcon);
  }, [hasDot]);

  useEffect(() => {
    if (!loaded) { return; }

    const known = knownRef.current;
    knownRef.current = approvals;
    const hasNew = !!known && approvals.some((id) => !known.includes(id));
    if (hasNew && document.hidden && !isMotionReduced()) { setFlash((count) => count + 1); }
  }, [loaded, approvals]);

  useEffect(() => {
    if (!flash) { return; }

    const stop = startFlash(setIsOff);
    document.addEventListener('visibilitychange', stop);  // the user is back

    return () => {
      document.removeEventListener('visibilitychange', stop);
      stop();
    };
  }, [flash]);

  /* Rendering */
  return null;
}
