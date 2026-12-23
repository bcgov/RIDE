// React
import { useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// Navigation
import { useNavigate } from 'react-router';
import { useDispatch, useSelector } from 'react-redux';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faPencil, faPlus, faTrash } from '@fortawesome/pro-regular-svg-icons';
import { faChevronRight } from '@fortawesome/pro-solid-svg-icons';

// OpenLayers
import Overlay from 'ol/Overlay';
import { buffer, createEmpty, extend, getCenter } from 'ol/extent';
import { LineString, Point } from 'ol/geom';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';

// Internal imports
import Map from '../components/Map';
import { SetupAvalancheAreasLayer, SetupChainUpsLayer, SetupSegmentsLayer } from '../components/Map/layers';
import { chainupFeature } from '../components/Map/layers/SetupChainUps';
import { AlertContext, AuthContext, MapContext } from '../contexts';
import { Drag, featuresAtPixel, ll2g, selectFeature } from '../components/Map/helpers.js';
import RideFeature from '../components/Map/feature.js';
import ContextMenu from '../events/ContextMenu';
import ConfirmDialog from '../components/shared/ConfirmDialog';
import AvalancheAreaForm from './AvalancheAreaForm';
import EditChainUp, { areaAt, areaLabel, DIRECTIONS } from './EditChainUp';
import Filters from './Filters';
import MapCallout, { AreaMarker, placeCallout } from './MapCallout';
import {
  DELETED_MESSAGE, LOCKED_MESSAGE, MIDPOINT_TOLERANCE_METRES,
  distanceFromRoute, getReferences, getRoadName, isLookingUp, isMidpoint, midpointMessage, orderPoints,
  withoutToast,
} from './helpers';
import editorReducer, { getInitialEditor } from './reducer';
import { deleteChainUp, getChainUpEvents, restoreChainUp } from '../shared/data/chainups';
import {
  addOrUpdateAvalancheArea, fetchAvalancheArea, refreshAvalancheAreas, selectAllAvalancheAreas,
} from '../slices/avalancheAreas';
import { selectAllDistricts, selectDistrictById } from '../slices/districts';
import { selectAllServiceAreaBoundaries } from '../slices/serviceAreaBoundaries';
import { getServiceAreas } from '../shared/data/organizations';
import { getRoutes } from '../shared/data/segments';

// Styling
import './home.scss';

const LAYERS = [
  { key: 'avalanche', name: 'Avalanche areas' },
  { key: 'chainups', name: 'Chain-ups' },
  { key: 'segments', name: 'Road segments' },
];

// earlier versions saved the label, e.g. 'Avalanche Areas'
function storedLayer() {
  const stored = String(JSON.parse(localStorage.getItem('mapsetupLayer'))).toLowerCase();
  return LAYERS.find((l) => l.key === stored || l.name.toLowerCase() === stored)?.key || 'avalanche';
}

// the closest a new or edited avalanche area is fitted, in map units per pixel
const FIT_MIN_RESOLUTION = 19.1;

/* A marker zooms the map to this, in map units per pixel: no further out for
 * one area, so its line shows, and no further in for several
 */
const MARKER_ZOOM_RESOLUTION = 156543.03392804097 / 2 ** 10.5;

// the space kept around areas a marker zooms to, in pixels, and around
// several, in map units
const MARKER_ZOOM_PADDING = 80;
const MARKER_ZOOM_BUFFER = 3000;

const motion = (duration) => window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : duration;

// reference location fields kept with a saved avalanche area point
const REFERENCE_FIELDS = ['id', 'phrase', 'source', 'coords', 'distance', 'direction', 'class', 'km_post'];

/* An avalanche area point as saved: its location without the lookups used
 * while editing, keeping its nearest reference locations for the pin tooltip
 */
function toSavedPoint(point) {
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

// an avalanche area's line and end dots in pixels, for its callout to keep clear of
const AREA_END_RADIUS = 6;
function clearOfArea(map, feature) {
  const pixels = feature.getGeometry().getCoordinates().map((coordinate) => map.getPixelFromCoordinate(coordinate));
  const ends = pixels.length > 1 ? [pixels[0], pixels.at(-1)] : [];
  return { lines: [pixels], points: ends.map(([ x, y ]) => [x, y, AREA_END_RADIUS]) };
}

/* The first message in a DRF error response, e.g. { points: ['...'] } */
function firstErrorMessage(data) {
  if (!data) { return null; }
  if (typeof data === 'string') { return data; }
  if (Array.isArray(data)) { return firstErrorMessage(data[0]); }
  if (typeof data === 'object') { return firstErrorMessage(Object.values(data)[0]); }
  return null;
}

export function meta() {
  return [
    { title: 'RIDE Map Settings' },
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

  // the map's one callout and what it points at
  const [ callout, setCallout ] = useState(null);
  const [ selected, setSelected ] = useState(null); // { feature, coordinate }

  // right-click menu and edit panel
  const [ contextMenu, setContextMenu ] = useState([]);
  const [ editing, setEditing ] = useState(null);
  const [ deleting, setDeleting ] = useState(null);
  // kept after closing, so the dialog text holds
  const deletedRef = useRef();
  if (deleting) { deletedRef.current = deleting; }
  const [ creating, setCreating ] = useState(null); // { feature: draft pin, panel: bool }
  const menuRef = useRef();
  const filtersRef = useRef();

  // the avalanche area being created or edited
  const [ editor, dispatch ] = useReducer(editorReducer, getInitialEditor());
  const [ saving, setSaving ] = useState(false);
  const [ closing, setClosing ] = useState(false); // held while the panel leaves
  const avalancheAreas = useSelector(selectAllAvalancheAreas);
  const districts = useSelector(selectAllDistricts);
  const serviceAreaBoundaries = useSelector(selectAllServiceAreaBoundaries);

  // a side panel is open
  const busy = !!(editing || creating?.panel || editor.mode === 'open');

  // map handlers are bound once; read current values through refs
  const busyRef = useRef();
  busyRef.current = busy;
  const activeRef = useRef();
  activeRef.current = activeChainups;
  const creatingRef = useRef();
  creatingRef.current = creating;
  const editorRef = useRef();
  editorRef.current = editor;

  const [ selectedLayer, setSelectedLayer ] = useState(storedLayer);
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
      navigate('/');

    } else if (!authContext.is_superuser || !authContext.enable_map_setup) {
      navigate('/events/');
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
  const allowed = !!(authContext?.username && authContext.is_superuser && authContext.enable_map_setup);
  useEffect(() => {
    if (!allowed) { return; }

    storeDispatch(refreshAvalancheAreas()).then((result) => {
      // not when skipped because a refresh is already running
      if (result.error && !result.meta.condition) {
        setAlertContext({ message: 'Avalanche areas could not be loaded' });
      }
    });
  }, [allowed, storeDispatch, setAlertContext]);

  // highlights the feature and points the callout at it; null clears both
  const select = (map, feature, coordinate) => {
    selectFeature(map, feature);
    setSelected(feature && { feature, coordinate: feature.getGeometry().getClosestPoint(coordinate) });
  };

  // the click callout hides and the selection stays; an editor's pin tooltip
  // only moves with its pin
  const hideCallout = (overlay) => {
    if (!busyRef.current && !creatingRef.current) { overlay.setPosition(undefined); }
  };

  useEffect(() => {
    if (!map) { return; }

    const overlay = new Overlay({
      element: document.createElement('div'),
      stopEvent: true, // clicks inside the callout don't reach map, so it stays open
    });
    overlay.getElement().className = 'mapsetup-callout';
    // a right-click on the card (to copy its text) is not a right-click on the map
    const stopContextMenu = (e) => e.stopPropagation();
    overlay.getElement().addEventListener('contextmenu', stopContextMenu);
    map.addOverlay(overlay);
    setCallout(overlay);

    // keep it beside its point as the map resizes or moves, or the content changes
    const replace = () => {
      if (overlay.getPosition()) {
        placeCallout(map, overlay, overlay.getPosition(), overlay.calloutSide, overlay.calloutAvoid);
      }
    };
    map.on(['change:size', 'moveend'], replace);
    const resizeObserver = new ResizeObserver(replace);
    resizeObserver.observe(overlay.getElement());

    // drag-pan and zoom; not movestart, which the side panel's resize fires.
    // A drag that starts in the card selects its text: the map gets no
    // pointerdown for presses inside a stopEvent overlay
    let pressOnMap = false;
    map.on('pointerdown', () => { pressOnMap = true; });
    map.on('pointerup', () => { pressOnMap = false; });
    map.on('pointerdrag', () => { if (pressOnMap) { hideCallout(overlay); } });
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
      resetContextMenu: () => setContextMenu([]),
      endHandler: (e, feature) => feature.dragEnd?.(feature.getGeometry().getCoordinates(), e),
    }));

    const chainupMenu = (e) => {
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
        // clear of the draft pin
        menuRef.current.style.left = (e.pixel[0] + 24) + 'px';
        setContextMenu([{
          label: 'Create chain-up',
          icon: faPlus,
          action: () => {
            setContextMenu([]);
            setCreating({ feature: draft, panel: true });
          },
        }]);
        return;
      }
      const unlessActive = (fn) => () => {
        setContextMenu([]);
        if (activeRef.current.has(feature.get('raw').uuid)) {
          setAlertContext({ message: 'Chain-up can not be changed when active' });
          return;
        }
        fn();
      };

      setContextMenu([{
        label: 'Edit chain-up',
        icon: faPencil,
        action: unlessActive(() => {
          select(e.map, feature, e.coordinate);
          setEditing(feature);
        }),
      }, {
        label: 'Delete chain-up',
        icon: faTrash,
        action: unlessActive(() => setDeleting(feature)),
      }]);
    };

    // the layer picks its rows by its own mode, also while its panel is open
    const avalancheMenu = (e) => {
      const items = e.map.get('avalancheAreas').contextMenu?.(e) || [];
      setContextMenu(items.map((item) => ({
        ...item,
        action: () => {
          setContextMenu([]);
          item.action();
        },
      })));
    };

    map.on('contextmenu', (e) => {
      e.preventDefault();
      // a marker zoom still running must not select its area beside this menu
      map.getView().cancelAnimations();
      hideCallout(overlay);
      menuRef.current.style.left = (e.pixel[0] + 4) + 'px';
      menuRef.current.style.top = (e.pixel[1] + 4) + 'px';

      if (layerRef.current === 'avalanche') {
        avalancheMenu(e);
      } else if (layerRef.current === 'chainups' && !busyRef.current) {
        chainupMenu(e);
      } else {
        setContextMenu([]);
      }
    });

    return () => {
      resizeObserver.disconnect();
      overlay.getElement().removeEventListener('contextmenu', stopContextMenu);
    };
  }, [map]);

  const finishEdit = (updated) => {
    if (updated) {
      const source = map.get('chainups').getSource();
      source.removeFeature(editing);
      addChainup(updated);
    } else {
      // shown while editing, whatever the filter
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
    feature.set('visible', filterRef.current(cu)); // current filter, also for Undo
    map.get('chainups').getSource().addFeature(feature);
  };

  const confirmDelete = () => {
    const feature = deleting;
    const { uuid } = feature.get('raw');
    setDeleting(null);

    deleteChainUp(uuid).then(() => {
      map.get('chainups').getSource().removeFeature(feature);
      select(map, null);
      setAlertContext({
        type: 'success',
        message: 'Chain-up deleted',
        undoHandler: () => restoreChainUp(uuid).then((cu) => {
          addChainup(cu);
          setAlertContext({ type: 'success', message: 'Chain-up restored' });
        }).catch((err) => setAlertContext({ message: err.message || 'Could not restore chain-up' })),
      });
    }).catch((err) => setAlertContext({ message: err.message || 'Could not delete chain-up' }));
  };

  // a marker for several areas zooms to fit them
  const zoomToAreas = (map, lines) => {
    const extent = createEmpty();
    lines.forEach((line) => extend(extent, line.getGeometry().getExtent()));
    map.getView().fit(buffer(extent, MARKER_ZOOM_BUFFER), {
      padding: [ MARKER_ZOOM_PADDING, MARKER_ZOOM_PADDING, MARKER_ZOOM_PADDING, MARKER_ZOOM_PADDING ],
      duration: motion(300),
      minResolution: MARKER_ZOOM_RESOLUTION,
    });
  };

  // an area's marker zooms in until its line shows, then selects it, so the
  // zoom doesn't hide its callout
  const zoomToArea = (map, line) => {
    const view = map.getView();
    const extent = line.getGeometry().getExtent();
    const [ width, height ] = map.getSize();
    const fitted = view.getResolutionForExtent(extent, [
      width - 2 * MARKER_ZOOM_PADDING, height - 2 * MARKER_ZOOM_PADDING,
    ]);

    view.animate({
      center: getCenter(extent),
      resolution: Math.min(Math.max(fitted, FIT_MIN_RESOLUTION), MARKER_ZOOM_RESOLUTION),
      duration: motion(300),
    }, (complete) => {
      // not once a drag, another zoom, an editor or a filter has taken over
      if (!complete || busyRef.current || editorRef.current.mode || !line.get('visible')) { return; }
      select(map, line, line.getGeometry().getCoordinateAt(0.5));
      storeDispatch(fetchAvalancheArea(line.get('avalancheArea').id));
    });
  };

  // bound once by Map, so only use e.map, refs and state setters here
  const clickHandler = (e) => {
    // also while an avalanche area start waits for its end
    if (busyRef.current || editorRef.current.mode) { return; }

    // clicking away discards an unconfirmed draft pin
    if (creatingRef.current) {
      e.map.get('draft').getSource().clear();
      setCreating(null);
    }

    const feature = featuresAtPixel(e.map, e.pixel, (layer) => (
      layer === e.map.get('chainups') || layer === e.map.get('avalancheAreas') ||
      layer === e.map.get('avalancheMarkers')
    ))[0];

    // avalanche area markers, while zoomed out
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

    // read a clicked area again; its callout follows the current copy
    const area = feature?.get('avalancheArea');
    if (area) { storeDispatch(fetchAvalancheArea(area.id)); }
  };

  // an editor places its own pin tooltip
  const editorOpen = !!(editing || creating);

  useEffect(() => {
    if (!callout || editorOpen) { return; }
    const line = selected?.feature.get('avalancheArea') && selected.feature;
    placeCallout(map, callout, selected?.coordinate, 'right', line && (() => clearOfArea(map, line)));
  }, [map, callout, selected, editorOpen]);

  // one thing per press: the right-click menu and dialogs take theirs first
  useEffect(() => {
    if (!map || !callout) { return; }

    const keydown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) { return; }
      if (filtersRef.current?.escape()) { return; }
      // a side panel keeps its pin tooltip
      if (busyRef.current) { return; }

      hideCallout(callout);
      if (creatingRef.current) {
        map.get('draft').getSource().clear();
        setCreating(null);
      }
      if (editorRef.current.mode === 'start') {
        setAlertContext(withoutToast);
        dispatch({ type: 'close' });
      }
    };

    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [map, callout, setAlertContext]);

  // selected area plus its sub-areas
  const areaIds = useMemo(() => selectedArea === 'All service areas' ? null : new Set(
    serviceAreas.filter(sa => sa.id === selectedArea.id || sa.parent === selectedArea.id).map(sa => sa.id).concat(selectedArea.id)
  ), [selectedArea, serviceAreas]);

  const filter = useMemo(() => (cu) => (
    (selectedRoute === 'All roads' || cu.route === selectedRoute.id) && (!areaIds || areaIds.has(cu.area))
  ), [selectedRoute, areaIds]);
  const filterRef = useRef();
  filterRef.current = filter;

  // draft pins belong to the chain-up layer, a lone start to avalanche areas
  useEffect(() => {
    if (creating && !creating.panel && selectedLayer !== 'chainups') { finishCreate(null); }
    if (editor.mode === 'start' && selectedLayer !== 'avalanche') {
      setAlertContext(withoutToast);
      dispatch({ type: 'close' });
    }
  }, [selectedLayer]);

  // drop selection when filters hide it
  useEffect(() => {
    if (!map || busy) { return; }
    select(map, null);
  }, [filter, selectedLayer]);

  const chainup = selected?.feature.get('raw');
  const active = !!chainup && activeChainups.has(chainup.uuid);
  // current copy, so active events stay up to date
  const avalancheArea = selected && avalancheAreas.find(
    (aa) => aa.id === selected.feature.get('avalancheArea')?.id
  );
  const item = chainup || avalancheArea;

  // a selected area deleted elsewhere leaves no card behind
  useEffect(() => {
    if (map && selected?.feature.get('avalancheArea') && !avalancheArea) { select(map, null); }
  }, [map, selected, avalancheArea]);

  const area = item && serviceAreas.find(sa => sa.id === item.area);
  // service_areas API excludes districts
  const district = useSelector(state => area && selectDistrictById(state, area.parent));

  // each list narrowed by the other choice; the current choice stays listed
  const displayedAreas = selectedRoute === 'All roads' ? serviceAreas : serviceAreas.filter(
    sa => sa.id === selectedArea.id || sa.routes?.includes(selectedRoute.id)
  );

  const displayedRoutes = !areaIds ? routes : routes.filter(r => r.id === selectedRoute.id || serviceAreas.some(
    sa => areaIds.has(sa.id) && sa.routes && sa.routes.includes(r.id)
  ));

  // district, service area and highway of the avalanche area being edited,
  // from its start point
  const details = useMemo(() => {
    const start = editor.points.start?.location;
    if (!start?.coords) { return {}; }

    const startArea = serviceAreas.find((sa) => sa.id === areaAt(serviceAreaBoundaries, start.coords)?.id);
    const startDistrict = districts.find((candidate) => candidate.id === startArea?.parent);

    return {
      district: areaLabel(startDistrict),
      serviceArea: areaLabel(startArea),
      highway: start.name || '',
    };
  }, [editor.points.start, serviceAreaBoundaries, serviceAreas, districts]);

  /* Missing names, each under its field, or else the first other problem.
   * Returns { errors, message } for a save that can't go ahead, or null
   */
  const validate = (route) => {
    const errors = { points: {} };

    if (!editor.name.trim()) {
      errors.name = 'Enter a name for the avalanche area';
    }
    editor.order.forEach((key) => {
      if (!editor.points[key].name.trim()) {
        errors.points[key] = 'Enter a name for this point';
      }
    });
    if (errors.name || Object.keys(errors.points).length) {
      return { errors, message: 'Some required names are missing' };
    }

    const loading = isLookingUp(editor) || route.length < 2 ||
      editor.order.some((key) => !editor.points[key].location.coords);
    if (loading) {
      return { message: 'Wait for the pins to finish loading' };
    }

    const offRoute = editor.order.filter(isMidpoint).some((key) => (
      distanceFromRoute(editor.points[key].location.coords, route) > MIDPOINT_TOLERANCE_METRES
    ));
    if (offRoute) {
      return { message: midpointMessage(editor.points.start?.location?.name) };
    }
    return null;
  };

  // returns the field errors of a save that can't go ahead
  const saveAvalancheArea = () => {
    const { route } = editor;
    const problem = validate(route);
    dispatch({ type: 'update errors', value: problem?.errors || {} });
    if (problem) {
      setAlertContext({ message: problem.message });
      return problem.errors;
    }

    const payload = {
      id: editor.id,
      name: editor.name.trim(),
      points: orderPoints(editor, route).map((key) => toSavedPoint(editor.points[key])),
      geometry: { type: 'LineString', coordinates: route },
    };

    setSaving(true);
    storeDispatch(addOrUpdateAvalancheArea(payload)).then((result) => {
      if (result.error) {
        throw result;
      }

      setAlertContext({
        type: 'success',
        message: editor.id ? `Changes to “${payload.name}” published` : `Avalanche area “${payload.name}” published`,
      });
      setClosing(true);

    }).catch((error) => {
      if (error.payload?.data?.error === 'has_active_events') {
        setAlertContext({ message: LOCKED_MESSAGE });
        storeDispatch(refreshAvalancheAreas());
        setClosing(true);
      } else if (error.payload?.status === 404) {
        setAlertContext({ message: DELETED_MESSAGE });
        setClosing(true);
      } else {
        console.error(error);
        setAlertContext({
          message: firstErrorMessage(error.payload?.data) || 'Avalanche area save unsuccessful',
        });
      }

    }).finally(() => setSaving(false));
  };

  // once the panel has opened, at the map's new size
  const fitAvalancheArea = () => {
    const { route } = editorRef.current;
    if (route.length < 2) { return; }

    map.updateSize();
    map.getView().fit(new LineString(route.map((pair) => ll2g(pair))).getExtent(), {
      padding: [90, 90, 90, 90],
      duration: motion(450),
      minResolution: FIT_MIN_RESOLUTION,
    });
  };

  // centred on a point's pin, keeping the zoom
  const showAvalanchePoint = (key) => {
    const coords = editorRef.current.points[key]?.location?.coords;
    if (coords) { map.getView().animate({ center: ll2g(coords), duration: motion(400) }); }
  };

  // the panel has gone: close the editor, leaving nothing selected
  const finishAvalancheArea = () => {
    dispatch({ type: 'close' });
    setClosing(false);
    select(map, null);
  };

  // 'All roads' and 'All service areas' are also the saved markers
  const filterSections = [{
    key: 'type',
    title: 'Type',
    disabled: busy,
    rows: LAYERS.map((l) => ({
      key: l.key,
      label: l.name,
      checked: l.key === selectedLayer,
      onSelect: () => setSelectedLayer(l.key),
    })),
  }, {
    key: 'area',
    title: 'Service area',
    rows: [{
      key: 'all',
      label: 'All service areas',
      checked: selectedArea === 'All service areas',
      onSelect: () => setSelectedArea('All service areas'),
    }, ...displayedAreas.map((sa) => ({
      key: sa.id,
      label: areaLabel(sa),
      checked: sa.id === selectedArea.id,
      onSelect: () => setSelectedArea(sa),
    }))],
  }, {
    key: 'route',
    title: 'Highway',
    rows: [{
      key: 'all',
      label: 'All highways',
      checked: selectedRoute === 'All roads',
      onSelect: () => setSelectedRoute('All roads'),
    }, ...displayedRoutes.map((r) => ({
      key: r.id,
      label: r.name,
      checked: r.id === selectedRoute.id,
      onSelect: () => setSelectedRoute(r),
    }))],
  }];

  return (
    <div className='mapsetup-home'>
      <div className='mapsetup-body'>
        { editing && callout &&
          <EditChainUp
            key={editing.ol_uid}
            map={map}
            feature={editing}
            serviceAreas={serviceAreas}
            callout={callout}
            onClose={finishEdit} />
        }

        { creating && callout &&
          <EditChainUp
            key={creating.feature.ol_uid}
            map={map}
            feature={creating.feature}
            serviceAreas={serviceAreas}
            callout={callout}
            showPanel={creating.panel}
            onClose={finishCreate} />
        }

        { editor.mode === 'open' &&
          <AvalancheAreaForm
            editor={editor}
            dispatch={dispatch}
            details={details}
            saving={saving}
            lookingUp={isLookingUp(editor)}
            closing={closing}
            onSave={saveAvalancheArea}
            onCancel={() => {
              setAlertContext(withoutToast);
              setClosing(true);
            }}
            onOpened={fitAvalancheArea}
            onClosed={finishAvalancheArea}
            onShowPoint={showAvalanchePoint} />
        }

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
              closing={closing}
              saving={saving}
              onSelect={setSelected} />
            <ContextMenu ref={menuRef} options={contextMenu} setContextMenu={setContextMenu} closeOnLeave={false} />
            <Filters ref={filtersRef} sections={filterSections} />
          </Map>
        </MapContext.Provider>

        {/* over the map, under its callout and controls */}
        { map && createPortal(
          <p className='mapsetup-page-label'>
            <span>Admin</span>
            <FontAwesomeIcon icon={faChevronRight} aria-hidden='true' />
            <strong>Map settings</strong>
          </p>,
          map.getOverlayContainer()
        )}
      </div>

      <ConfirmDialog
        open={!!deleting}
        title='Delete chain-up?'
        confirmLabel='Delete'
        confirmIcon={faTrash}
        danger
        onConfirm={confirmDelete}
        onCancel={() => setDeleting(null)}
      >
        Are you sure you want to delete {deletedRef.current?.get('raw').name}?
      </ConfirmDialog>

      { callout && chainup && !editorOpen &&
        <MapCallout
          overlay={callout}
          title={chainup.name}
          rows={[
            { label: 'District', value: areaLabel(district) },
            { label: 'Service area', value: areaLabel(area) },
            { label: 'Direction', value: DIRECTIONS[chainup.direction] || '' },
            { label: 'Active chain-up', value: active ? 'Yes' : 'No', chip: active },
          ]} />
      }

      { callout && avalancheArea && !editorOpen &&
        <MapCallout
          overlay={callout}
          chip={avalancheArea.has_active_events && 'Locked due to active events'}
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
