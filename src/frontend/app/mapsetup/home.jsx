// React
import { useContext, useEffect, useMemo, useRef, useState } from 'react';

// Navigation
import { useNavigate } from 'react-router';
import { useSelector } from 'react-redux';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCheckCircle, faXmark } from '@fortawesome/pro-regular-svg-icons';

// OpenLayers
import Overlay from 'ol/Overlay';
import { Point } from 'ol/geom';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';

// Internal imports
import Map from '../components/Map';
import { SetupAvalancheAreasLayer, SetupChainUpsLayer, SetupSegmentsLayer } from '../components/Map/layers';
import { chainupFeature } from '../components/Map/layers/SetupChainUps';
import { AlertContext, AuthContext, MapContext } from '../contexts';
import { Drag, selectFeature } from '../components/Map/helpers.js';
import RideFeature from '../components/Map/feature.js';
import ContextMenu from '../events/ContextMenu';
import EditChainUp, { areaLabel, DIRECTIONS } from './EditChainUp';
import Filters from './Filters';
import MapCallout, { placeCallout } from './MapCallout';
import { deleteChainUp, getChainUpEvents, restoreChainUp } from '../shared/data/chainups';
import { selectDistrictById } from '../slices/districts';
import { getServiceAreas } from '../shared/data/organizations';
import { getRoutes } from '../shared/data/segments';
import '../components/shared/modal.scss';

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
  return LAYERS.find((l) => l.key === stored || l.name.toLowerCase() === stored)?.key || 'chainups';
}

export function meta() {
  return [
    { title: 'RIDE Map Settings' },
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

  // the map's one callout and what it points at
  const [ callout, setCallout ] = useState(null);
  const [ selected, setSelected ] = useState(null); // { feature, coordinate }

  // right-click menu and edit panel
  const [ contextMenu, setContextMenu ] = useState([]);
  const [ editing, setEditing ] = useState(null);
  const [ deleting, setDeleting ] = useState(null);
  const [ creating, setCreating ] = useState(null); // { feature: draft pin, panel: bool }
  const menuRef = useRef();
  const filtersRef = useRef();

  // a side panel is open
  const busy = !!(editing || creating?.panel);

  // map handlers are bound once; read current values through refs
  const busyRef = useRef();
  busyRef.current = busy;
  const activeRef = useRef();
  activeRef.current = activeChainups;
  const creatingRef = useRef();
  creatingRef.current = creating;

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
      if (overlay.getPosition()) { placeCallout(map, overlay, overlay.getPosition(), overlay.calloutSide); }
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
        setContextMenu([{
          label: 'Create chain-up',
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
        action: unlessActive(() => {
          select(e.map, feature, e.coordinate);
          setEditing(feature);
        }),
      }, {
        label: 'Delete chain-up',
        action: unlessActive(() => setDeleting(feature)),
      }]);
    };

    map.on('contextmenu', (e) => {
      e.preventDefault();
      hideCallout(overlay);
      // to the right of the pointer, clear of the draft pin
      menuRef.current.style.left = (e.pixel[0] + 23) + 'px';
      menuRef.current.style.top = (e.pixel[1] - 1) + 'px';

      if (layerRef.current === 'chainups' && !busyRef.current) {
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

  // bound once by Map, so only use e.map, refs and state setters here
  const clickHandler = (e) => {
    if (busyRef.current) { return; }

    // clicking away discards an unconfirmed draft pin
    if (creatingRef.current) {
      e.map.get('draft').getSource().clear();
      setCreating(null);
    }

    const feature = e.map.getFeaturesAtPixel(e.pixel, {
      layerFilter: (layer) => layer === e.map.get('chainups'),
    })[0];

    select(e.map, feature || null, e.coordinate);
  };

  // an editor places its own pin tooltip
  const editorOpen = !!(editing || creating);

  useEffect(() => {
    if (!callout || editorOpen) { return; }
    placeCallout(map, callout, selected?.coordinate);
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
    };

    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [map, callout]);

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
    if (creating && !creating.panel && selectedLayer !== 'chainups') { finishCreate(null); }
  }, [selectedLayer]);

  // drop selection when filters hide it
  useEffect(() => {
    if (!map || busy) { return; }
    select(map, null);
  }, [filter, selectedLayer]);

  const chainup = selected?.feature.get('raw');
  const active = !!chainup && activeChainups.has(chainup.uuid);
  const area = chainup && serviceAreas.find(sa => sa.id === chainup.area);
  // service_areas API excludes districts
  const district = useSelector(state => area && selectDistrictById(state, area.parent));

  // each list narrowed by the other choice; the current choice stays listed
  const displayedAreas = selectedRoute === 'All roads' ? serviceAreas : serviceAreas.filter(
    sa => sa.id === selectedArea.id || (sa.routes && sa.routes.includes(selectedRoute.id))
  );

  const displayedRoutes = !areaIds ? routes : routes.filter(r => r.id === selectedRoute.id || serviceAreas.some(
    sa => areaIds.has(sa.id) && sa.routes && sa.routes.includes(r.id)
  ));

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
      label: sa.name,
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

        <MapContext.Provider value={{ map, setMap }}>
          <Map clickHandler={clickHandler} hideSearch>
            <SetupChainUpsLayer filter={filter} visible={selectedLayer === 'chainups'} />
            <SetupSegmentsLayer visible={selectedLayer === 'segments'} />
            <SetupAvalancheAreasLayer visible={selectedLayer === 'avalanche'} />
            <ContextMenu ref={menuRef} options={contextMenu} setContextMenu={setContextMenu} closeOnLeave={false} />
            <Filters ref={filtersRef} sections={filterSections} />
          </Map>
        </MapContext.Provider>
      </div>

      { deleting &&
        <div className='modal-root confirm-delete'>
          <div className='modal-dialog'>
            <div className='modal-backdrop' />

            <div className='modal-outer'>
              <div className='modal-center'>
                <dialog open className='modal-panel' aria-modal='true'>
                  <div className='modal-content'>
                    <div className='modal-header'>
                      <div className='modal-title-container'>
                        <p className='modal-title'>Are you sure you want to delete this Chain-up location?</p>
                      </div>
                    </div>
                  </div>
                  <div className='modal-actions'>
                    <button type='button' className='modal-deactivate-btn' onClick={confirmDelete}>
                      <FontAwesomeIcon icon={faCheckCircle} /> Yes
                    </button>
                    <button type='button' className='modal-cancel-btn' onClick={() => setDeleting(null)}>
                      <FontAwesomeIcon icon={faXmark} /> No
                    </button>
                  </div>
                </dialog>
              </div>
            </div>
          </div>
        </div>
      }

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
    </div>
  );
}
