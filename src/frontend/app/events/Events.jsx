// React
import { useContext } from 'react';

// Redux
import { useSelector } from 'react-redux';

// Internal imports
import { AuthContext } from '../contexts';
import { selectAllEvents } from '../slices/events';
import EventList from './EventList';
import { getActiveEvents } from './listHelpers';

// The Active tab: published events in the user's service areas
export default function Events({ goToFunc, dispatch, map, openIds, onOpened, onClose }) {
  /* Hooks */
  // Contexts
  const { authContext } = useContext(AuthContext);

  // Selectors
  const events = useSelector(selectAllEvents);

  /* Rendering */
  // Main Component
  return (
    <EventList
      events={getActiveEvents(events, authContext.service_areas)}
      filtersKey="activeFilters"
      emptyText="There are no active events in your service areas."
      getCard={(event) => ({ canEdit: event.type !== 'CHAIN_UP' || authContext.is_superuser })}
      openIds={openIds}
      dispatch={dispatch}
      goToFunc={goToFunc}
      map={map}
      onOpened={onOpened}
      onClose={onClose} />
  );
}
