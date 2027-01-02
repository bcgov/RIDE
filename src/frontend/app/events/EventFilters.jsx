// React
import { useRef } from 'react';

// Redux
import { useSelector } from 'react-redux';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faArrowUpArrowDown, faChevronDown, faMagnifyingGlass, faRoad, faSliders, faXmark
} from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { selectAllRoutes } from '../slices/routes';
import { selectAllServiceAreas } from '../slices/serviceAreas';
import { sortOptions } from './listHelpers';

// Styling
import './EventFilters.scss';

const typeOptions = [
  { value: null, label: 'All types' },
  { value: 'Incident', label: 'Incidents' },
  { value: 'Planned event', label: 'Planned events' },
  { value: 'ROAD_CONDITION', label: 'Road conditions' },
  { value: 'CHAIN_UP', label: 'Chain-ups' },
];

function AreaIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M10.9933 7.00752C10.9933 8.37761 9.16667 10.817 8.36667 11.8195C8.17333 12.0602 7.82 12.0602 7.62667 11.8195C6.82667 10.817 5 8.37761 5 7.00752C5 5.35004 6.34667 4 8 4C9.65333 4 11 5.35004 11 7.00752H10.9933ZM10.2467 7.00752C10.2467 5.76441 9.24 4.74854 7.99333 4.74854C6.74667 4.74854 5.74 5.75773 5.74 7.00752C5.74 7.20134 5.81333 7.50209 5.98 7.90309C6.14667 8.29073 6.38 8.71846 6.64667 9.15288C7.09333 9.87469 7.60667 10.5764 7.99333 11.071C8.38 10.5698 8.89333 9.87469 9.34 9.15288C9.60667 8.71846 9.84 8.29073 10.0067 7.90309C10.1733 7.50209 10.2467 7.20134 10.2467 7.00752ZM6.74667 7.00752C6.74667 6.55973 6.98667 6.14536 7.37333 5.92481C7.76 5.70426 8.23333 5.70426 8.62667 5.92481C9.02 6.14536 9.25333 6.55973 9.25333 7.00752C9.25333 7.45531 9.01333 7.86967 8.62667 8.09023C8.24 8.31078 7.76667 8.31078 7.37333 8.09023C6.98 7.86967 6.74667 7.45531 6.74667 7.00752ZM8.49333 7.00752C8.49333 6.7335 8.26667 6.50627 7.99333 6.50627C7.72 6.50627 7.49333 6.7335 7.49333 7.00752C7.49333 7.28154 7.72 7.50877 7.99333 7.50877C8.26667 7.50877 8.49333 7.28154 8.49333 7.00752Z" fill="currentColor"/>
      <path d="M3.14031 0H3.99491C4.30691 0 4.56465 0.257736 4.56465 0.569733C4.56465 0.881729 4.30691 1.13947 3.99491 1.13947H3.14031C2.03476 1.13947 1.13947 2.03476 1.13947 3.14031V3.99491C1.13947 4.30691 0.881729 4.56465 0.569733 4.56465C0.257736 4.56465 0 4.30691 0 3.99491V3.14031C0 1.40398 1.41077 0 3.14031 0ZM0.569733 5.71089C0.881729 5.71089 1.13947 5.96863 1.13947 6.28063V9.70581C1.13947 10.0178 0.881729 10.2755 0.569733 10.2755C0.257736 10.2755 0 10.0178 0 9.70581V6.28063C0 5.96863 0.257736 5.71089 0.569733 5.71089ZM1.14625 11.9983V12.8529C1.14625 13.9585 2.04154 14.8538 3.1471 14.8538H4.0017C4.31369 14.8538 4.57143 15.1115 4.57143 15.4235C4.57143 15.7355 4.31369 15.9932 4.0017 15.9932H3.1471C1.41077 15.9932 0.00678253 14.5892 0.00678253 12.8529V11.9983C0.00678253 11.6863 0.264519 11.4286 0.576515 11.4286C0.888512 11.4286 1.14625 11.6863 1.14625 11.9983ZM5.71768 0.569733C5.71768 0.257736 5.97541 0 6.28741 0H9.71937C10.0314 0 10.2891 0.257736 10.2891 0.569733C10.2891 0.881729 10.0314 1.13947 9.71937 1.13947H6.28741C5.97541 1.13947 5.71768 0.881729 5.71768 0.569733ZM6.28741 16C5.97541 16 5.71768 15.7423 5.71768 15.4303C5.71768 15.1183 5.97541 14.8605 6.28741 14.8605H9.71937C10.0314 14.8605 10.2891 15.1183 10.2891 15.4303C10.2891 15.7423 10.0314 16 9.71937 16H6.28741ZM15.4303 4.57143C15.1183 4.57143 14.8605 4.31369 14.8605 4.0017V3.1471C14.8605 2.04154 13.9652 1.14625 12.8597 1.14625H12.0051C11.6931 1.14625 11.4354 0.888512 11.4354 0.576515C11.4354 0.264519 11.6931 0.00678253 12.0051 0.00678253H12.8597C14.596 0.00678253 16 1.41077 16 3.1471V4.0017C16 4.31369 15.7423 4.57143 15.4303 4.57143ZM16 11.9983V12.8529C16 14.5892 14.5892 15.9932 12.8597 15.9932H12.0051C11.6931 15.9932 11.4354 15.7355 11.4354 15.4235C11.4354 15.1115 11.6931 14.8538 12.0051 14.8538H12.8597C13.9652 14.8538 14.8605 13.9585 14.8605 12.8529V11.9983C14.8605 11.6863 15.1183 11.4286 15.4303 11.4286C15.7423 11.4286 16 11.6863 16 11.9983ZM15.4303 5.71089C15.7423 5.71089 16 5.96863 16 6.28063V9.70581C16 10.0178 15.7423 10.2755 15.4303 10.2755C15.1183 10.2755 14.8605 10.0178 14.8605 9.70581V6.28063C14.8605 5.96863 15.1183 5.71089 15.4303 5.71089Z" fill="currentColor"/>
    </svg>
  );
}

// Outlined button that opens a list of options to choose one from. Its text doesn't
// change with a filter, so that nothing beside or under it moves; the list's count line
// names what is chosen. The control is an unseen native select over it, as custom lists
// don't work reliably with Windows Narrator (DBC22-6735).
// Props:
//   name: of the select, for screen readers
//   label: text on the button
//   icon: a Font Awesome icon definition, or an element
//   options: [{ value, label }]
//   value: the chosen option
//   active: marks a filter that hides events
//   className
//   onChange: called with the option chosen
function FilterMenu({ name, label, icon, options, value, active, className, onChange }) {
  // A saved choice can be missing from the options, such as a road while the roads load
  const shown = options.some((option) => option.value === value.value) ? options : [...options, value];

  return (
    <div className={`event-filter ${active ? 'active' : ''} ${className || ''}`}>
      {icon.iconName ? <FontAwesomeIcon icon={icon} aria-hidden="true" /> : icon}
      <span className="event-filter-label" aria-hidden="true">{label}</span>
      <FontAwesomeIcon icon={faChevronDown} className="event-filter-chevron" aria-hidden="true" />

      <select
        aria-label={name}
        value={value.value ?? ''}
        onChange={(e) => onChange(shown.find((option) => String(option.value ?? '') === e.target.value))}>
        {shown.map((option) => (
          <option key={option.value ?? ''} value={option.value ?? ''}>{option.label}</option>
        ))}
      </select>
    </div>
  );
}

// Filter, sort and search controls over a list of events.
// Props:
//   filters: { type, area, road, sort, search }; type, area and road are null for all
//   setFilters: called with the ones that change
export default function EventFilters(props) {
  /* Setup */
  // Props
  const { filters, setFilters } = props;
  const { type, area, road, sort, search } = filters;

  /* Hooks */
  // Refs
  const searchRef = useRef();

  // Selectors
  const serviceAreas = useSelector(selectAllServiceAreas);
  const roads = useSelector(selectAllRoutes);

  /* Helpers */
  // Areas and roads only offer the ones that go together
  const areaOptions = [
    { value: null, label: 'All service areas' },
    ...serviceAreas.filter((area) => !road || area.routes.includes(road.value)),
  ];

  const areaRoads = area && serviceAreas.find(({ id }) => id === area.value)?.routes;
  const roadOptions = [
    { value: null, label: 'All roads' },
    ...roads.filter((road) => !area || areaRoads?.includes(road.value)),
  ];

  const sortOption = sortOptions.find(({ value }) => value === sort.value) || sortOptions[0];

  // Only the value and label are saved
  const choose = (key) => ({ value, label }) => setFilters({ [key]: value ? { value, label } : null });

  /* Rendering */
  // Main Component
  return (
    <div className="event-filters">
      <div className="event-filters-menus">
        <FilterMenu
          name="Event type"
          label="Type"
          active={!!type}
          icon={faSliders}
          options={typeOptions}
          value={type || typeOptions[0]}
          onChange={choose('type')} />

        <FilterMenu
          name="Service area"
          label="Area"
          active={!!area}
          icon={<AreaIcon />}
          options={areaOptions}
          value={area || areaOptions[0]}
          onChange={choose('area')} />

        <FilterMenu
          name="Road"
          label="Road"
          active={!!road}
          icon={faRoad}
          options={roadOptions}
          value={road || roadOptions[0]}
          onChange={choose('road')} />

        <FilterMenu
          name="Sort by"
          label={sortOption.short || sortOption.label}
          className="event-filter-sort"
          icon={faArrowUpArrowDown}
          options={sortOptions}
          value={sortOption}
          onChange={choose('sort')} />
      </div>

      <div className="event-search">
        <input
          ref={searchRef}
          type="text"
          name="search"
          aria-label="Search events by ID, road, user, location or details"
          placeholder="Search"
          autoComplete="off"
          value={search}
          onChange={(e) => setFilters({ search: e.target.value })} />

        {search
          ? <button
              type="button"
              className="event-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setFilters({ search: '' });
                searchRef.current.focus();
              }}>
              <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
            </button>

          : <FontAwesomeIcon icon={faMagnifyingGlass} className="event-search-icon" aria-hidden="true" />
        }
      </div>
    </div>
  );
}
