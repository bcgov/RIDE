// React
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// Navigation
import { useNavigate } from 'react-router';
import { useDispatch, useSelector } from 'react-redux';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCirclePlus, faPencil, faTrashCan } from '@fortawesome/pro-regular-svg-icons';
import { faChevronRight } from '@fortawesome/pro-solid-svg-icons';

// OpenLayers
import Overlay from 'ol/Overlay';
import { buffer, createEmpty, extend, getCenter, getWidth } from 'ol/extent';
import { LineString, Point } from 'ol/geom';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';

// Internal imports
import Map from '../components/Map';
import RoadDataPanel from '../components/Map/RoadDataPanel';
import { SetupAvalancheAreasLayer, SetupChainUpsLayer, SetupSegmentsLayer } from '../components/Map/layers';
import { chainupFeature } from '../components/Map/layers/SetupChainUps';
import { AlertContext, AuthContext, MapContext } from '../contexts';
import { Drag, featuresAtPixel, getMotion, ll2g, selectFeature } from '../components/Map/helpers.js';
import RideFeature from '../components/Map/feature.js';
import useRoadData from '../components/Map/useRoadData';
import useSteadyMap from '../components/Map/useSteadyMap';
import ContextMenu from '../events/ContextMenu';
import AvalancheAreaForm from './AvalancheAreaForm';
import EditChainUp, { areaAt, areaLabel, DIRECTIONS, roadLabel, useChainUpPin } from './EditChainUp';
import Filters from './Filters';
import {
  DELETED_MESSAGE, LOCKED_MESSAGE, MIDPOINT_TOLERANCE_METRES, MOVED_AREA_MESSAGE,
  distanceFromRoute, getReferences, getRoadName, isLookingUp, isMidpoint, midpointMessage, orderPoints,
  withoutToast,
} from './helpers';
import MapCallout, { AreaMarker, placeCallout } from './MapCallout';
import editorReducer, { getInitialEditor } from './reducer';
import { deleteChainUp, getChainUpEvents, getChainUps, restoreChainUp } from '../shared/data/chainups';
import { NotFoundError } from '../shared/helpers';
import {
  addOrUpdateAvalancheArea, fetchAvalancheArea, refreshAvalancheAreas, selectAllAvalancheAreas,
} from '../slices/avalancheAreas';
import { selectAllDistricts, selectDistrictById } from '../slices/districts';
import { selectAllServiceAreaBoundaries } from '../slices/serviceAreaBoundaries';
import { getServiceAreas } from '../shared/data/organizations';
import { getRoutes } from '../shared/data/segments';
import ConfirmDialog from '../components/shared/ConfirmDialog';
import SlidePanel from '../components/shared/SlidePanel';

// Styling
import './home.scss';

const LAYERS = [
  { value: 'avalanche', label: 'Avalanche areas' },
  { value: 'chainups', label: 'Chain-ups' },
  { value: 'segments', label: 'Road segments' },
];

// Earlier versions saved the label, such as 'Avalanche Areas'
function getStoredLayer() {
  const stored = String(JSON.parse(localStorage.getItem('mapsetupLayer'))).toLowerCase();
  return LAYERS.find(({ value, label }) => value === stored || label.toLowerCase() === stored)?.value || 'avalanche';
}

// The closest a new or edited avalanche area is fitted, in map units per pixel, and the most
// space kept around it, in pixels
const FIT_MIN_RESOLUTION = 19.1;
const FIT_PADDING = 90;
const PIN_RADIUS = 17; // at its largest

// A marker of avalanche areas zooms the map to this, in map units per pixel: no further out
// for one area, so its line shows, and no further in for several
const MARKER_ZOOM_RESOLUTION = 156543.03392804097 / 2 ** 10.5;

// The space kept around the areas it zooms to, in pixels, and around several, in map units
const MARKER_ZOOM_PADDING = 80;
const MARKER_ZOOM_BUFFER = 3000;

// Half the width of an avalanche area's line, and the radius of the dots at its ends
const AREA_LINE = 6;

// How the callout of an avalanche area is placed: beside its line, clear of the rest of it
const getAreaPlacement = (map, feature) => ({
  marker: [-AREA_LINE, -AREA_LINE, AREA_LINE, AREA_LINE],
  getAvoided: () => {
    const line = feature.getGeometry().getCoordinates().map((coordinate) => map.getPixelFromCoordinate(coordinate));
    return { lines: [line], points: [line[0], line.at(-1)].map(([x, y]) => [x, y, AREA_LINE]) };
  },
});

// The fields kept of a reference location, with the point of an avalanche area
const REFERENCE_FIELDS = ['id', 'phrase', 'source', 'coords', 'distance', 'direction', 'class', 'km_post'];

// A point of an avalanche area as it is saved: its location without the lookups used while
// editing, but with its nearest reference locations, for the card of its pin
function getSavedPoint(point) {
  const {
    candidates, pending, nearbyPending, nearbyError, search, searched, retrieved, // eslint-disable-line no-unused-vars
    ...location
  } = point.location;

  const nearby = getReferences(point.location).map((reference) => Object.fromEntries(
    REFERENCE_FIELDS.filter((field) => reference[field] !== undefined).map((field) => [field, reference[field]])
  ));

  return {
    id: point.id,
    name: point.name.trim(),
    description: point.description.trim(),
    location: { ...location, nearby },
  };
}

// The first message in an error response of the API, such as { points: ['...'] }
function getFirstMessage(data) {
  if (!data) { return null; }
  if (typeof data === 'string') { return data; }
  if (Array.isArray(data)) { return getFirstMessage(data[0]); }
  if (typeof data === 'object') { return getFirstMessage(Object.values(data)[0]); }
  return null;
}

export function meta() {
  return [
    { title: 'RIDE Map settings' },
  ];
}

export default function Home() {
  const navigate = useNavigate();
  const storeDispatch = useDispatch();
  const { authContext } = useContext(AuthContext);
  const { setAlertContext } = useContext(AlertContext);
  const [ map, setMap ] = useState(null);

  const [ serviceAreas, setServiceAreas ] = useState([]);
  const [ routes, setRoutes ] = useState([]);
  const [ activeChainups, setActiveChainups ] = useState(new Set());

  // the map's one callout, and the feature clicked
  const [ callout, setCallout ] = useState(null);
  const [ selected, setSelected ] = useState(null); // { feature, coordinate }

  // right-click menu and edit panel
  const [ contextMenu, setContextMenu ] = useState([]);
  const [ editing, setEditing ] = useState(null);
  const [ deleting, setDeleting ] = useState(null);
  const [ creating, setCreating ] = useState(null); // { feature: draft pin, panel: bool }
  const menuRef = useRef();
  const filtersRef = useRef();

  // the avalanche area being created or edited
  const [ editor, dispatch ] = useReducer(editorReducer, getInitialEditor());
  const [ saving, setSaving ] = useState(false);
  const avalancheAreas = useSelector(selectAllAvalancheAreas);
  const districts = useSelector(selectAllDistricts);
  const serviceAreaBoundaries = useSelector(selectAllServiceAreaBoundaries);

  // the panel is open, or on its way out
  const busy = !!(editing || creating?.panel || editor.mode === 'open');
  const busyRef = useRef(false);
  const closingRef = useRef(false);
  if (busyRef.current !== busy) { closingRef.current = !busy; }

  // map handlers are bound once; read current values through refs
  busyRef.current = busy;
  const activeRef = useRef();
  activeRef.current = activeChainups;
  const creatingRef = useRef();
  creatingRef.current = creating;
  const editorRef = useRef();
  editorRef.current = editor;

  // on the first visit the map moves to show every avalanche area
  const [ isFirstVisit ] = useState(() => localStorage.getItem('mapsetupVisited') === null);
  const showAllRef = useRef(isFirstVisit);
  const endFirstVisit = () => {
    showAllRef.current = false;
    localStorage.setItem('mapsetupVisited', 'true');
  };

  const [ selectedLayer, setSelectedLayer ] = useState(getStoredLayer);
  const [ selectedRoute, setSelectedRoute ] = useState(JSON.parse(localStorage.getItem('mapsetupRoute')) || 'All roads');
  const [ selectedArea, setSelectedArea ] = useState(JSON.parse(localStorage.getItem('mapsetupArea')) || 'All service areas');
  localStorage.setItem('mapsetupLayer', JSON.stringify(selectedLayer));
  localStorage.setItem('mapsetupRoute', JSON.stringify(selectedRoute));
  localStorage.setItem('mapsetupArea', JSON.stringify(selectedArea));
  const layerRef = useRef();
  layerRef.current = selectedLayer;

  useEffect(() => {
    if (!authContext?.loginStateKnown) { return; }

    if (!authContext.username) {
      navigate('/', { replace: true });

    } else if (!authContext.is_superuser || !authContext.enable_map_setup) {
      navigate('/events/', { replace: true });
    }
  }, [authContext]);

  useEffect(() => {
    getServiceAreas().then(setServiceAreas);
    getRoutes().then(setRoutes);
    getChainUpEvents().then((events) => setActiveChainups(
      new Set(events.filter((e) => e.status === 'Active').map((e) => e.chainup))
    ));
  }, []);

  // only once the page is the user's, so no toast for someone being sent away
  const isAllowed = !!(authContext?.username && authContext.is_superuser && authContext.enable_map_setup);
  useEffect(() => {
    if (!isAllowed) { return; }

    storeDispatch(refreshAvalancheAreas()).then((result) => {
      // not when skipped because a refresh is already running
      if (result.error && !result.meta.condition) {
        setAlertContext({ message: 'Avalanche areas could not be loaded' });
      }
    });
  }, [isAllowed, storeDispatch, setAlertContext]);

  // the callout of the draft pin, or of the chain-up being edited
  const pinFeature = editing || creating?.feature || null;
  const pin = useChainUpPin(map, callout, pinFeature);

  // of debug mode
  const { roadData, showRoadData, closeRoadData } = useRoadData(map);
  const roadDataRef = useRef();
  roadDataRef.current = roadData;
  const editorStateRef = useRef();
  editorStateRef.current = { type: selectedLayer, editing, creating, pin, avalancheArea: editor };

  const { onOpened } = useSteadyMap(map, busy, () => pinFeature?.getGeometry().getCoordinates());

  // highlights the feature and points the callout at it; null clears both
  const select = (map, feature, coordinate) => {
    selectFeature(map, feature);
    setSelected(feature && { feature, coordinate: feature.getGeometry().getClosestPoint(coordinate) });
  };

  // the callout of an avalanche area keeps clear of its line
  const placementRef = useRef();
  placementRef.current = selected?.feature.get('avalancheArea') && getAreaPlacement(map, selected.feature);

  // the callout of a click goes and its feature stays selected; an editor's only moves with its pin
  const hideCallout = (overlay) => {
    if (!busyRef.current && !creatingRef.current) { overlay.setPosition(undefined); }
  };

  // the menu's own ways to close: Escape, a press outside it or a map move
  const closeContextMenu = useCallback(() => {
    setContextMenu([]);

    // an unconfirmed draft pin goes with its menu
    if (creatingRef.current && !creatingRef.current.panel) {
      map.get('draft').getSource().clear();
      setCreating(null);
    }
  }, [map]);

  useEffect(() => {
    if (!map) { return; }

    const overlay = new Overlay({
      element: document.createElement('div'),
      stopEvent: true, // clicks inside the callout don't reach the map, so it stays open
    });
    const card = overlay.getElement();
    card.className = 'mapsetup-callout';
    // a right-click on the card, to copy its text, is not one on the map
    const keepOffMap = (e) => e.stopPropagation();
    card.addEventListener('contextmenu', keepOffMap);
    map.addOverlay(overlay);
    setCallout(overlay);

    // keep it in place as the map moves or gets another size, as Filters opens or closes over
    // it, or its content changes
    const placeAgain = () => {
      if (overlay.getPosition()) { placeCallout(map, overlay, overlay.getPosition(), placementRef.current); }
    };
    map.on(['change:size', 'moveend', 'change:covers'], placeAgain);
    const observer = new ResizeObserver(placeAgain);
    observer.observe(card);

    // hidden as the map is dragged or zoomed; not on movestart, which a panel beside the map
    // fires too. A drag that starts in the card selects its text: the map hears of the drag,
    // not of the press
    let isPressed = false;
    map.on('pointerdown', () => { isPressed = true; });
    map.on('pointerup', () => { isPressed = false; });
    map.on('pointerdrag', () => { if (isPressed) { hideCallout(overlay); } });
    map.getView().on('change:resolution', () => hideCallout(overlay));

    // draft pin for a new chain-up; own layer so chain-up filters never see it
    const draftLayer = new VectorLayer({
      source: new VectorSource(),
      style: (f) => f.get('hovered') ? f.hover : f.normal,
      zIndex: 10,
    });
    draftLayer.canDragFeatures = true;
    draftLayer.listenForHover = true;
    map.addLayer(draftLayer);
    map.set('draft', draftLayer);

    map.addInteraction(new Drag({
      menuRef,
      resetContextMenu: closeContextMenu,
      endHandler: (e, feature) => feature.dragEnd?.(feature.getGeometry().getCoordinates(), e),
    }));

    // in debug mode, under the rows of every menu, and a menu of their own where there is none
    const getDebugItems = (e) => {
      const layers = new Set(['draft', 'chainups', 'avalanchePins', 'avalancheAreas', 'avalancheMarkers']
        .map((name) => e.map.get(name)));
      const found = featuresAtPixel(e.map, e.pixel, (layer) => layers.has(layer));
      // a pin before the line it is on, and the line for the marker of one avalanche area
      const feature = found.find((one) => one.get('type') === 'avalanche pin') || found[0]?.get('line') || found[0];
      const item = (label, action) => ({
        label,
        debugging: true,
        action: () => {
          action();
          closeContextMenu();
        },
      });

      return [
        item('Get data', () => showRoadData(e.coordinate)),
        feature && item('Dump feature to console', () => console.log(feature.getProperties())),
        item('Dump editor to console', () => console.log(editorStateRef.current)),
      ].filter(Boolean);
    };

    const getChainupItems = (e) => {
      const feature = e.map.getFeaturesAtPixel(e.pixel, {
        layerFilter: (layer) => layer === e.map.get('chainups'),
      })[0];

      // any new right-click replaces an unconfirmed draft pin
      e.map.get('draft').getSource().clear();
      setCreating(null);

      if (!feature) {
        // pin snaps to road and shows landmarks while the menu is open
        const draft = new RideFeature({ style: 'start', geometry: new Point(e.coordinate) });
        e.map.get('draft').getSource().addFeature(draft);
        select(e.map, null);
        setCreating({ feature: draft, panel: false });
        return [{
          label: 'Create chain-up',
          icon: faCirclePlus,
          action: () => {
            setContextMenu([]);
            setCreating({ feature: draft, panel: true });
          },
        }];
      }
      const unlessActive = (fn) => () => {
        setContextMenu([]);
        if (activeRef.current.has(feature.get('raw').uuid)) {
          setAlertContext({ message: 'Chain-up cannot be changed when active' });
          return;
        }
        fn();
      };

      return [{
        label: 'Edit chain-up',
        icon: faPencil,
        action: unlessActive(() => {
          select(e.map, feature, e.coordinate);
          setEditing(feature);
        }),
      }, {
        label: 'Delete chain-up',
        icon: faTrashCan,
        action: unlessActive(() => setDeleting(feature)),
      }];
    };

    // the layer has the rows for each step, also while its panel is open
    const getAvalancheItems = (e) => e.map.get('avalancheAreas').contextMenu(e).map((item) => ({
      ...item,
      action: () => {
        setContextMenu([]);
        item.action();
      },
    }));

    map.on('contextmenu', (e) => {
      e.preventDefault();
      // a zoom to an avalanche area must not select it beside this menu
      e.map.getView().cancelAnimations();
      hideCallout(overlay);
      menuRef.current.style.left = (e.pixel[0] + 4) + 'px';
      menuRef.current.style.top = (e.pixel[1] + 4) + 'px';

      if (closingRef.current) {
        setContextMenu([]);
        return;
      }

      const debugItems = getDebugItems(e);  // before the items below put a pin there
      let items = [];
      if (layerRef.current === 'avalanche') {
        items = getAvalancheItems(e);
      } else if (layerRef.current === 'chainups' && !busyRef.current) {
        items = getChainupItems(e);
      }
      setContextMenu([...items, ...debugItems]);
    });

    return () => {
      observer.disconnect();
      card.removeEventListener('contextmenu', keepOffMap);
    };
  }, [map]);

  const finishEdit = (updated) => {
    if (updated) {
      const source = map.get('chainups').getSource();
      source.removeFeature(editing);
      addChainup(updated);
    } else {
      // it was shown whatever the filter
      editing.set('visible', filterRef.current(editing.get('raw')));
    }
    select(map, null);
    setEditing(null);
  };

  const finishCreate = (created) => {
    map.get('draft').getSource().clear();
    if (created) { addChainup(created); }
    setCreating(null);
  };

  const addChainup = (cu) => {
    const feature = chainupFeature(cu);
    feature.set('visible', filterRef.current(cu)); // the filter by now, also for Undo
    map.get('chainups').getSource().addFeature(feature);
  };

  // Someone else saved a new version of the chain-up, or deleted it. Its feature takes the latest
  // data, which is returned, or goes from the map
  const refreshChainup = async (feature) => {
    let latest;
    try {
      latest = (await getChainUps()).find(({ id }) => id === feature.get('raw').id);
    } catch {
      setAlertContext({ message: 'Chain-up has changed. Reload the page to see the latest.' });
      return null;
    }

    if (latest) {
      feature.set('raw', latest, true);  // silent, as its styles are made here
      const { normal, hover, active } = chainupFeature(latest);
      Object.assign(feature, { normal, hover, active });
      feature.changed();
      setAlertContext({ message: 'Chain-up has changed. Check the latest and try again.' });
      return latest;
    }

    map.get('chainups').getSource().removeFeature(feature);
    if (map.selectedFeature === feature) { select(map, null); }
    setEditing(null);
    setAlertContext({ message: 'Chain-up has been deleted by someone else' });
    return null;
  };

  const confirmDelete = () => {
    const feature = deleting;
    const { uuid } = feature.get('raw');
    setDeleting(null);

    deleteChainUp(uuid).then(() => {
      map.get('chainups').getSource().removeFeature(feature);
      if (map.selectedFeature === feature) { select(map, null); }
      setAlertContext({
        type: 'success',
        message: 'Chain-up deleted',
        undoHandler: () => restoreChainUp(uuid).then((cu) => {
          addChainup(cu);
          setAlertContext({ type: 'success', message: 'Chain-up restored' });
        }).catch((err) => setAlertContext({ message: err.message || 'Could not restore chain-up' })),
      });
    }).catch(async (err) => {
      if (err instanceof NotFoundError) {
        const latest = await refreshChainup(feature);
        if (latest) {
          // The panel does this where it is open
          feature.setGeometry(chainupFeature(latest).getGeometry());
          feature.set('visible', filterRef.current(latest));
          if (map.selectedFeature === feature) { select(map, null); }
        }
        return;
      }
      setAlertContext({ message: err.message || 'Could not delete chain-up' });
    });
  };

  // a marker of several avalanche areas zooms in on them
  const zoomToAreas = (map, lines) => {
    const extent = createEmpty();
    lines.forEach((line) => extend(extent, line.getGeometry().getExtent()));
    map.getView().fit(buffer(extent, MARKER_ZOOM_BUFFER), {
      padding: [MARKER_ZOOM_PADDING, MARKER_ZOOM_PADDING, MARKER_ZOOM_PADDING, MARKER_ZOOM_PADDING],
      duration: getMotion(300),
      minResolution: MARKER_ZOOM_RESOLUTION,
    });
  };

  // A clicked area is read again; its callout follows the current copy
  const readArea = (id) => storeDispatch(fetchAvalancheArea(id)).then((result) => {
    if (result.error && result.payload?.status === 404) { setAlertContext({ message: DELETED_MESSAGE }); }
  });

  // the marker of one zooms in until its line shows, and selects it then, as the zoom would
  // hide its callout
  const zoomToArea = (map, line) => {
    const view = map.getView();
    const extent = line.getGeometry().getExtent();
    const [width, height] = map.getSize();
    const fitted = view.getResolutionForExtent(extent, [
      width - 2 * MARKER_ZOOM_PADDING, height - 2 * MARKER_ZOOM_PADDING,
    ]);

    view.animate({
      center: getCenter(extent),
      resolution: Math.min(Math.max(fitted, FIT_MIN_RESOLUTION), MARKER_ZOOM_RESOLUTION),
      duration: getMotion(300),
    }, (complete) => {
      // not once a drag, another zoom, an editor or a filter has taken over
      if (!complete || busyRef.current || editorRef.current.mode || !line.get('visible')) { return; }
      select(map, line, line.getGeometry().getCoordinateAt(0.5));
      readArea(line.get('avalancheArea').id);
    });
  };

  // bound once by Map, so only use e.map, refs and state setters here
  const clickHandler = (e) => {
    // also while the start of a new avalanche area waits for its end
    if (busyRef.current || editorRef.current.mode) { return; }

    const layers = new Set(['chainups', 'avalancheAreas', 'avalancheMarkers'].map((name) => e.map.get(name)));
    const feature = featuresAtPixel(e.map, e.pixel, (layer) => layers.has(layer))[0];

    // the markers of avalanche areas, while zoomed out
    const members = feature?.get('features');
    if (members) {
      zoomToAreas(e.map, members.map((member) => member.get('marker').get('line')));
      return;
    }
    if (feature?.get('line')) {
      zoomToArea(e.map, feature.get('line'));
      return;
    }

    select(e.map, feature || null, e.coordinate);

    const area = feature?.get('avalancheArea');
    if (area) { readArea(area.id); }
  };

  // callouts and pin cards make room for the right-click menu and the popup of Get data, as it
  // grows with what is found, and go back once those close
  useLayoutEffect(() => { map?.dispatchEvent('change:covers'); }, [map, contextMenu, roadData]);

  // and for the message at the bottom of the page, as it comes up, changes or goes
  useEffect(() => {
    if (!map) { return; }

    const observer = new MutationObserver(() => map.dispatchEvent('change:covers'));
    observer.observe(document.querySelector('.alerts'), {
      subtree: true, childList: true, attributes: true, attributeFilter: ['class'],
    });
    return () => observer.disconnect();
  }, [map]);

  // not once the map is being used
  useEffect(() => {
    if (!map) { return; }

    const target = map.getTargetElement();
    const keepView = (e) => { if (e.key !== 'Tab') { endFirstVisit(); } };
    const events = ['pointerdown', 'wheel', 'keydown'];
    events.forEach((name) => target.addEventListener(name, keepView, { passive: true }));
    return () => events.forEach((name) => target.removeEventListener(name, keepView));
  }, [map]);

  // the first visit shows every avalanche area, in the part of the map beside the filters
  useEffect(() => {
    if (!map || !showAllRef.current || !avalancheAreas.length) { return; }
    endFirstVisit();
    if (layerRef.current !== 'avalanche') { return; }

    const extent = createEmpty();
    avalancheAreas.forEach(({ geometry }) => {
      extend(extent, new LineString(geometry.coordinates.map((pair) => ll2g(pair))).getExtent());
    });
    const [width] = map.getSize();
    const filters = map.getTargetElement().querySelector('.map-filters');
    const free = filters.offsetWidth > 0 ? filters.offsetLeft : width; // closed they have no width
    const side = Math.min(MARKER_ZOOM_PADDING, free / 4);
    map.getView().fit(extent, {
      padding: [MARKER_ZOOM_PADDING, width - free + side, MARKER_ZOOM_PADDING, side],
      minResolution: MARKER_ZOOM_RESOLUTION,
    });
  }, [map, avalancheAreas]);

  // an editor places its own
  const editorOpen = !!pinFeature;
  useEffect(() => {
    if (!callout || editorOpen) { return; }
    placeCallout(map, callout, selected?.coordinate, placementRef.current);
  }, [map, callout, selected, editorOpen]);

  // Escape closes one thing at a time: the right-click menu and dialogs take it first, then the
  // popup of Get data, which hides the filters, then those, then the callout or the start of a
  // new avalanche area. The panel closes by its own buttons only
  useEffect(() => {
    if (!callout) { return; }

    const keydown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) { return; }
      if (roadDataRef.current) {
        closeRoadData();
        return;
      }
      if (busyRef.current || filtersRef.current.escape()) { return; }
      hideCallout(callout);
      if (editorRef.current.mode === 'start') { closeEditor(); }
    };

    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [callout, closeRoadData]);

  // selected area plus its sub-areas
  const areaIds = useMemo(() => selectedArea === 'All service areas' ? null : new Set(
    serviceAreas.filter(sa => sa.id === selectedArea.id || sa.parent === selectedArea.id).map(sa => sa.id).concat(selectedArea.id)
  ), [selectedArea, serviceAreas]);

  const filter = useMemo(() => (cu) => (
    (selectedRoute === 'All roads' || cu.route === selectedRoute.id) && (!areaIds || areaIds.has(cu.area))
  ), [selectedRoute, areaIds]);
  const filterRef = useRef();
  filterRef.current = filter;

  // draft pins belong to the chain-up layer, and a start without an end to the avalanche areas
  useEffect(() => {
    if (selectedLayer !== 'chainups') { closeContextMenu(); }
    if (selectedLayer !== 'avalanche' && editor.mode === 'start') { closeEditor(); }
  }, [selectedLayer]);

  // drop selection when filters hide it
  useEffect(() => {
    if (!map || busy) { return; }
    select(map, null);
  }, [filter, selectedLayer]);

  const chainup = selected?.feature.get('raw');
  const isActive = !!chainup && activeChainups.has(chainup.uuid);
  // the current copy, so its active events are up to date
  const avalancheArea = selected && avalancheAreas.find(({ id }) => id === selected.feature.get('avalancheArea')?.id);
  const item = chainup || avalancheArea;

  // a selected area that was deleted elsewhere leaves no card behind
  useEffect(() => {
    if (map && selected?.feature.get('avalancheArea') && !avalancheArea) { select(map, null); }
  }, [map, selected, avalancheArea]);

  // and one that was moved elsewhere takes its card along, unless that was closed, or loses it
  // where the filters hide the area now
  useEffect(() => {
    if (!avalancheArea) { return; }

    if (!selected.feature.get('visible') && !editor.mode) {
      select(map, null);
      setAlertContext({ type: 'info', message: MOVED_AREA_MESSAGE });
      return;
    }
    if (!callout.getPosition()) { return; }

    setSelected((prev) => {
      const [x, y] = prev.feature.getGeometry().getClosestPoint(prev.coordinate);
      const isMoved = Math.hypot(x - prev.coordinate[0], y - prev.coordinate[1]) > 1;  // metres
      return isMoved ? { ...prev, coordinate: [x, y] } : prev;
    });
  }, [avalancheArea?.geometry]);

  const area = item && serviceAreas.find(sa => sa.id === item.area);
  // service_areas API excludes districts
  const district = useSelector(state => area && selectDistrictById(state, area.parent));

  // each list only offers what goes with the other's choice, and its own
  const displayedAreas = selectedRoute === 'All roads' ? serviceAreas : serviceAreas.filter(
    sa => sa.id === selectedArea.id || sa.routes?.includes(selectedRoute.id)
  );

  const displayedRoutes = !areaIds ? routes : routes.filter(r => r.id === selectedRoute.id || serviceAreas.some(
    sa => areaIds.has(sa.id) && sa.routes?.includes(r.id)
  ));

  // where the avalanche area being edited is, from its start point
  const details = useMemo(() => {
    const start = editor.points.start?.location;
    if (!start?.coords) { return {}; }

    const startArea = serviceAreas.find((sa) => sa.id === areaAt(serviceAreaBoundaries, start.coords)?.id);
    return {
      district: areaLabel(districts.find(({ id }) => id === startArea?.parent)),
      serviceArea: areaLabel(startArea),
      highway: start.name || '',
    };
  }, [editor.points.start, serviceAreaBoundaries, serviceAreas, districts]);

  // the pins go at once, and the panel keeps what it shows until it is gone
  const closeEditor = () => {
    setAlertContext(withoutToast);
    dispatch({ type: 'close' });
  };

  // Why the area can't be saved yet: missing names, each under its field, or else the first
  // other problem. Returns { errors, message }, or null when it can
  const validateArea = () => {
    const { name, order, points, route } = editor;
    const errors = { points: {} };
    if (!name.trim()) { errors.name = 'Enter a name for the avalanche area'; }
    order.forEach((key) => {
      if (!points[key].name.trim()) { errors.points[key] = 'Enter a name for this point'; }
    });
    if (errors.name || Object.keys(errors.points).length) {
      return { errors, message: 'Some required names are missing' };
    }

    if (isLookingUp(editor) || route.length < 2 || order.some((key) => !points[key].location.coords)) {
      return { message: 'Wait for the pins to finish loading' };
    }

    const isOffRoute = order.filter(isMidpoint).some((key) => (
      distanceFromRoute(points[key].location.coords, route) > MIDPOINT_TOLERANCE_METRES
    ));
    return isOffRoute ? { message: midpointMessage(points.start?.location?.name) } : null;
  };

  // returns the field errors of a save that can't go ahead
  const saveArea = () => {
    const { id, points, route } = editor;
    const problem = validateArea();
    dispatch({ type: 'update errors', value: problem?.errors || {} });
    if (problem) {
      setAlertContext({ message: problem.message });
      return problem.errors;
    }

    const name = editor.name.trim();
    setSaving(true);
    storeDispatch(addOrUpdateAvalancheArea({
      id,
      name,
      points: orderPoints(editor, route).map((key) => getSavedPoint(points[key])),
      geometry: { type: 'LineString', coordinates: route },
    })).then((result) => {
      if (result.error) { throw result; }

      setAlertContext({
        type: 'success',
        message: id ? `Changes to “${name}” published` : `Avalanche area “${name}” published`,
      });
      dispatch({ type: 'close' });

    }).catch((error) => {
      if (error.payload?.data?.error === 'has_active_events') {
        setAlertContext({ message: LOCKED_MESSAGE });
        storeDispatch(refreshAvalancheAreas());
        dispatch({ type: 'close' });
      } else if (error.payload?.status === 404) {
        setAlertContext({ message: DELETED_MESSAGE });
        dispatch({ type: 'close' });
      } else {
        console.error(error);
        setAlertContext({ message: getFirstMessage(error.payload?.data) || 'Avalanche area save unsuccessful' });
      }
    }).finally(() => setSaving(false));
  };

  // once the panel is open and the map has its new size. In the middle, or beside the open
  // filters where they would lie over a pin
  const fitArea = () => {
    const { mode, route } = editorRef.current;
    if (mode !== 'open' || route.length < 2) { return; }

    const view = map.getView();
    const extent = new LineString(route.map((pair) => ll2g(pair))).getExtent();
    const [width, height] = map.getSize();
    const resolution = Math.max(FIT_MIN_RESOLUTION, view.getResolutionForExtent(extent, [
      width - 2 * FIT_PADDING, height - 2 * FIT_PADDING,
    ]));
    const right = width / 2 + getWidth(extent) / resolution / 2 + PIN_RADIUS;

    const filters = map.getTargetElement().querySelector('.map-filters');
    const isCovered = filters.offsetWidth > 0 && right > filters.offsetLeft; // closed they have no width
    const free = isCovered ? filters.offsetLeft : width;
    const side = Math.min(FIT_PADDING, free / 4);

    view.fit(extent, {
      padding: [FIT_PADDING, width - free + side, FIT_PADDING, side],
      duration: getMotion(450),
      minResolution: FIT_MIN_RESOLUTION,
    });
  };

  // centres on the pin of a point, at the same zoom
  const showPoint = (key) => {
    const coords = editorRef.current.points[key]?.location?.coords;
    if (coords) { map.getView().animate({ center: ll2g(coords), duration: getMotion(400) }); }
  };

  // 'All service areas' and 'All roads' are what is saved for them
  const filterSections = [{
    key: 'type',
    title: 'Type',
    options: LAYERS,
    value: selectedLayer,
    onChange: setSelectedLayer,
    disabled: busy,
  }, {
    key: 'area',
    title: 'Service area',
    options: [
      { value: 'all', label: 'All service areas' },
      ...displayedAreas.map((sa) => ({ value: sa.id, label: areaLabel(sa) })),
    ],
    value: selectedArea.id || 'all',
    onChange: (id) => setSelectedArea(serviceAreas.find(sa => sa.id === id) || 'All service areas'),
  }, {
    key: 'route',
    title: 'Highway',
    options: [
      { value: 'all', label: 'All highways' },
      ...displayedRoutes.map((r) => ({ value: r.id, label: r.name })),
    ],
    value: selectedRoute.id || 'all',
    onChange: (id) => setSelectedRoute(routes.find(r => r.id === id) || 'All roads'),
  }];

  return (
    <div className='mapsetup-home'>
      <h1 className='sr-only'>Map settings</h1>

      <SlidePanel
        open={busy}
        side='left'
        beside
        onOpened={() => {
          onOpened();
          fitArea();
        }}
        onClosed={() => { closingRef.current = false; }}
        className='mapsetup-editor'>
        { editor.mode === 'open' &&
          <AvalancheAreaForm
            editor={editor}
            dispatch={dispatch}
            details={details}
            saving={saving}
            lookingUp={isLookingUp(editor)}
            onSave={saveArea}
            onCancel={closeEditor}
            onShowPoint={showPoint} />
        }

        { (editing || creating?.panel) &&
          <EditChainUp
            feature={pinFeature}
            pin={pin}
            serviceAreas={serviceAreas}
            onClose={editing ? finishEdit : finishCreate}
            onChanged={() => refreshChainup(editing)} />
        }
      </SlidePanel>

      <MapContext.Provider value={{ map, setMap }}>
        <Map clickHandler={clickHandler} hideSearch>
          <SetupChainUpsLayer filter={filter} visible={selectedLayer === 'chainups'} />
          <SetupSegmentsLayer visible={selectedLayer === 'segments'} />
          <SetupAvalancheAreasLayer
            areas={avalancheAreas}
            editor={editor}
            dispatch={dispatch}
            filter={filter}
            visible={selectedLayer === 'avalanche'}
            canEdit={!!authContext.is_superuser}
            saving={saving}
            onSelect={setSelected} />
          <ContextMenu ref={menuRef} options={contextMenu} setContextMenu={closeContextMenu} />
          <RoadDataPanel data={roadData} map={map} onClose={closeRoadData} />
          <Filters
            ref={filtersRef}
            sections={filterSections}
            onToggled={() => map.dispatchEvent('change:covers')} />
        </Map>
      </MapContext.Provider>

      {/* On the map, under the callout and the controls. The heading above names the page to
          screen readers */}
      { map && createPortal(
        <p className='mapsetup-page-label' aria-hidden='true'>
          <span>Admin</span>
          <FontAwesomeIcon icon={faChevronRight} />
          <strong>Map settings</strong>
        </p>,
        map.getOverlayContainer()
      )}

      <ConfirmDialog
        open={!!deleting}
        title='Delete chain-up?'
        confirmLabel='Delete'
        confirmIcon={faTrashCan}
        danger
        onConfirm={confirmDelete}
        onCancel={() => setDeleting(null)}
      >
        Are you sure you want to delete {deleting?.get('raw').name}?
      </ConfirmDialog>

      { callout && pinFeature &&
        <MapCallout
          overlay={callout}
          title={roadLabel(pin.road)}
          lines={[...new Set(pin.candidates.map((c) => c.phrase))].slice(0, 5)}
          loading={pin.isPending} />
      }

      { callout && chainup && !pinFeature &&
        <MapCallout
          overlay={callout}
          title={chainup.name}
          rows={[
            { label: 'District', value: areaLabel(district) },
            { label: 'Service area', value: areaLabel(area) },
            { label: 'Direction', value: DIRECTIONS[chainup.direction] || '' },
            { label: 'Active chain-up', value: isActive ? 'Yes' : 'No', chip: isActive },
          ]} />
      }

      { callout && avalancheArea && !pinFeature &&
        <MapCallout
          overlay={callout}
          status={avalancheArea.has_active_events && 'Locked due to active events'}
          marker={<AreaMarker />}
          title={avalancheArea.name}
          subtitle={getRoadName(avalancheArea.points[0]?.location)}
          rows={[
            { label: 'District', value: areaLabel(district) },
            { label: 'Service area', value: areaLabel(area) },
            {
              label: 'Active events',
              value: avalancheArea.has_active_events ? 'Yes' : 'No',
              chip: avalancheArea.has_active_events,
            },
          ]} />
      }
    </div>
  );
}
