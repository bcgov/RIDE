// React
import { useContext, useEffect, useRef, useState } from 'react';

// External imports
import Skeleton from 'react-loading-skeleton';
import 'react-loading-skeleton/dist/skeleton.css';

// Internal imports
import { API_HOST } from '../../env';
import { get } from '../../shared/helpers';
import { TabContext } from '../../shared/Tabs';
import Version from './Version';

// Styling
import './History.scss';

// An event's versions, newest first.
// Props:
//   event: any version of it
//   dispatch: the event form's; picking a version then shows it in the preview.
//     Without it the versions can only be read
export default function History({ event, dispatch }) {
  /* Setup */
  const shownVersion = (event.preview || event).version;

  /* Hooks */
  const [history, setHistory] = useState(null);
  const [failed, setFailed] = useState(false);
  const listRef = useRef();

  // Closed tabs stay mounted; outside of tabs there's no tab to go by
  const currentTab = useContext(TabContext);
  const isOpen = !currentTab || currentTab === 'history';

  useEffect(() => {
    if (!isOpen) { return; }

    let ignore = false;
    if (listRef.current) { listRef.current.scrollTop = 0; }
    setFailed(false);
    get(`${API_HOST}/api/events/${event.id}/history`)
      .then((data) => { if (!ignore) { setHistory(data.reverse()); } })
      .catch(() => { if (!ignore) { setFailed(true); } });
    return () => { ignore = true; };
  }, [event.id, event.version, isOpen]);

  /* Handlers */
  const select = (version) => {
    dispatch({ type: 'set preview', value: version.version === event.version ? null : version });
  };

  /* Rendering */
  // Sub Components
  const className = `history ${dispatch ? 'history--panel' : ''}`;

  if (failed) {
    return <div className={className} role="alert">The history could not be loaded. Please try again.</div>;
  }

  if (!history) {
    return (
      <div className={className} aria-busy="true">
        <Skeleton height={100} count={3} borderRadius={8} />
      </div>
    );
  }

  // Main Component
  return (
    <ul className={className} aria-label="Versions" ref={listRef}>
      {history.map((version, i) => (
        <Version
          key={`${version.id}v${version.version}`}
          event={version}
          before={history[i + 1]}
          isSelected={!!dispatch && version.version === shownVersion}
          onSelect={dispatch && (() => select(version))} />
      ))}
    </ul>
  );
}
