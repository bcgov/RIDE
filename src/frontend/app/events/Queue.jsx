// React
import { useContext } from 'react';

// Redux
import { useSelector } from 'react-redux';

// Internal imports
import { AuthContext } from '../contexts';
import { memoizedPending } from '../slices/events';
import EventList from './EventList';

function getRequest(event) {
  if (event.status !== 'Active') { return 'Event clearing requested'; }
  return event.was_published ? 'Event update requested' : 'New event requested';
}

// The Awaiting approval tab: requests in the user's service areas
export default function Queue({ dispatch, goToFunc, map, openIds, onOpened, onClose }) {
  /* Hooks */
  // Contexts
  const { authContext } = useContext(AuthContext);

  // Selectors
  const pending = useSelector(memoizedPending);

  /* Rendering */
  const canReview = authContext.is_approver || authContext.is_superuser;

  // Main Component
  return (
    <EventList
      events={pending.filter((event) => authContext.service_areas?.includes(event.service_area))}
      filtersKey="queueFilters"
      emptyText="No events are awaiting approval in your service areas."
      getCard={(event) => ({ request: getRequest(event), canReview })}
      openIds={openIds}
      dispatch={dispatch}
      goToFunc={goToFunc}
      map={map}
      onOpened={onOpened}
      onClose={onClose} />
  );
}
