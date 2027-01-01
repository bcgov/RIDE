// React
import { useContext, useEffect, useRef, useState } from 'react';

// Navigation
import { useSelector, useDispatch } from 'react-redux';

// Internal imports
import { set, setDebugging } from '../slices';
import { DebuggingContext } from '../contexts';
import Button from '../components/shared/Button';
import IconButton from '../components/shared/IconButton';
import Tabs from '../shared/Tabs';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faArrowsRotate, faDiamond } from '@fortawesome/pro-regular-svg-icons';
import {
  faBug, faCalendarDays, faClockRotateLeft, faGameBoardSimple, faLayer, faLayerGroup, faLink,
  faSignPosts, faToggleOn, faXmark,
} from '@fortawesome/pro-solid-svg-icons';

// Static assets
import incidentMajorActiveStatic from './icons/majorincident-default-static.svg';
import incidentMajorClosureActiveStatic from './icons/closure-default-static.svg';
import plannedMajorActiveStatic from './icons/majordelay-default-static.svg';
import plannedMajorFutureActiveStatic from './icons/majorfuture-default-static.svg';
import incidentMinorActiveStatic from './icons/minorincident-default-static.svg';
import plannedMinorActiveStatic from './icons/minordelay-default-static.svg';
import plannedMinorFutureActiveStatic from './icons/minorfuture-default-static.svg';
import chainupActiveStatic from './icons/chainup-default-static.svg';
import roadconditionActiveStatic from './icons/roadcondition-default-static.svg';
import dmsStatic from './icons/dms-static.svg';

// Styling
import './Layers.scss';

// Icons the design draws differently from Font Awesome's
const drawIcon = (iconName, width, height, path) => (
  { prefix: 'ride', iconName, icon: [width, height, [], '', path] }
);

const closure = drawIcon('closure', 18, 18,
  'M9 0a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM5 8h8a1 1 0 0 1 1 1v1a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-1a1 1 0 0 1 1-1z');

const minor = drawIcon('minor', 14, 11,
  'M1.7 0H12.3A1.7 1.7 0 0 1 13.694 2.672L8.394 10.272A1.7 1.7 0 0 1 5.606 10.272L.306 2.672A1.7 1.7 0 0 1 1.7 0z'
    + 'M2.275 2L7 8.775L11.725 2z');

// With a knob as large as the one of faToggleOn
const toggleOff = drawIcon('toggle-off', 576, 512,
  'M384 128a128 128 0 0 1 0 256H192a128 128 0 0 1 0-256zM576 256A192 192 0 0 0 384 64H192a192 192 0 0 0 0 384h192A192 192 0 0 0 576 256z'
    + 'M192 352a96 96 0 1 0 0-192a96 96 0 1 0 0 192z');

const LAYERS = {
  'Delays': {
    closures: {icon: closure, className: 'closures', label: 'Closures'},
    major: {icon: faDiamond, className: 'major', label: 'Major events'},
    minor: {icon: minor, className: 'minor', label: 'Minor events'},
    future: {icon: faCalendarDays, label: 'Future events'},
    cleared7: {icon: faClockRotateLeft, label: 'Cleared events'},
  },
  'Conditions and features': {
    roadConditions: {icon: faGameBoardSimple, className: 'road-conditions', label: 'Road conditions'},
    dms: {icon: faSignPosts, className: 'dms', label: 'Dynamic message signs'},
  },
  'Commercial vehicles': {
    chainups: {icon: faLink, label: 'Chain-ups in effect'},
  },
  'Boundaries': {
    serviceAreas: {icon: faLayer, label: 'Service areas'},
    districts: {icon: faLayerGroup, label: 'Districts'},
  }
}

export const defaultLayers = Object.values(LAYERS)
  .flatMap((section) => Object.keys(section))
  .reduce((acc, curr) => {
    acc[curr] = !['cleared7', 'dms', 'serviceAreas', 'districts'].includes(curr);
    return acc;
  }, {});

const areDefault = (layers) => Object.entries(defaultLayers).every(([key, value]) => !!layers[key] === value);

// One row of the panel: the whole row is the switch
function LayerSwitch({ icon, className, label, checked, onChange }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={!!checked}
      className={`layer-switch ${className || ''}`}
      onClick={() => onChange(!checked)}>
      <span className="layer-icon"><FontAwesomeIcon icon={icon} aria-hidden="true" /></span>
      <span className="layer-label">{label}</span>
      <FontAwesomeIcon className="layer-toggle" icon={checked ? faToggleOn : toggleOff} aria-hidden="true" />
    </button>
  );
}

function Legend() {
  return (
    <div className='legend'>
      <h3>Major delays</h3>
      <p>Expect delays of 30 minutes or more</p>

      <div className='option major'>
        <img src={incidentMajorClosureActiveStatic} alt="" />Closures
      </div>
      <p>Travel is not possible in one or both directions on this road. Find an alternate route or detour if possible.</p>

      <div className='option major'>
        <img src={incidentMajorActiveStatic} alt="" />Incident
      </div>
      <p>An unexpected occurrence on the road that contributes to major delays.</p>

      <div className='option major'>
        <img src={plannedMajorActiveStatic} alt="" />Delay
      </div>
      <p>A planned for and expected delay that&apos;s typically part of anticipated road work or construction.</p>

      <div className='option major'>
        <img src={plannedMajorFutureActiveStatic} alt="" />Future event
      </div>
      <p>A planned for and expected event, typically part of anticipated road work or construction, that will occur sometime in the future that will contribute to major delays.</p>

      <h3>Minor delays</h3>
      <p>Expect delays of 30 minutes or less</p>

      <div className='option minor'>
        <img src={incidentMinorActiveStatic} alt="" />Incident
      </div>
      <p>An unexpected occurrence on the road that contributes to minor delays</p>

      <div className='option minor'>
        <img src={plannedMinorActiveStatic} alt="" />Delay
      </div>
      <p>A planned for and expected delay that&apos;s typically part of anticipated road work or construction.</p>

      <div className='option minor'>
        <img src={plannedMinorFutureActiveStatic} alt="" />Future event
      </div>
      <p>A planned for and expected event, typically part of anticipated road work or construction, that will occur sometime in the future and could contribute to minor delays.</p>

      <h3>Cleared</h3>

      <div className='option'>
        <FontAwesomeIcon icon={faClockRotateLeft} aria-hidden="true" />Cleared events
      </div>
      <p>This option is unique to RIDE and is not available on DriveBC. Displays all the Incidents and Planned Events that have been removed from DriveBC in the last 7 days. Cleared events are shown on DriveBC as cleared for 15 minutes after they have been set to the cleared state (afterwards they are no longer shown on DriveBC).</p>

      <h3>Conditions and features</h3>

      <div className='option minor'>
        <img src={roadconditionActiveStatic} alt="" />Road conditions
      </div>
      <p>States of the road that may impact drivability.</p>

      <div className='option minor'>
        <img src={dmsStatic} alt="" />Dynamic message signs
      </div>
      <p>Digital traffic signs that communicate travel information to drivers.</p>

      <h3>Commercial vehicles</h3>

      <div className='option'>
        <img src={chainupActiveStatic} alt="" />Chain-ups in effect
      </div>
      <p>Segments of the highway that require commercial vehicles over 11,794 kg to have chains on in order to use the highway.</p>
    </div>
  );
}

// The map's options panel, or the button that opens it. The open tab is
// remembered between visits; nothing is stored while the panel is closed.
// Props:
//   coveredEvent: the open event, when the panel would cover it; the panel then starts closed
export default function Layers({ coveredEvent }) {
  /* Hooks */
  const dispatch = useDispatch();
  const visibleLayers = useSelector(state => state.visibleLayers);
  const debugging = useSelector(state => state.debugging);
  const debuggingIsOn = useContext(DebuggingContext);

  // Refs
  const openRef = useRef();
  const closeRef = useRef();
  const titleRef = useRef();
  const toggled = useRef(false);

  // States
  const [tab, setTab] = useState(coveredEvent ? null : localStorage.getItem('tab open'));
  const isOpen = !!tab;

  // Effects
  // The button just pressed is gone, so focus goes to the one that undoes it
  useEffect(() => {
    if (toggled.current) { (isOpen ? closeRef : openRef).current.focus(); }
    toggled.current = false;
  }, [isOpen]);

  useEffect(() => {
    setTab(coveredEvent ? null : localStorage.getItem('tab open'));
  }, [coveredEvent]);

  /* Handlers */
  const changeTab = (tab) => {
    if (tab) {
      localStorage.setItem('tab open', tab);
    } else {
      localStorage.removeItem('tab open');
    }
    setTab(tab);
  };

  const toggle = (tab) => {
    toggled.current = true;
    changeTab(tab);
  };

  // Reset goes once it is pressed, so the title takes the focus. From there, Tab goes on to Close
  const reset = () => {
    titleRef.current.focus();
    dispatch(set(defaultLayers));
  };

  /* Rendering */
  const onLayersTab = tab !== 'legend' && !(tab === 'debugging' && debuggingIsOn);

  // Main Component
  if (!isOpen) {
    return (
      <Button
        className="layers-open"
        variant="secondary"
        size="xsmall"
        bold
        icon={faLayerGroup}
        buttonRef={openRef}
        onClick={() => toggle('layers')}>
        Map layers
      </Button>
    );
  }

  return (
    <section className="layers-control" aria-labelledby="map-options-title">
      <div className="layers-head">
        <span className="layers-head-icon"><FontAwesomeIcon icon={faLayerGroup} aria-hidden="true" /></span>
        <h2 id="map-options-title" ref={titleRef} tabIndex={-1}>Map options</h2>

        {onLayersTab && !areDefault(visibleLayers) &&
          <Button
            className="layers-reset"
            variant="tertiary"
            bold
            icon={faArrowsRotate}
            aria-label="Reset layers"
            onClick={reset}>
            Reset
          </Button>
        }

        <IconButton
          icon={faXmark}
          label="Close map options"
          tooltip="Close"
          buttonRef={closeRef}
          onClick={() => toggle(null)} />
      </div>

      <Tabs label="Map options" cropped onChange={changeTab}>
        <Tabs.Tab name="layers" label="Layers">
          {Object.entries(LAYERS).map(([group, layers]) => (
            <fieldset key={group} className="layers-group" aria-label={group}>
              <h3>{group}</h3>

              <div className="layers-rows">
                {Object.entries(layers).map(([key, layer]) => (
                  <LayerSwitch
                    key={key}
                    {...layer}
                    checked={visibleLayers[key]}
                    onChange={(value) => dispatch(set({[key]: value}))} />
                ))}
              </div>
            </fieldset>
          ))}
        </Tabs.Tab>

        <Tabs.Tab name="legend" label="Legend" default={tab === 'legend'}>
          <Legend />
        </Tabs.Tab>

        {debuggingIsOn &&
          <Tabs.Tab name="debugging" label="Debugging" default={tab === 'debugging'}>
            <div className="layers-rows">
              <LayerSwitch
                icon={faBug}
                label="Show alternate routes"
                checked={debugging.alternateRoutes}
                onChange={(value) => dispatch(setDebugging({alternateRoutes: value}))} />
            </div>
          </Tabs.Tab>
        }
      </Tabs>
    </section>
  );
}
