import { useContext, useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'react-redux';
import { components } from 'react-select';
import AsyncSelect from 'react-select/async';
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";

import { faCity, faMagnifyingGlass, faXmark } from '@fortawesome/pro-regular-svg-icons';
import {
  faArchway,
  faRoad,
  faMapLocation,
  faSignHanging,
  faTrafficLightStop,
  faTree
} from '@fortawesome/duotone-regular-svg-icons';

import { DebuggingContext, MapContext } from '../../contexts';
import { createMap, getMotion, ll2g, pointerMove, selectFeature } from './helpers';
import { get } from '../../shared/helpers';

import { API_HOST, GEOCODER_CLIENT_ID, GEOCODER_HOST, ROUTABLE_LOCATIONS_HOST } from '../../env';

import { getIconAndStroke } from '../../events/icons';
import './map.scss';

// The keys that move through the suggestions
const NAVIGATION_KEYS = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End']);
// Keys that don't move the focus from a suggestion back to the search field: Tab leaves the
// list, and Narrator uses the others in its own commands
const PASSIVE_KEYS = new Set(['Tab', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Insert']);

// Each suggestion has the text it was found for. Until those for the text in the field are in,
// the list still has the earlier ones, which the keyboard then leaves alone
const isFor = (suggestion, text) => suggestion.query === text.trim();
const hasSuggestions = ({ options, inputValue }) => options.length > 0 && isFor(options[0], inputValue);

// react-select has the first suggestion focused as they load, before the user has moved to one
const SILENT_FOCUS = { onFocus: () => '' };

// Only expanded while there is a list, and only pointing at a suggestion once the user moves
// through them: the first keeps its id as the user types on, so a new one would go unheard
const Input = (props) => {
  const { menuIsOpen, options, isNavigating, onFieldClick } = props.selectProps;
  const expanded = menuIsOpen && hasSuggestions(props.selectProps);

  return (
    <components.Input
      {...props}
      isHidden={false}
      onClick={onFieldClick}
      aria-haspopup="listbox"
      aria-expanded={expanded}
      aria-controls={expanded ? props['aria-controls'] : undefined}
      aria-activedescendant={expanded && isNavigating ? props['aria-activedescendant'] : undefined}
      aria-describedby={undefined}  // refers to the placeholder, which isn't rendered once there's text
      onBlur={(e) => {
        // Narrator's scan mode takes the focus from the field while moving through the
        // suggestions, so an open list is closed by closeSearch instead
        if (!menuIsOpen || !options.length) { props.onBlur(e); }
      }}
    />
  );
};

// Browsers add a scrollable list to the tab order unless it has a tabindex
const MenuList = (props) => <components.MenuList {...props} innerProps={{ ...props.innerProps, tabIndex: -1 }} />;

const DropdownIndicator = (props) => {
  // An event found by its number leaves nothing in the field to clear
  const { inputValue, value } = props.selectProps;
  const showClear = inputValue || (value && value.source !== 'tickets');
  const innerProps = showClear
    ? {
        ...props.innerProps,
        onMouseDown: (e) => {
          e.preventDefault();
          e.stopPropagation();
          props.selectProps.onClearAll?.();
        },
        onTouchEnd: (e) => {
          e.preventDefault();
          e.stopPropagation();
          props.selectProps.onClearAll?.();
        },
      }
    : props.innerProps;

  return (
    <components.DropdownIndicator {...props} innerProps={innerProps}>
      { showClear
        ? <FontAwesomeIcon className="geosearch-clear" icon={faXmark} />
        : <FontAwesomeIcon icon={faMagnifyingGlass} />
      }
    </components.DropdownIndicator>
  );
};

const OPTION_ICON = {
  landmarks: {
    A1: <FontAwesomeIcon icon={faRoad} />,
    A2: <FontAwesomeIcon icon={faRoad} />,
    A3: <FontAwesomeIcon icon={faRoad} />,
    A5: <FontAwesomeIcon icon={faRoad} />,
    A8: <FontAwesomeIcon icon={faRoad} />,
    B3: <FontAwesomeIcon icon={faRoad} />,
    B4: <FontAwesomeIcon icon={faRoad} />,
    D1: <FontAwesomeIcon icon={faArchway} />,
    G6: <FontAwesomeIcon icon={faRoad} />,
    R1: <FontAwesomeIcon icon={faTree} />,
    R2: <FontAwesomeIcon icon={faTree} />,
    S4: <FontAwesomeIcon icon={faSignHanging} />,
    Y1: <FontAwesomeIcon icon={faMapLocation} />,
    Y3: <FontAwesomeIcon icon={faMapLocation} />,
    Y4: <FontAwesomeIcon icon={faMapLocation} />,
  },
  crossroad: <FontAwesomeIcon icon={faTrafficLightStop} />,
  geocoder: {
    street: <FontAwesomeIcon icon={faRoad} />,
    default: <FontAwesomeIcon icon={faCity} />
  },
  routable: <FontAwesomeIcon icon={faArchway} />,
}


function getIcon(data) {
  if (data.source === 'landmarks') {
    return OPTION_ICON['landmarks'][data.type]
  } else if (data.source === 'geocoder') {
    const sub = data.matchPrecision === 'STREET' ? 'street' : 'default';
    return OPTION_ICON['geocoder'][sub];
  } else if (data.source === 'tickets') {
    return data.icon;
  }
  return OPTION_ICON[data.source];
}

const CustomOption = ({ data, label, innerProps, innerRef, isFocused, selectProps }) => {
  const isActive = isFocused && selectProps.isNavigating && isFor(data, selectProps.inputValue);

  return (
    <div
      {...innerProps}
      onFocus={() => selectProps.onOptionFocus(data)}
      ref={innerRef}
      className={`option ${isActive ? 'active' : ''}`}
      aria-selected={isActive}
    >
      <div className='option-icon'>{getIcon(data)}</div>
      <div className='option-label'>{label}</div>
    </div>
  );
}

async function getCrossroads(road) {
  return get(`${API_HOST}/api/crossroads`, {
    road
  }).then((data) => data.map((crossroad) => ({
    value: crossroad.name,
    label: `${crossroad.name} on ${crossroad.route}`,
    location: crossroad.geometry.coordinates,
    source: 'crossroad',
  })));
}

async function getLandmarks(address) {
  return get(`${API_HOST}/api/landmarks`, {
    address
  }).then((data) => data.map((landmark) => ({
    value: landmark.description,
    label: landmark.description,
    location: landmark.geometry.coordinates,
    source: 'landmarks',
    type: landmark.landmark_type
  })));
}

async function getGeocoderLocations(addressInput) {
  return get(`${GEOCODER_HOST}/addresses.json`, {
      minScore: 65,
      maxResults: 7,
      echo: 'false',
      brief: true,
      autoComplete: true,
      addressString: addressInput,
      exactSpelling: false,
      locationDescriptor: 'routingPoint',
      fuzzyMatch: true,
    }, {
      'apiKey': `${GEOCODER_CLIENT_ID}`,
    }
  ).then(data => {
    return data.features.map((feature) => ({
    value: feature.properties.fullAddress,
    label: feature.properties.fullAddress,
    location: feature.geometry.coordinates,
    source: 'geocoder',
    matchPrecision: feature.properties.matchPrecision,
  }))});
}

function escapeCqlString(value) {
  return String(value).replace(/'/g, "''");
}

function sanitizeForILikePrefix(value) {
  return String(value).replace(/%/g, "").replace(/_/g, "");
}

export function getRoutableLocations(addressInput) {
  // escape CQL string and sanitize for ILike prefix
  const literal = escapeCqlString(sanitizeForILikePrefix(addressInput));
  return get(
    `${ROUTABLE_LOCATIONS_HOST}public/ows`,
    {
      service: "WFS",
      version: "1.0.0",
      request: "GetFeature",
      typeName: "public:routable-locations",
      outputFormat: "application/json",
      maxFeatures: 5,
      cql_filter: `authority='DriveBC' and name ilike '%${literal}%'`,
    },
    {},
    false,
  ).then((data) => data.features.map((feature) => ({
    value: feature.properties.name,
    label: feature.properties.name,
    location: feature.geometry.coordinates,
    source: 'routable',
  })));
}

// An event's number as people have it: "100094", "DBC-100094", or with its version as on its card
const EVENT_NUMBER = /^(?:[a-z]+-)?(\d{6,})(?: v\d+)?$/i;

// The suggestions for a text, and whether one of the lookups failed: { found, failed }
async function getLocations(addressInput, store) {
  if (addressInput.length < 3) { return { found: [] }; }

  const number = EVENT_NUMBER.exec(addressInput)?.[1];
  if (number) {
    const state = store.getState();
    const id = state.events.byId[number]
    const event = state.events.entities[id];

    if (event) {
      const [icon] = getIconAndStroke(event, 'active');

      return { found: [{
        value: event.id,
        label: event.id,
        location: event.location.start.coords,
        source: 'tickets',
        icon: <img src={icon} alt="" />,
      }] };
    }
    return { found: [] };
  }

  const geocoderPromise = getGeocoderLocations(addressInput);
  const routablePromise = getRoutableLocations(addressInput);
  const landmarksPromise = getLandmarks(addressInput);
  const crossroadsPromise = getCrossroads(addressInput);

  // One that fails doesn't take the others with it
  const answers = await Promise.allSettled([geocoderPromise, routablePromise, landmarksPromise, crossroadsPromise]);
  const found = answers.flatMap(({ value }) => value || []);
  found.sort((a, b) => a.value < b.value ? -1 : 1);
  return { found, failed: answers.some(({ status }) => status === 'rejected') };
}


export default function Map({ children, event, clickHandler, dispatch, hideSearch = false }) {

  let creatingMap = false;

  const elementRef = useRef();
  const searchRef = useRef();
  const searchBoxRef = useRef();
  const searchCountRef = useRef(0);
  const choseByTouchRef = useRef(false);
  const eventRef = useRef();
  eventRef.current = event;

  const store = useStore();

  const { map, setMap } = useContext(MapContext);
  const debuggingIsOn = useContext(DebuggingContext);
  const [ base, setBase ] = useState('vector')
  const [ searchInput, setSearchInput ] = useState('');
  const [ isNavigating, setIsNavigating ] = useState(false);  // through the suggestions, by key or screen reader
  const [ failedSearch, setFailedSearch ] = useState();  // the text of one with a failed lookup

  const click = useCallback((e) => {
    clickHandler(e, eventRef.current);
  }, [event]);

  useEffect(() => {
    if (creatingMap) { return; }  // only once
    creatingMap = true;

    const map = createMap();
    map.setTarget(elementRef.current);
    map.on('click', click);
    map.on('pointermove', pointerMove);
    map.on('propertychange', (e) => {
      if (e.key !== 'base') { return; }
      if (e.target.get('base') === 'vector') {
        map.get('vector').set('visible', true);
        map.get('aerial').set('visible', false);
        map.get('roads').set('visible', false);
      } else {
        map.get('vector').set('visible', false);
        map.get('aerial').set('visible', true);
        map.get('roads').set('visible', true);
      }
    });
    setMap(map);
  }, []);
  globalThis.map = map;

  const closeSearch = () => {
    // react-select returns the focus to the field if it's still in the list
    if (searchBoxRef.current.contains(document.activeElement)) { document.activeElement.blur(); }
    searchRef.current.onInputBlur();
  };

  // Closes the suggestions when the user goes elsewhere on the page. Losing the focus isn't
  // enough to tell: in scan mode Narrator can leave nothing focused
  useEffect(() => {
    const isOpen = () => searchRef.current?.props.menuIsOpen;
    const leave = (e) => {
      if (isOpen() && !searchBoxRef.current.contains(e.target)) { closeSearch(); }
    };
    const escape = (e) => {
      // react-select handles the key when the focus is in the field or the list
      if (e.key === 'Escape' && isOpen() && document.activeElement === document.body) {
        searchRef.current.focus();
        searchRef.current.onMenuClose();
      }
    };
    // Continues from the field when a key is pressed on a suggestion. This has to run before
    // the map's own handler, which pans the map on arrow keys
    const searchBox = searchBoxRef.current;
    const returnToField = (e) => {
      const field = searchRef.current.inputRef;
      if (e.target === field || PASSIVE_KEYS.has(e.key)) { return; }

      e.stopPropagation();
      field.focus();
      if (NAVIGATION_KEYS.has(e.key) || ['Enter', ' ', 'Escape'].includes(e.key)) {
        e.preventDefault();
        const key = e.key === ' ' ? 'Enter' : e.key;
        field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      }
    };

    searchBox?.addEventListener('keydown', returnToField);
    document.addEventListener('pointerdown', leave, true);
    document.addEventListener('focusin', leave);
    document.addEventListener('keydown', escape);
    return () => {
      searchBox?.removeEventListener('keydown', returnToField);
      document.removeEventListener('pointerdown', leave, true);
      document.removeEventListener('focusin', leave);
      document.removeEventListener('keydown', escape);
    };
  }, []);

  const otherBase = base === 'vector' ? 'aerial' : 'vector';

  if (map) {
    map.get('debug').setVisible(debuggingIsOn);
  }

  const loadSuggestions = async (input) => {
    const query = input.trim();
    const search = ++searchCountRef.current;
    const { found, failed } = await getLocations(query, store);
    if (search === searchCountRef.current) {
      setFailedSearch(failed ? query : undefined);
      // New results replace the highlighted suggestion, so Enter shouldn't choose one until the
      // user moves again
      setIsNavigating(false);
    }
    return found.map((suggestion) => ({ ...suggestion, query }));
  };

  // The suggestions go as their list closes, so for the same text they are looked up again.
  // Also while the list is open with nothing but the message that they could not be
  const hasFailed = !!failedSearch && failedSearch === searchInput.trim();
  const reopenSearch = () => {
    const { menuIsOpen, onInputChange, onMenuOpen } = searchRef.current.props;
    if ((menuIsOpen && !hasFailed) || !searchInput.trim()) { return; }
    onInputChange(searchInput, { action: 'input-change', prevInputValue: searchInput });
    onMenuOpen();
  };

  // A key pressed before the user has moved to a suggestion
  const startNavigating = (e) => {
    // Enter chooses nothing until then
    if (e.key === 'Enter') { e.preventDefault(); }
    if (!searchRef.current.props.menuIsOpen || !NAVIGATION_KEYS.has(e.key)) { return; }

    setIsNavigating(true);
    // react-select already has the first suggestion focused, so stay on it
    if (e.key === 'ArrowDown') { e.preventDefault(); }
  };

  const getSearchMessage = ({ inputValue }) => {
    if (inputValue.trim().length < 3) { return null; }
    return failedSearch === inputValue.trim() ? 'Places could not be looked up. Try again.' : 'No matches';
  };

  return (
    <div ref={elementRef} className="map-container">
      { !hideSearch && <div
        className="geosearch"
        ref={searchBoxRef}
        onPointerDown={(e) => { choseByTouchRef.current = e.pointerType === 'touch'; }}
      >
        <AsyncSelect
          ref={searchRef}
          inputValue={searchInput}
          controlShouldRenderValue={false}
          isNavigating={isNavigating}
          ariaLiveMessages={isNavigating ? undefined : SILENT_FOCUS}
          onOptionFocus={(option) => {
            // A screen reader moved the focus to a suggestion, so highlight that one
            const select = searchRef.current;
            select.setState({ focusedOption: option, focusedOptionId: select.getFocusedOptionId(option) });
            setIsNavigating(true);
          }}
          onFieldClick={() => {
            // Not for a place that was just chosen, whose name the field has
            if (searchRef.current.props.value?.label !== searchInput) { reopenSearch(); }
          }}
          onKeyDown={(e) => {
            choseByTouchRef.current = false;
            const { menuIsOpen, options } = searchRef.current.props;
            const isArrow = ['ArrowDown', 'ArrowUp'].includes(e.key);
            if (hasSuggestions(searchRef.current.props)) {
              if (!isNavigating) { startNavigating(e); }
            } else if (menuIsOpen && options.length && (e.key === 'Enter' || NAVIGATION_KEYS.has(e.key))) {
              e.preventDefault();  // these are for the text before
            } else if (isArrow ? !menuIsOpen || hasFailed : e.key === 'Enter' && menuIsOpen && hasFailed) {
              e.preventDefault();
              reopenSearch();
            }
          }}
          onInputChange={(newValue, { action }) => {
            setIsNavigating(false);
            if (action === 'input-change') { setSearchInput(newValue); }
          }}
          blurInputOnSelect={false}  // see onChange
          loadOptions={loadSuggestions}
          placeholder="Search"
          aria-label="Search location"
          classNamePrefix="geosearch"
          openMenuOnFocus={false}
          openMenuOnClick={false}
          tabSelectsValue={false}
          noOptionsMessage={getSearchMessage}
          components={{
            IndicatorSeparator: () => null,
            DropdownIndicator,
            ClearIndicator: () => null,
            Input,
            MenuList,
            Option: CustomOption,
          }}
          styles={{
            input: (base) => ({
              ...base,
              gridTemplateColumns: '0 1fr',
            }),
          }}
          onClearAll={() => {
            setSearchInput('');
            searchRef.current?.clearValue();
            // Its list goes too, and a search still under way
            const { onInputChange, onMenuClose } = searchRef.current.props;
            onInputChange('', { action: 'menu-close', prevInputValue: searchInput });
            onMenuClose();
            map.location.getGeometry().setCoordinates([]);
          }}
          onChange={(e, actionMeta) => {
            if (actionMeta?.action === 'clear') {
              setSearchInput('');
              map.location.getGeometry().setCoordinates([]);
              return;
            }
            if (e?.location) {
              // Stay in the field, except after a tap, to hide the on-screen keyboard
              if (choseByTouchRef.current) {
                closeSearch();
              } else {
                searchRef.current.focus();
              }

              const coordinate = ll2g(e.location);
              map.getView().animate({ center: coordinate, duration: getMotion(500), zoom: 12 });
              if (e.source !== 'tickets') {
                map.location.getGeometry().setCoordinates(coordinate);
                setSearchInput(e.label);
              } else {
                map.location.getGeometry().setCoordinates([]);  // of an earlier search
                const { showForm, showHistory } = eventRef.current;
                if (!showForm && !showHistory) {
                  const feature = map.get('events').getSource().get(e.label);
                  selectFeature(map, feature);
                  dispatch({ type: 'reset form', value: feature.get('raw'), showPreview: true, showForm: false, fromMap: true });
                }
                setSearchInput('');
              }
            }
          }}
        />
      </div> }
      <button
        type="button"
        className="toggle"
        onClick={() => {
          map.set('base', otherBase);
          setBase(otherBase);
        }}
      ><img src={`/images/${otherBase}.png`} alt={`Switch to ${otherBase} map`} /></button>
      {children}
    </div>
  );
}
