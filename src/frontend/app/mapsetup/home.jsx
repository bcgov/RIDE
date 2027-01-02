// React
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// Navigation
import { useNavigate } from 'react-router';
import { useSelector } from 'react-redux';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCirclePlus, faPencil, faTrashCan } from '@fortawesome/pro-regular-svg-icons';
import { faChevronRight } from '@fortawesome/pro-solid-svg-icons';

// OpenLayers
import Overlay from 'ol/Overlay';
import { Point } from 'ol/geom';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';

// Internal imports
import Map from '../components/Map';
import RoadDataPanel from '../components/Map/RoadDataPanel';
import { SetupAvalancheAreasLayer, SetupChainUpsLayer, SetupSegmentsLayer } from '../components/Map/layers';
import { chainupFeature } from '../components/Map/layers/SetupChainUps';
import { AlertContext, AuthContext, MapContext } from '../contexts';
import { Drag, selectFeature } from '../components/Map/helpers.js';
import RideFeature from '../components/Map/feature.js';
import useRoadData from '../components/Map/useRoadData';
import useSteadyMap from '../components/Map/useSteadyMap';
import ContextMenu from '../events/ContextMenu';
import EditChainUp, { areaLabel, DIRECTIONS, roadLabel, useChainUpPin } from './EditChainUp';
import Filters from './Filters';
import MapCallout, { placeCallout } from './MapCallout';
import { deleteChainUp, getChainUpEvents, getChainUps, restoreChainUp } from '../shared/data/chainups';
import { NotFoundError } from '../shared/helpers';
import { selectDistrictById } from '../slices/districts';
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
  return LAYERS.find(({ value, label }) => value === stored || label.toLowerCase() === stored)?.value || 'chainups';
}

export function meta() {
  return [
    { title: 'RIDE Map settings' },
  ];
}

export default function Home() {
  const navigate = useNavigate();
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

  // the panel is open
  const busy = !!(editing || creating?.panel);

  // map handlers are bound once; read current values through refs
  const busyRef = useRef();
  busyRef.current = busy;
  const activeRef = useRef();
  activeRef.current = activeChainups;
  const creatingRef = useRef();
  creatingRef.current = creating;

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

  // the callout of the draft pin, or of the chain-up being edited
  const pinFeature = editing || creating?.feature || null;
  const pin = useChainUpPin(map, callout, pinFeature);

  // of debug mode
  const { roadData, showRoadData, closeRoadData } = useRoadData(map);
  const roadDataRef = useRef();
  roadDataRef.current = roadData;
  const editorStateRef = useRef();
  editorStateRef.current = { type: selectedLayer, editing, creating, pin };

  const { onOpened } = useSteadyMap(map, busy, () => pinFeature.getGeometry().getCoordinates());

  // highlights the feature and points the callout at it; null clears both
  const select = (map, feature, coordinate) => {
    selectFeature(map, feature);
    setSelected(feature && { feature, coordinate: feature.getGeometry().getClosestPoint(coordinate) });
  };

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
      if (overlay.getPosition()) { placeCallout(map, overlay, overlay.getPosition()); }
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
      endHandler: (e, feature) => feature.dragEnd?.(feature.getGeometry().getCoordinates()),
    }));

    // in debug mode, under the rows of every menu, and a menu of their own where there is none
    const getDebugItems = (e) => {
      const feature = e.map.getFeaturesAtPixel(e.pixel, {
        layerFilter: (layer) => layer === e.map.get('chainups') || layer === e.map.get('draft'),
      })[0];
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

    map.on('contextmenu', (e) => {
      e.preventDefault();
      hideCallout(overlay);
      menuRef.current.style.left = (e.pixel[0] + 4) + 'px';
      menuRef.current.style.top = (e.pixel[1] + 4) + 'px';

      const debugItems = getDebugItems(e);  // before the items below put a pin there
      const items = layerRef.current === 'chainups' && !busyRef.current ? getChainupItems(e) : [];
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

  // bound once by Map, so only use e.map, refs and state setters here
  const clickHandler = (e) => {
    if (busyRef.current) { return; }

    const feature = e.map.getFeaturesAtPixel(e.pixel, {
      layerFilter: (layer) => layer === e.map.get('chainups'),
    })[0];

    select(e.map, feature || null, e.coordinate);
  };

  // the callout makes room for the message at the bottom of the page, as it comes up, changes or goes
  useEffect(() => {
    if (!map) { return; }

    const observer = new MutationObserver(() => map.dispatchEvent('change:covers'));
    observer.observe(document.querySelector('.alerts'), {
      subtree: true, childList: true, attributes: true, attributeFilter: ['class'],
    });
    return () => observer.disconnect();
  }, [map]);

  // and for the popup of Get data as it grows with what is found, and goes back once that closes
  useEffect(() => { map?.dispatchEvent('change:covers'); }, [map, roadData]);

  // an editor places its own
  const editorOpen = !!pinFeature;
  useEffect(() => {
    if (!callout || editorOpen) { return; }
    placeCallout(map, callout, selected?.coordinate);
  }, [map, callout, selected, editorOpen]);

  // Escape closes one thing at a time: the right-click menu and dialogs take it first, then the
  // popup of Get data, which hides the filters, then those and the callout. The panel closes by
  // its own buttons only
  useEffect(() => {
    if (!callout) { return; }

    const keydown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) { return; }
      if (roadDataRef.current) {
        closeRoadData();
        return;
      }
      if (busyRef.current) { return; }
      if (!filtersRef.current.escape()) { hideCallout(callout); }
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

  // draft pins belong to the chain-up layer
  useEffect(() => {
    if (selectedLayer !== 'chainups') { closeContextMenu(); }
  }, [selectedLayer]);

  // drop selection when filters hide it
  useEffect(() => {
    if (!map || busy) { return; }
    select(map, null);
  }, [filter, selectedLayer]);

  const chainup = selected?.feature.get('raw');
  const isActive = !!chainup && activeChainups.has(chainup.uuid);
  const area = chainup && serviceAreas.find(sa => sa.id === chainup.area);
  // service_areas API excludes districts
  const district = useSelector(state => area && selectDistrictById(state, area.parent));

  // each list only offers what goes with the other's choice, and its own
  const displayedAreas = selectedRoute === 'All roads' ? serviceAreas : serviceAreas.filter(
    sa => sa.id === selectedArea.id || sa.routes?.includes(selectedRoute.id)
  );

  const displayedRoutes = !areaIds ? routes : routes.filter(r => r.id === selectedRoute.id || serviceAreas.some(
    sa => areaIds.has(sa.id) && sa.routes?.includes(r.id)
  ));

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

      <SlidePanel open={busy} side='left' beside onOpened={onOpened} className='mapsetup-editor'>
        { busy &&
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
          <SetupAvalancheAreasLayer visible={selectedLayer === 'avalanche'} />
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
    </div>
  );
}
