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
import { createMap, ll2g, pointerMove } from './helpers';
import { get } from '../../shared/helpers';

import { API_HOST, GEOCODER_CLIENT_ID, GEOCODER_HOST, ROUTABLE_LOCATIONS_HOST } from '../../env';

import { getIconAndStroke } from '../../events/icons';
import { selectFeature } from './helpers';
import './map.scss';

// The keys that move through the suggestions
const NAVIGATION_KEYS = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End']);

// Enter takes the first suggestion until another is chosen, so it is read out as they load.
// From then on react-select says where the user is
const FIRST_SUGGESTION = {
  onFocus: ({ focused, label, options }) => (
    `${label}, ${options.indexOf(focused) + 1} of ${options.length}, press Enter to select.`
  ),
};

// Only expanded while there is a list, and only pointing at a suggestion once the keys move
// through them: the first keeps its id as the user types on, so a new one would go unheard
const Input = (props) => {
  const { menuIsOpen, options, isNavigating } = props.selectProps;
  const expanded = menuIsOpen && options.length > 0;

  return (
    <components.Input
      {...props}
      isHidden={false}
      aria-haspopup="listbox"
      aria-expanded={expanded}
      aria-controls={expanded ? props['aria-controls'] : undefined}
      aria-activedescendant={expanded && isNavigating ? props['aria-activedescendant'] : undefined}
    />
  );
};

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
  const isActive = isFocused && selectProps.isNavigating;

  return (
    <div
      {...innerProps}
      ref={innerRef}
      className={`option ${isFocused ? 'focused' : ''} ${isActive ? 'active' : ''}`}
      aria-selected={isFocused}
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

async function getLocations(addressInput, store) {
  addressInput = addressInput.trim();
  if (addressInput.length < 3) { return ; }
  if (Number(addressInput) && addressInput.length > 5) {
    const state = store.getState();
    const id = state.events.byId[addressInput]
    const event = state.events.entities[id];

    if (event) {
      const [icon] = getIconAndStroke(event, 'active');

      return [{
        value: event.id,
        label: event.id,
        location: event.location.start.coords,
        source: 'tickets',
        icon: <img src={icon} alt="" />,
      }];
    }
    return [];
  }

  const geocoderPromise = getGeocoderLocations(addressInput);
  const routablePromise = getRoutableLocations(addressInput);
  const landmarksPromise = getLandmarks(addressInput);
  const crossroadsPromise = getCrossroads(addressInput);

  return Promise.all([
    geocoderPromise, routablePromise, landmarksPromise, crossroadsPromise
  ]).then(
    ([geocoderResults, routableResults, landmarkResults, crossroadResults]) => {
      const results = [
        ...geocoderResults,
        ...routableResults,
        ...landmarkResults,
        ...crossroadResults,
      ];
      results.sort((a, b) => a.value < b.value ? -1 : 1);
      return results;
    }
  );
}


export default function Map({ children, event, clickHandler, dispatch, hideSearch = false }) {

  let creatingMap = false;

  const elementRef = useRef();
  const searchRef = useRef();
  const eventRef = useRef();
  eventRef.current = event;

  const store = useStore();

  const { map, setMap } = useContext(MapContext);
  const debuggingIsOn = useContext(DebuggingContext);
  const [ base, setBase ] = useState('vector')
  const [ searchInput, setSearchInput ] = useState('');
  const [ isNavigating, setIsNavigating ] = useState(false);  // through the suggestions, by key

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

  const otherBase = base === 'vector' ? 'aerial' : 'vector';

  if (map) {
    map.get('debug').setVisible(debuggingIsOn);
  }

  return (
    <div ref={elementRef} className="map-container">
      { !hideSearch && <div className="geosearch">
        <AsyncSelect
          ref={searchRef}
          inputValue={searchInput}
          controlShouldRenderValue={false}
          isNavigating={isNavigating}
          ariaLiveMessages={isNavigating ? undefined : FIRST_SUGGESTION}
          onKeyDown={(e) => {
            const { menuIsOpen, options } = searchRef.current.props;
            if (options.length) {
              if (NAVIGATION_KEYS.has(e.key)) { setIsNavigating(true); }
            } else if (!menuIsOpen && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
              e.preventDefault();  // nothing to open, not even to say that nothing matches
            }
          }}
          onInputChange={(newValue, { action }) => {
            setIsNavigating(false);
            if (action === 'input-change') { setSearchInput(newValue); }
          }}
          loadOptions={(input) => getLocations(input, store)}
          placeholder="Search"
          aria-label="Search location"
          classNamePrefix="geosearch"
          openMenuOnFocus={false}
          openMenuOnClick={false}
          tabSelectsValue={false}
          noOptionsMessage={(e) => e.inputValue && e.inputValue.length > 2 ? 'No matches' : null }
          components={{
            IndicatorSeparator: () => null,
            DropdownIndicator,
            ClearIndicator: () => null,
            Input,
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
            map.location.getGeometry().setCoordinates([]);
          }}
          onChange={(e, actionMeta) => {
            if (actionMeta?.action === 'clear') {
              setSearchInput('');
              map.location.getGeometry().setCoordinates([]);
              return;
            }
            if (e?.location) {
              const coordinate = ll2g(e.location);
              map.getView().animate({ center: coordinate, duration: 500, zoom: 12 });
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
