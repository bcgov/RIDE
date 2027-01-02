// React
import { use } from 'react';

// Navigation
import { useNavigate } from 'react-router';

// Redux
import { useSelector } from 'react-redux';

// Internal imports
import { AuthContext } from '../contexts';
import { selectFeature } from '../components/Map/helpers';
import Spinner from '../components/shared/spinner';
import TruncatedText from '../components/shared/TruncatedText';
import { editsOnAvalanchePage } from '../shared/data/avalanche';
import { selectEventsLoaded } from '../slices/events';
import EventCard from './EventCard';
import EventFilters from './EventFilters';
import { filterEvents, isFiltering, useSavedFilters, withTiming } from './listHelpers';

// Styling
import './EventList.scss';

// Filters and cards of one of the event tabs.
// Props:
//   events: the tab's events, before filtering
//   filtersKey: where the filters are kept in the browser
//   emptyText: shown when the tab has no events
//   getCard: called with an event; returns { request, canEdit, canReview } for its card
//   openIds: the ids of the events in the previews or the form
//   dispatch, goToFunc, map: to open an event
//   onOpened: called once an event has been opened with the keyboard
//   onClose: called with an event to close its preview
export default function EventList(props) {
  /* Setup */
  // Props
  const { events, filtersKey, emptyText, getCard, openIds, dispatch, goToFunc, map, onOpened, onClose } = props;

  /* Hooks */
  // Contexts
  const { authContext } = use(AuthContext);

  // Navigation
  const navigate = useNavigate();

  // States
  const [ filters, setFilters ] = useSavedFilters(filtersKey);

  // Selectors
  const loaded = useSelector(selectEventsLoaded);

  /* Handlers */
  const open = (event, byKeyboard) => {
    goToFunc(event.location.start.coords);
    dispatch({ type: 'reset form', value: event, showPreview: true, showForm: false });
    selectFeature(map, map.get('events').getSource().get(event.id));
    if (byKeyboard) { onOpened(); }
  };

  const edit = (event) => {
    if (event.type === 'CHAIN_UP') {
      navigate('/chainups/');
      return;
    }

    if (editsOnAvalanchePage(event, authContext)) {
      navigate('/avalanche/', { state: { openId: event.id } });
      return;
    }

    dispatch({ type: 'reset form', value: event, showPreview: true, showForm: true });
    goToFunc(event.location.start.coords);
  };

  /* Rendering */
  const now = new Date();
  const chosen = [filters.type, filters.area, filters.road].filter(Boolean).map(({ label }) => label).join(', ');
  const displayed = filterEvents(events.map((event) => withTiming(event, now)), filters);

  // Main Component
  return (
    <div className="events-list">
      <div className="events-list-top">
        <EventFilters filters={filters} setFilters={setFilters} />

        <div className="events-list-count">
          <output>
            {loaded && `${displayed.length} item${displayed.length === 1 ? '' : 's'}`}
          </output>

          <TruncatedText>{chosen}</TruncatedText>
        </div>
      </div>

      <div className="events-list-body">
        {!loaded && <Spinner />}

        <ul className="events-list-cards">
          {displayed.map((event) => {
            const { request, canEdit, canReview } = getCard(event);
            return (
              <EventCard
                key={event.id}
                event={event}
                request={request}
                selected={openIds.includes(event.id)}
                onOpen={(byKeyboard) => open(event, byKeyboard)}
                onClose={() => onClose(event)}
                onEdit={canEdit ? () => edit(event) : undefined}
                onReview={canReview ? () => edit(event) : undefined} />
            );
          })}
        </ul>

        {loaded && displayed.length === 0 &&
          <p className="events-list-empty">
            {isFiltering(filters) && events.length > 0
              ? 'No events match the search and filtering criteria selected.'
              : emptyText}
          </p>
        }
      </div>
    </div>
  );
}
