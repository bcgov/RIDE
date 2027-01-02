import { Component, createRef } from 'react';
import { connect } from 'react-redux';

import * as turf from '@turf/turf';

import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faArrowsRotate, faChevronDown, faCircleCheck, faCircleX, faEye, faPaperPlane, faTrashCan, faXmark
} from '@fortawesome/pro-regular-svg-icons';

import { set } from '../../slices';
import { eventSaved } from '../../slices/events';

import AvalancheLocation from './AvalancheLocation';
import Conditions from './Conditions';
import Details from './Details';
import Delays from './Delays';
import Scheduled from './Schedule';
import { scheduleProblems } from './schedules';
import EventTiming from './Timing';
import Impacts from './Impacts';
import InternalNotes from './Internal';
import Location from './Location';
import Restrictions from './Restrictions';
import AdditionalMessaging from './Additional';
import {
  CHANGE_TYPE_FORMS, CONDITIONS_FORMS, DELAYS_FORMS, DETAILS_FORMS,
  EXTERNAL_FORMS, IMPACTS_FORMS, INTERNAL_FORMS, IVR_MAX_LENGTH,
  RESTRICTIONS_FORMS, TIMING_FORMS,
} from '../references';

import { g2ll } from "../../components/Map/helpers";
import { getVisibility } from '../../components/Map/layers/Events';
import { clearPins } from '../../components/Map/layers/Pins';
import { isDelayAmount } from '../delays';
import { getCookie } from '../shared';
import { API_HOST, CLEARING_TIMEOUT } from '../../env';
import { AuthContext } from '../../contexts';
import { patch, getNextUpdate, getPendingNextUpdate } from '../../shared/helpers';
import Tabs from '../../shared/Tabs';
import Button from '../../components/shared/Button';
import ConfirmDialog from '../../components/shared/ConfirmDialog';
import { FormGroup } from '../../components/shared/FormCard';
import IconButton from '../../components/shared/IconButton';
import PanelShell from '../../components/shared/PanelShell';
import StatusPill from '../../components/shared/StatusPill';
import History from '../History/History';
import { previewStatus } from '../previewStatus';
import { getComputedText } from '../useComputedText';

import './forms.scss';

const ONE_HOUR = 1000 * 60 * 60;
const TOAST_DURATION = 3500;
const LINK_MAX_LENGTH = 200;
// The server's errors for an event in an avalanche area, shown on its Location card
export const AVALANCHE_ERRORS = ['avalanche_area', 'avalanche_start', 'avalanche_end'];
export const INVALID_ADDITIONAL_CHARACTERS = /[<>[\]{}\\|~`!@#$%^&*()_+=]/;

export function getLater(severity) {
  if (!severity) { return null; }
  if (severity.startsWith('Major')) {
    return new Date(Date.now() + ONE_HOUR);
  } else if (severity.startsWith('Minor')) {
    return new Date(Date.now() + ONE_HOUR * 3); // DBC22-5438
  }
  return null;
}

export const days_of_the_week = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export const LOCATION_BLANK = {
  name: null,
  alias: null,
  aliases: [],
  useAlias: true,
  other: null,
  useOther: false,
  nearby: [],
  nearbyPending: false,
  nearbyError: '',
  candidates: [],
  search: '',
  searched: [],
  retrieved: [],
};

export const SCHEDULE_BLANK = {
  type: 'week',
  allDay: true,
  startTime: null,
  endTime: null,
  mon: false,
  tue: false,
  wed: false,
  thu: false,
  fri: false,
  sat: false,
  sun: false,
}


// Planned events have no next update
function getInitialNextUpdate(eventType) {
  if (eventType === 'Planned event') { return null; }
  return eventType === 'ROAD_CONDITION' ? getNextUpdate() : getLater('Minor'); // DBC22-4451
}

export function getInitialEvent(eventType = 'Incident') {
  return {
    showPreview: true,
    showForm: false,
    id: null,
    status: 'Active',
    type: eventType,
    waypoints: [],
    location: {
      start: structuredClone(LOCATION_BLANK),
      end: structuredClone(LOCATION_BLANK),
    },
    details: {
      direction: 'Both directions',
      severity: 'Minor',
      category: null,
      situation: 0,
    },
    impacts: [],
    is_closure: false,
    delays: {
      amount: 0,
      unit: 'minutes',
    },
    restrictions: [],
    conditions: [],
    timing: {
      nextUpdate: getInitialNextUpdate(eventType),
      nextUpdateIsDefault: true,
      endTime: null,
      endTimeTZ: null,
      ongoing: true,
      startTime: null,
      schedules: [],
    },
    additional: '',
    external: { url: '' },
    notes: [],
  }
}


function getLabel(eventType) {
  switch (eventType) {
    case 'Incident':
    case 'Planned event':
    case 'Road condition':
      return eventType.toLowerCase();
    case 'ROAD_CONDITION':
      return 'road condition';
  }
}


export function getVisibilityLayer(event) {
  if (event.is_closure) {
    return 'closures';

  } else if (['Road condition', 'ROAD_CONDITION'].includes(event.type)) {
    return 'roadConditions';

  } else if (event.type === 'CHAIN_UP') {
    return 'chainups';

  } else if (event.timing?.startTime && new Date(event.timing.startTime) > new Date()) {
    return 'future';

  } else if (event.type === 'Incident' || event.type === 'Planned event') {
    return event.details.severity.toLowerCase();
  }
}

// User can only edit events within the service area that contains the event start point.
function canEditStart(event, authContext, serviceAreaBoundaries) {
  if (authContext?.is_approver) { return true; }
  if (!event?.location?.start?.coords || !serviceAreaBoundaries) { return false; }

  const userAreaIds = new Set((authContext?.service_areas || []).map((id) => String(id)));
  const authorizedBoundaries = Object.values(serviceAreaBoundaries || {}).filter((boundary) => (
    boundary?.geometry && userAreaIds.has(String(boundary.id))
  ));

  let startCoords = event.location.start.coords;
  if (Array.isArray(startCoords?.[0])) { startCoords = startCoords[0]; }

  return authorizedBoundaries.some((boundary) =>
    turf.booleanPointInPolygon(startCoords, boundary.geometry)
  );
}

// What each error is about. The errors come from the last attempt to publish,
// so one is dropped once its value is changed
const ERROR_VALUES = {
  direction: (event) => event.details.direction,
  category: (event) => event.details.category,
  // 0 on a new event, and null once a category is chosen: both are empty
  situation: (event) => event.details.situation || null,
  nextUpdate: (event) => event.timing.nextUpdate,
  startTime: (event) => event.timing.startTime,
  endTime: (event) => event.timing.endTime,
  inEffect: (event) => [event.timing.startTime, event.timing.endTime],
  additional: (event) => event.additional,
  external: (event) => event.external?.url,
  avalanche_highway: (event) => event.location.avalanche?.highway,
  avalanche_area: (event) => event.location.avalanche?.area,
  avalanche_start: (event) => event.location.avalanche?.start,
  // with an end point the error is about both, as they must differ and can't overlap an event
  avalanche_end: ({ location: { avalanche } }) => avalanche?.end && [avalanche.start, avalanche.end],
};

export function getErrorValues(event) {
  return Object.fromEntries(
    Object.entries(ERROR_VALUES).map(([key, getValue]) => [key, String(getValue(event))])
  );
}

function getIvrProblem(computed) {
  const length = computed?.ivr.length || 0;
  return length > IVR_MAX_LENGTH ?
    `IVR message exceeds ${IVR_MAX_LENGTH} characters (currently ${length}).` : null;
}

// What can take the focus; a row's grip is not the field with its error
const FOCUSABLE = 'input:not([type="hidden"], :disabled), select:not(:disabled), textarea:not(:disabled), '
  + 'button:not(.event-row-grip, :disabled), [tabindex="0"]:not(.event-row-grip)';

const INVALID_FIELD = ['input', 'select', 'textarea'].map((tag) => `${tag}[aria-invalid="true"]`).join(', ');

// What is marked with a problem. Not in a tab that is closed, nor a handle while the open tab
// has an error itself, as that is in it
const PROBLEM = '[data-invalid], .error:not(.tab-body:not(.open) *, .tabs-handles:has(.active.error) > *)';

// The message of a problem that no field can solve
const MESSAGE = '.ride-field-error[tabindex="-1"]';

// Where to go for a problem in the form: to what is marked with it, or else to what is in or
// beside that, first the one of several fields that is wrong itself
function getProblemField(marked) {
  if (marked.matches(`${FOCUSABLE}, ${MESSAGE}`)) { return marked; }
  return marked.querySelector(INVALID_FIELD) || marked.querySelector(FOCUSABLE)
    || marked.querySelector(MESSAGE) || marked.parentNode.querySelector(FOCUSABLE);
}

// The first buttons of the footer: to save the event, and to clear a saved one. An approver
// clears an event whose clearing was requested, or rejects that
function MainActions({ event, isApprover, submitLabel, className, onSubmit, onClear }) {
  const clearingRequested = isApprover && !event.approved && event.status === 'Inactive';

  if (clearingRequested) {
    return (
      <>
        <Button icon={faTrashCan} bold onClick={onClear}>
          Clear
        </Button>

        <Button
          variant="tertiary"
          icon={faCircleX}
          bold
          onClick={(e) => onSubmit(e, 'Reject Clear', { status: 'Active' })}
        >
          Reject Clear
        </Button>
      </>
    );
  }

  return (
    <>
      <Button
        icon={submitLabel === 'Request approval' ? faPaperPlane : faCircleCheck}
        bold
        className={className}
        onClick={(e) => onSubmit(e, submitLabel)}
      >
        {submitLabel}
      </Button>

      { event.id &&
        <Button variant="tertiary" icon={faTrashCan} bold onClick={onClear}>
          Clear
        </Button>
      }
    </>
  );
}

// Preview toggle in the form head; greyed out until there is something to preview
function PreviewToggle({ pressed, disabled, onClick }) {
  return (
    <IconButton
      icon={faEye}
      label="Preview"
      tooltip={disabled ? 'Choose a start point to preview' : 'Preview'}
      variant="flyout"
      pressed={!!pressed}
      disabled={disabled}
      onClick={onClick} />
  );
}

// Create or edit an event, on the Events map or on a page without a map.
// Props:
//   event, eventDispatch: the event and its reducer's dispatch
//   cancel: closes the form
//   setAlertContext: shows a toast
//   computed: the server's { description, ivr } for the event, null until known. Without it
//     the length of the IVR isn't checked
//   map, visibleLayers, serviceAreaBoundaries, goToFunc: of the Events map. Only an event in
//     an avalanche area can do without a map
//   onSaved: for such a page, called with the saved event, the label of the button used and
//     whether the form is still open. The page then closes the form and shows the toast
//   onCleared: for such a page, called with the cleared event and whether the form is still
//     open, once the Clear dialog has closed and the toast is up. The page closes the form
export class EventForm extends Component {
  static contextType = AuthContext;

  // The edit bar shows the saved highway, so it is read again only when another
  // event loads, not as the pins move. An open one can get a new version, as when it
  // is reconfirmed on the Avalanche page, and keeps what is being edited
  static getDerivedStateFromProps(props, state) {
    const { event } = props;
    const savedKey = event.id || null;
    if (savedKey === state.savedKey) { return null; }

    const { name, lookupFailed } = event.location?.start || {};
    return {
      savedKey,
      savedHighway: event.id && !lookupFailed ? (name || '') : '',
      badTimes: {},
    };
  }

  constructor(props) {
    super(props);
    this.state = {
      errors: {},
      errorValues: {},
      clearing: false,
      reconfirming: false,
      // Schedule times typed as text that can't be read, by schedule id and field;
      // kept out of the event so they never reach the payload
      badTimes: {},
    };
    this.formRef = createRef();
    this.notesRef = createRef();
    this.lastDateProblem = '';
    this.isEndShown = false;  // End time is on, though it may still be empty
  }

  // The form takes the focus as it opens, at its heading, so that Tab goes on in it. Not the
  // whole form: with that focused, no key would scroll it
  componentDidMount() {
    // after the menu it was opened from has given the focus back
    this.focusFrame = requestAnimationFrame(() => {
      const heading = this.formRef.current.querySelector('.ride-panel-title');
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    });
  }

  // The Clear dialog went with the form
  componentWillUnmount() {
    cancelAnimationFrame(this.focusFrame);
    this.onDialogClosed?.();
  }

  // On the page, and not in a panel that is closing
  isOpen() {
    return !!this.formRef.current && !this.formRef.current.closest('[data-slide="closing"]');
  }

  // The errors of the last attempt to publish whose values are still the same
  getOpenErrors() {
    const { errors, errorValues } = this.state;
    const values = getErrorValues(this.props.event);
    return Object.fromEntries(
      Object.entries(errors).filter(([key]) => values[key] === errorValues[key])
    );
  }

  setEndShown = (shown) => { this.isEndShown = shown; };

  // Keeps (or with text null drops) a schedule time that can't be read; no field drops both
  setBadTime = (id, field, text) => {
    this.setState(({ badTimes }) => {
      const times = { ...badTimes[id] };
      if (!field) {
        delete times.startTime;
        delete times.endTime;
      } else if (text == null) {
        delete times[field];
      } else {
        times[field] = text;
      }

      const next = { ...badTimes, [id]: times };
      if (!Object.keys(times).length) { delete next[id]; }
      return { badTimes: next };
    });
  }

  handleSubmit = (e, submitLabel, overrides={}) => {
    // Leaving a date field for this button puts back text that can't be read, so
    // the first click only says so, instead of saving the old date unseen
    const dateProblem = [...this.formRef.current.querySelectorAll('.ride-datetime-problem:not(:empty)')]
      .map((el) => el.textContent).join('\n');
    const isNewProblem = dateProblem && dateProblem !== this.lastDateProblem;
    this.lastDateProblem = dateProblem;
    if (isNewProblem) {
      this.props.setAlertContext?.({ message: dateProblem });
      return;
    }

    // currentTarget is the button even when the click lands on its icon
    const button = e.currentTarget;
    button.disabled = true;
    e.preventDefault();
    const err = {};
    const { event, map, dispatch, cancel, setAlertContext, computed } = this.props;

    const form = {...structuredClone(event), ...overrides};

    // DBC22-6428: Default delays to 0 if null
    if (form.delays && (form.delays.amount == null || form.delays.amount === '')) form.delays.amount = 0;

    const now = new Date();
    now.setMinutes(now.getMinutes() + 2);
    now.setSeconds(0);
    now.setMilliseconds(0);

    // Bulk road conditions use segment geometry; location isn't pin-editable.
    // Don't rebuild geometry from start/end — bulk ends often have coords only
    // (no name), which previously wiped the LineString and cleared the map polygon.
    const isBulkRoadCondition = form.from_bulk &&
      (form.type === 'ROAD_CONDITION' || form.type === 'Road condition');

    // An event in an avalanche area sends the area and its two points; the server
    // builds the location, line and tlids from them
    if (form.location.avalanche) {
      const { highway, area, start, end } = form.location.avalanche;
      if (!highway && !area) { err.avalanche_highway = 'Select a highway'; }
      if (!area) { err.avalanche_area = 'Select an avalanche area'; }
      if (!start) { err.avalanche_start = 'Select a start point'; }
      if (!end) {
        err.avalanche_end = 'Select an end point';
      } else if (start === end) {
        err.avalanche_end = 'Start and end points must be different';
      }

      // the highway and alias are the form's own; the alias goes on the start
      form.location.avalanche = { area, start, end };
      // a placeholder until the server builds the line
      if (!form.geometry && form.location.start.coords) {
        form.geometry = {
          type: "GeometryCollection",
          geometries: [{ type: "Point", coordinates: form.location.start.coords }],
        };
      }

    } else if (!isBulkRoadCondition) {
      form.tlids = new Set();

      const geometries = [{
        type: "Point",
        coordinates: form.location.start.coords,
      }];

      if (form.location.start?.name === 'error') {
        err['Start location'] = 'Start pin must be on a valid road';
      }

      if ([form.location.start, form.location.end].some((point) => point?.name === 'pending')) {
        err.lookup = 'The road is still being looked up. Try again in a moment.';
      }

      if (form.location.end?.name) {

        if (form.location.end?.name === 'error') {
          err['End location'] = 'End pin must be on a valid road';
        } else {
          geometries.push({
            type: "Point",
            coordinates: form.location.end.coords,
          });
          let route = map.route.getGeometry().getCoordinates();
          if (route.length === 0) {
            route = event?.geometry?.geometries[2]?.coordinates;
          } else {
            route = route.map((pair) => g2ll(pair));
          }
          form.tlids = new Set((map.route.get('tlids') || []));

          geometries.push({
            type: "Linestring",
            coordinates: route,
          });
        }
      } else if (form.type !== 'Road condition' && form.type === 'ROAD_CONDITION' && !form.segment) {
        err['End location'] = 'An end location is required';
      } else {
        form.location.end = null;
      }
      form.geometry = {
        type: "GeometryCollection",
        geometries,
      };

      if (form.location.start.DIGITAL_ROAD_ATLAS_LINE_ID) {
        form.tlids.add(form.location.start.DIGITAL_ROAD_ATLAS_LINE_ID);
      }
      if (form.location.end?.DIGITAL_ROAD_ATLAS_LINE_ID) {
        form.tlids.add(form.location.end.DIGITAL_ROAD_ATLAS_LINE_ID);
      }
      form.tlids = [...form.tlids];
    }

    if (form.location.start?.candidates) {
      delete form.location.start.candidates;
    }
    if (form.location.end?.candidates) {
      delete form.location.end.candidates;
    }

    if (form.type !== 'Road condition' && form.type !== 'ROAD_CONDITION') {
      if (!form.details.direction) { err.direction = 'You must set a direction'; }
      if (!form.details.severity) { err.severity = 'You must set a severity'; }
      if (!form.details.category) { err.category = 'You must set a category'; }
      if (!form.details.situation) { err.situation = 'You must set a situation'; }
    } else if (form.conditions.length === 0) {
      err['Conditions'] = 'Must include at least one';
    }

    if (form.additional && INVALID_ADDITIONAL_CHARACTERS.test(form.additional)) {
      err.additional = 'Contains unsupported special characters';
    }

    if (!isDelayAmount(form.delays?.amount)) { err.delays = 'Enter a whole number'; }

    if (form.type === 'Incident') {
      if (this.isEndShown && !form.timing.endTime) { err.endTime = 'Select an end time'; }

      if (!form.timing.nextUpdate && !form.timing.endTime && !this.isEndShown) {
        err['Manage Timing By'] = 'Must set one or both';
      } else {
        if (form.timing.nextUpdate) {
          const nextUpdate = new Date(form.timing.nextUpdate);
          if (nextUpdate < now) {
            err['nextUpdate'] = 'Must be in the future';
          } else {
            form.timing.nextUpdate = nextUpdate.toISOString();
          }
        }
        if (form.timing.endTime) {
          const endTime = new Date(form.timing.endTime);
          if (endTime < now) {
            err['endTime'] = 'Must be in the future';
          } else {
            form.timing.endTime = endTime.toISOString();
          }
        }
      }
      form.timing.startTime = null;
      form.timing.schedules = [];
    } else if (form.type === 'Planned event') {
      form.timing.nextUpdate = null;
      // An empty end date means ongoing
      form.timing.ongoing = !form.timing.endTime;
      if (!form.timing.startTime) {
        err.startTime = 'Must set start date';
      }
      if (form.timing.startTime && form.timing.endTime) {
        const start = new Date(form.timing.startTime);
        const end = new Date(form.timing.endTime);
        if (end < start) {
          err.inEffect = 'End date cannot be earlier than start date';
        }
      }

      if (form.timing.startTime) {
        form.timing.startTime = form.timing.startTime.toISOString();
      }
      if (!form.timing.ongoing && form.timing.endTime) {
        form.timing.endTime = form.timing.endTime.toISOString();
      } else {
        form.timing.endTime = null;
      }

      // Problems by index, as the Schedule card shows them
      const problems = scheduleProblems(form.timing.schedules, Object.keys(this.state.badTimes));
      if (problems.some((problem) => problem.message)) { err.schedules = problems; }
    } else if (form.type === 'Road Condition' || form.type === 'ROAD_CONDITION') {
      form.type = 'ROAD_CONDITION';
      if (form.timing.nextUpdate) {
        const nextUpdate = new Date(form.timing.nextUpdate);
        if (nextUpdate < now) {
          err['nextUpdate'] = 'Must be in the future';
        } else {
          form.timing.nextUpdate = nextUpdate.toISOString();
        }
      } else {
        err['nextUpdate'] = 'Next update time is required';
      }
      form.timing.startTime = null;
      form.timing.schedules = [];
    }

    const parts = form.external?.url?.split('//').filter(Boolean);
    if (parts.length === 1 ||
        (parts[0] && !['http:', 'https:'].includes(parts[0].toLowerCase()))) {
      err['external'] = 'Must be a valid link';
    }

    // As much as the server can store
    if (!err.external && form.external?.url?.length > LINK_MAX_LENGTH) {
      err.external = `Must be ${LINK_MAX_LENGTH} characters or fewer`;
    }

    const ivrProblem = getIvrProblem(computed);
    if (ivrProblem) { err['ivr'] = ivrProblem; }

    // submitting existing notes with form gets an error because notes are
    // saved independently of the form, except on event creation where an
    // initial note may be included. One still in its text box is saved below.
    // A note box left empty is not a note.
    form.notes = form.id ? [] : form.notes.filter((note) => note.text.trim());

    // user is always taken from the request
    delete form.user;
    delete form.segment;

    this.setState({ errors: err, errorValues: getErrorValues(event) });

    const message = {
      'Publish': 'Event published',
      'Update': 'Event updated',
      'Reject Clear': 'Clearing rejected',
    }[submitLabel] || 'Event submitted';

    if (Object.keys(err).length === 0) {
      const save = () => fetch(event.id ? `${API_HOST}/api/events/${event.id}` : `${API_HOST}/api/events`, {
        method: event.id ? 'PUT' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRFToken': getCookie('csrftoken')
        },
        credentials: 'include',
        body: JSON.stringify(form),

      }).then(response => response.json().then(data => ({ ok: response.ok, data })))
        .then(({ ok, data }) => {
          if (!ok) {
            const areaErrors = AVALANCHE_ERRORS.filter((key) => data?.[key])
              .map((key) => [key, [data[key]].flat().join(' ')]);
            if (areaErrors.length && this.isOpen()) {
              this.setState({ errors: Object.fromEntries(areaErrors), errorValues: getErrorValues(event) });
              return;
            }

            const prefix = data?.open511 ? 'Sync to Open511 failed: ' : '';
            const messages = data?.open511 || data?.schedules ||
              (areaErrors.length ? areaErrors.map(([, text]) => text) : [data?.detail || 'Could not save event']);
            console.error(data);
            setAlertContext?.({ message: `${prefix}${messages.join('\n')}` });
            // A link that only the server finds fault with
            if (data?.link) { this.setState({ errors: { external: 'Must be a valid link' } }); }
            return;
          }

          if (this.props.onSaved) {
            this.props.onSaved(data, submitLabel, this.isOpen());
            return;
          }

          // Cancelled in the meantime, another event may be open
          if (this.isOpen()) { cancel(null, data.id); }
          const key = getVisibilityLayer(event);
          dispatch(set({[key]: true}));
          dispatch(eventSaved(data));
          setAlertContext({ type: 'success', message, duration: TOAST_DURATION });
        })
        .catch((error) => {
          console.error(error);
          setAlertContext?.({ message: 'Could not save event' });
        });

      // Not known yet after a change, such as one made by leaving a field for this button
      const getText = computed === null ? getComputedText(event) : Promise.resolve(computed);
      // Can't fail: the text is empty when it can't be had, and save shows its own errors
      void getText.then(async (text) => {
        const problem = getIvrProblem(text);
        if (problem) {
          setAlertContext?.({ message: problem });
          return;
        }

        // A note that can't be saved says so, and stays in its box with the form open
        const isNoteSaved = await (this.notesRef.current?.saveOpen() ?? true);
        if (isNoteSaved) { await save(); }
      }).finally(() => {
        button.disabled = false;
        // Turning the button off took its focus, which goes back unless a field has it by now
        requestAnimationFrame(() => {
          if (this.isOpen() && document.activeElement === document.body) { button.focus({ preventScroll: true }); }
        });
      });

    } else {
      if (err.lookup || err.ivr) { setAlertContext?.({ message: err.lookup || err.ivr }); }
      button.disabled = false;
    }
  }

  getLabel = () => {
    const { event } = this.props;
    const { authContext } = this.context;

    if (authContext.is_approver) {
      if (!event.approved && event.status === 'Inactive') { return 'Clear'; }
      return event.id ? 'Update' : 'Publish';

    } else if (event.details.severity.startsWith('Minor') && !event.is_closure && !event.was_closure) {
      return event.id ? 'Update' : 'Publish';
    }

    return 'Request approval';
  }

  componentDidUpdate(prevProps, prevState) {
    // Only as problems are found, so fixing one of several doesn't jump back to the first
    if (prevState.errors === this.state.errors) { return; }
    const marked = this.formRef.current?.querySelector(PROBLEM);
    if (!marked) { return; }

    const box = marked.parentNode;
    // With the card's heading, where the problem is right under it
    (box.matches('.ride-form-card-body') ? box.parentNode : box).scrollIntoView(true);
    // After the key press on the button, as Enter would still type a new line in a text area
    cancelAnimationFrame(this.focusFrame);
    this.focusFrame = requestAnimationFrame(() => getProblemField(marked)?.focus({ preventScroll: true }));
  }

  clearEvent = (id) => {
    // The form stays until its dialog has faded out
    const dialogClosed = new Promise((resolve) => { this.onDialogClosed = resolve; });
    this.setState({ clearing: false });

    Promise.all([
      patch(`${API_HOST}/api/events/${id}`, { status: 'Inactive' }),
      dialogClosed,

    ]).then(([updatedEvent]) => {
      const { onCleared } = this.props;
      if (onCleared) {
        this.props.setAlertContext({ type: 'success', message: 'Event cleared' });
        onCleared(updatedEvent, this.isOpen());
        return;
      }

      this.props.dispatch(eventSaved(updatedEvent));
      if (this.isOpen()) {
        clearPins(this.props.map);
        this.props.eventDispatch({ type: 'reset form', cancel: true, value: updatedEvent, showPreview: true, showForm: false });
      }
      this.props.setAlertContext({
        type: 'success',
        message: updatedEvent.approved ? 'Event cleared' : 'Event clearing requested',
        duration: TOAST_DURATION,
      });
      setTimeout(() => {
        const feature = this.props.map.get('events').getSource().get(id);
        if (!feature) { return; }
        feature.set('visible', getVisibility(updatedEvent, this.props.visibleLayers));
        feature.updateStyles();
        feature.changed();
      }, CLEARING_TIMEOUT + 1000);

    }).catch((error) => {
      this.props.setAlertContext?.({ message: error.message });
    });
  }

  render() {
    const { event, eventDispatch, cancel, goToFunc, serviceAreaBoundaries } = this.props;
    const { clearing, reconfirming, savedHighway, badTimes } = this.state;
    const errors = this.getOpenErrors();

    const { authContext } = this.context;

    // Located by the points of an avalanche area, not by pins
    const isAreaEvent = !!event.location.avalanche;
    const hasLocation = isAreaEvent || !!event.location.start.name;

    const needsApproval = (event?.is_closure || event?.details?.severity === 'Major') && !authContext?.is_approver;

    const canEditStartPoint = canEditStart(event, authContext, serviceAreaBoundaries);

    const pendingNextUpdate = getPendingNextUpdate(event);

    // when creating (but not when editing), user may switch types of event
    const switchType = !event.id && !isAreaEvent && CHANGE_TYPE_FORMS.includes(event.type);

    const submitLabel = this.getLabel();

    const status = event.id && previewStatus(event);

    // Creating has two actions, as equal halves; editing has more, at their own widths
    const half = event.id ? '' : 'event-form-half';

    const cancelButton = (
      <Button variant="tertiary" icon={faXmark} bold className={`event-form-cancel ${half}`} onClick={cancel}>
        Cancel
      </Button>
    );

    let footer = null;
    if (event.showHistory || !canEditStartPoint) {
      footer = cancelButton;

    } else if (hasLocation) {
      footer = <>
        <MainActions
          event={event}
          isApprover={authContext.is_approver}
          submitLabel={submitLabel}
          className={half}
          onSubmit={this.handleSubmit}
          onClear={() => this.setState({ clearing: true })} />

        { event.id && event.type === 'ROAD_CONDITION' &&
          <Button
            variant="tertiary"
            icon={faArrowsRotate}
            bold
            aria-disabled={!pendingNextUpdate || reconfirming || undefined}
            onClick={() => {
              if (pendingNextUpdate && !reconfirming) {
                this.setState({ reconfirming: true });
                patch(
                  `${API_HOST}/api/events/${event.id}`,
                  { timing: { nextUpdate: pendingNextUpdate.toISOString() } },

                ).then((event) => {
                  this.props.dispatch(eventSaved(event));
                  if (this.isOpen()) {
                    clearPins(this.props.map);
                    eventDispatch({ type: 'reset form', cancel: true, value: event, showPreview: true, showForm: false });
                  }
                  this.props.setAlertContext({
                    type: 'success',
                    message: 'Event reconfirmed',
                    duration: TOAST_DURATION,
                  });

                }).catch((error) => {
                  this.props.setAlertContext?.({ message: error.message });
                }).finally(() => this.setState({ reconfirming: false }));
              }
            }}
          >
            Reconfirm
          </Button>
        }

        {cancelButton}
      </>;
    }

    const typeLabel = isAreaEvent ? `avalanche ${getLabel(event.type)}` : getLabel(event.type);
    const title = <>
      { event.id ? 'Edit' : 'Create' }&nbsp;
      { switchType
        ? <span className="event-form-type">
            <select
              aria-label="Event type"
              value={event.type}
              onChange={(e) => eventDispatch({ type: 'set type', value: { type: e.target.value } })}
            >
              { CHANGE_TYPE_FORMS.map((t) => {
                return <option key={t} value={t}>{getLabel(t)}</option>
              })}
            </select>
            <FontAwesomeIcon icon={faChevronDown} aria-hidden="true" />
          </span>
        : typeLabel
      }
    </>;

    return (
    <div className="form">
      <PanelShell
        as="form"
        id="event-form"
        ref={this.formRef}
        // Enter on a radio tile submits the form, which would reload the page
        onSubmit={(e) => e.preventDefault()}
        onInput={(e) => {
          // the same text typed again is a new problem
          if (e.target.closest('.ride-datetime-field')) { this.lastDateProblem = ''; }
        }}
        onClose={event.id || isAreaEvent ? cancel : undefined}
        barLabel={savedHighway}
        barStatus={status && <StatusPill status={status} />}
        title={title}
        tabbed={!!event.id}
        subtitle={event.id && `${event.id} v${event.version}`}
        actions={
          <PreviewToggle
            pressed={event.showPreview}
            disabled={!event.location.start.name}
            onClick={() => eventDispatch({ type: 'set', value: { showPreview: !event.showPreview } })} />
        }
        bodyScrolls={false}
        footer={footer}>

        <Tabs
          label='Event form'
          cropped
          className="ride-panel-tabs"
          hideSingleTabHandle={!event.id}
          onChange={(tabName) => {
            eventDispatch({ type: 'show history', show: tabName === 'history' });
          }}>

          { canEditStartPoint &&
            <Tabs.Tab
              name='edit'
              label='Edit event'
              default={!event.showHistory}>

              <div className="event-form-body">
                { hasLocation && <>
                  <FormGroup title="Basic information">
                    { isAreaEvent
                      ? <AvalancheLocation
                          errors={errors}
                          event={event}
                          dispatch={eventDispatch}
                          readOnly={!authContext?.is_approver} />
                      : <Location errors={errors} event={event} dispatch={eventDispatch} goToFunc={goToFunc} map={this.props.map} />
                    }

                    { DETAILS_FORMS.includes(event.type) &&
                      <Details
                        errors={errors}
                        event={event}
                        dispatch={eventDispatch}
                        lockedCategory={isAreaEvent ? 'Avalanche' : undefined} />
                    }

                    { IMPACTS_FORMS.includes(event.type) &&
                      <Impacts event={event} dispatch={eventDispatch} />
                    }

                    { CONDITIONS_FORMS.includes(event.type) &&
                      <Conditions errors={errors} event={event} dispatch={eventDispatch} />
                    }

                    { event?.type === 'Planned event' &&
                      <Scheduled
                        errors={errors}
                        event={event}
                        dispatch={eventDispatch}
                        badTimes={badTimes}
                        setBadTime={this.setBadTime}
                      />
                    }

                    { TIMING_FORMS.includes(event.type) &&
                      <EventTiming
                        errors={errors}
                        event={event}
                        dispatch={eventDispatch}
                        isRoadCondition={CONDITIONS_FORMS.includes(event.type)}
                        onEndShown={this.setEndShown}
                      />
                    }
                  </FormGroup>

                  <FormGroup title="Optional details">
                    { RESTRICTIONS_FORMS.includes(event.type) &&
                      <Restrictions event={event} dispatch={eventDispatch} />
                    }

                    { DELAYS_FORMS.includes(event.type) &&
                      <Delays event={event} dispatch={eventDispatch} />
                    }

                    { event.type &&
                      <AdditionalMessaging
                        event={event}
                        dispatch={eventDispatch}
                        errors={errors}
                        showExternal={EXTERNAL_FORMS.includes(event.type)} />
                    }

                    { INTERNAL_FORMS.includes(event.type) &&
                      <InternalNotes ref={this.notesRef} event={event} dispatch={eventDispatch} />
                    }
                  </FormGroup>
                </>}
              </div>
            </Tabs.Tab>
          }

          { event.id &&
            <Tabs.Tab name='history' label='View history' default={event.showHistory}>
              <History event={event} dispatch={eventDispatch} />
            </Tabs.Tab>
          }
        </Tabs>
      </PanelShell>

      <ConfirmDialog
        open={clearing}
        title={`Clear ${event?.id}?`}
        confirmLabel={needsApproval ? 'Submit' : 'Clear event'}
        confirmIcon={faTrashCan}
        danger
        onConfirm={() => this.clearEvent(event?.id)}
        onCancel={() => this.setState({ clearing: false })}
        onClosed={() => this.onDialogClosed?.()}
      >
        Are you sure you want to { needsApproval ? 'submit this event to be cleared' : 'clear this event'}?
      </ConfirmDialog>
    </div>
    );
  }
}

export default connect()(EventForm);
