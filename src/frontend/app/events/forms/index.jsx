import { Component, createRef } from 'react';
import { connect } from 'react-redux';

import * as turf from '@turf/turf';

import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faArrowsRotate, faChevronDown, faCircleCheck, faCircleX, faEye, faTrashCan, faXmark
} from '@fortawesome/pro-regular-svg-icons';

import { set } from '../../slices';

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
  EXTERNAL_FORMS, IMPACTS_FORMS, INTERNAL_FORMS, RESTRICTIONS_FORMS,
  TIMING_FORMS,
} from '../references';

import { g2ll } from "../../components/Map/helpers";
import { addEvent, getVisibility } from '../../components/Map/layers/Events';
import { clearPins } from '../../components/Map/layers/Pins';
import { getCookie } from '../shared';
import { API_HOST, CLEARING_TIMEOUT } from '../../env';
import { AuthContext } from '../../contexts';
import { patch, getNextUpdate, getPendingNextUpdate } from '../../shared/helpers';
import Tabs from '../../shared/Tabs';
import ConfirmDialog from '../../components/shared/ConfirmDialog';
import { FormGroup } from '../../components/shared/FormCard';
import IconButton from '../../components/shared/IconButton';
import PanelShell from '../../components/shared/PanelShell';
import StatusPill from '../../components/shared/StatusPill';
import History from '../History/History';

import './forms.scss';

const ONE_HOUR = 1000 * 60 * 60;

// DBC22-7472: the server's errors for an event in an avalanche area, shown on its Location card
const AVALANCHE_ERRORS = ['avalanche_area', 'avalanche_start', 'avalanche_end'];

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
      nextUpdate: eventType === 'ROAD_CONDITION' ? getNextUpdate() : getLater('Minor'), // DBC22-4451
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

  return authorizedBoundaries.length > 0 && authorizedBoundaries.some((boundary) =>
    turf.booleanPointInPolygon(startCoords, boundary.geometry)
  );
}

// Preview toggle in the form head; greyed out until there is something to preview
export function PreviewToggle({ pressed, disabled, onClick }) {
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

export class EventForm extends Component {
  static contextType = AuthContext;

  // The edit bar shows the saved highway, so it is read again only when another
  // event or version loads, not as the pins move
  static getDerivedStateFromProps(props, state) {
    const { event } = props;
    const savedKey = event.id ? `${event.id} v${event.version}` : null;
    if (savedKey === state.savedKey) { return null; }

    return {
      savedKey,
      savedHighway: event.id ? (event.location?.start?.name || '') : '',
      badTimes: {},
    };
  }

  constructor(props) {
    super(props);
    this.state = {
      errors: {},
      clearing: false,
      // Schedule times typed as text that can't be read, by schedule id and field;
      // kept out of the event so they never reach the payload
      badTimes: {},
    };
    this.formRef = createRef();
  }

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
    // currentTarget is the button even when the click lands on its icon
    const button = e.currentTarget;
    button.disabled = true;
    e.preventDefault();
    const err = {};
    const { event, map, dispatch, visibleLayers, cancel, setAlertContext, computed } = this.props;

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

    // DBC22-7472: an event in an avalanche area sends the area and its two
    // points; the server builds the location, line and tlids from them
    const isAreaEvent = !!form.location.avalanche;

    if (isAreaEvent) {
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
      form.location.avalanche = { area: area || null, start: start || null, end: end || null };
      // a placeholder until the server builds the line; a saved event keeps its own,
      // as the server leaves an event that isn't active as it is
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

    if (form.type === 'Incident') {
      if (!form.timing.nextUpdate && !form.timing.endTime) {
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

    // DBC22-6688 ivr char limit, to be updated to 2000 as Open511 updates
    const ivr = computed?.ivr || '';
    if (ivr.length > 480) {
      err['ivr'] = `IVR message exceeds 480 characters (currently ${ivr.length}).`;
    }

    // submitting existing notes with form gets an error because notes are
    // saved independently of the form, except on event creation where an
    // initial note may be included.
    if (form.id) { form.notes = []; }

    // user is always taken from the request
    delete form.user;
    delete form.segment;

    this.setState({ errors: err });

    let label;
    switch(submitLabel) {
      case 'Publish':
        label = 'published';
        break;
      case 'Update':
        label = 'updated';
        break;
      case 'Clear':
        label = 'cleared';
        break;
      case 'Reject Clear':
        label = 'clearing rejected'
        break;
      default:
        label = 'submitted';
    }

    if (Object.keys(err).length === 0) {
      fetch(`${API_HOST}/api/events${ event.id ? `/${event.id}` : '' }`, {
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
            // the area or a point can't be used: shown on the Location card
            const areaErrors = AVALANCHE_ERRORS.filter((key) => data?.[key]);
            if (areaErrors.length) {
              this.setState({
                errors: Object.fromEntries(areaErrors.map((key) => [key, [data[key]].flat().join(' ')])),
              });
              return;
            }

            const prefix = data?.open511 ? 'Sync to Open511 failed: ' : '';
            const messages = data?.open511 || data?.schedules || [data?.detail || 'Could not save event'];
            console.error(data);
            setAlertContext?.({ message: `${prefix}${messages.join('\n')}` });
            return;
          }

          // a page without the map closes the form and says so itself
          if (this.props.onSaved) {
            this.props.onSaved(data, submitLabel);
            return;
          }

          const event_type = event.type === 'ROAD_CONDITION' ? 'Road condition' : event.type;
          cancel();
          const key = getVisibilityLayer(event);
          dispatch(set({[key]: true}));
          addEvent(data, map, this.props.eventDispatch, visibleLayers);
          this.props.eventDispatch({ type: 'reset form' });
          setAlertContext({
            type: 'success',
            message: `${event_type} successfully ${label}`,
          });
        })
        .finally(() => button.disabled = false);

    } else {
      if (err.ivr) { setAlertContext?.({ message: err.ivr }); }
      console.log('Errors', err);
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

  componentDidUpdate() {
    this.formRef.current?.querySelector('[data-invalid], .error')?.parentNode?.scrollIntoView(true);
  }

  clearEvent = (id) => {
    this.setState({ clearing: false });
    patch(
      `${API_HOST}/api/events/${id}`,
      { status: 'Inactive' },

    ).then((updatedEvent) => {
      const { onCleared } = this.props;
      if (!onCleared) {
        this.props.map.get('events').getSource().get(id).set('raw', updatedEvent);
      }
      this.props.eventDispatch({ type: 'reset form', cancel: true, value: updatedEvent, showPreview: true, showForm: false });
      this.props.setAlertContext({
        type: 'success',
        message: updatedEvent.approved ? 'Event cleared' : 'Event clearing requested',
      });

      // a page without the map takes the cleared event itself
      if (onCleared) {
        onCleared(updatedEvent);
        return;
      }

      clearPins(this.props.map);
      setTimeout(() => {
        const feature = this.props.map.get('events').getSource().get(id);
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
    const { errors, clearing, savedHighway, badTimes } = this.state;

    const { authContext } = this.context;

    // DBC22-7472: located by an avalanche area's points, not by pins
    const isAreaEvent = !!event.location.avalanche;
    const hasLocation = !!event.location.start.name || isAreaEvent;

    const needsApproval = (event?.is_closure || event?.details?.severity === 'Major') && !authContext?.is_approver;

    const canEditStartPoint = canEditStart(event, authContext, serviceAreaBoundaries);

    const pendingNextUpdate = getPendingNextUpdate(event);

    // when creating (but not when editing) incidents or planned events,
    // user may switch types of event
    const switchType = !event.id && !isAreaEvent && CHANGE_TYPE_FORMS.includes(event.type);

    const clearingRequested = this.context.authContext.is_approver && !event.approved && event.status === 'Inactive';

    const cancelButton = (
      <button type="button" className="event-form-btn event-form-btn--plain event-form-cancel" onClick={cancel}>
        <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
        Cancel
      </button>
    );

    let footer = null;
    if (event.showHistory) {
      footer = cancelButton;

    } else if (hasLocation) {
      footer = <>
        { clearingRequested
          ? <>
              <button
                type="button"
                className="event-form-btn event-form-btn--primary"
                onClick={() => this.setState({ clearing: true })}
              ><FontAwesomeIcon icon={faTrashCan} aria-hidden="true" />
                Clear
              </button>

              <button
                type="button"
                className="event-form-btn event-form-btn--plain"
                onClick={(e) => this.handleSubmit(e, 'Reject Clear', { status: 'Active' })}
              ><FontAwesomeIcon icon={faCircleX} aria-hidden="true" />
                Reject Clear
              </button>
            </>
          : <>
              <button
                type="button"
                className="event-form-btn event-form-btn--primary"
                onClick={(e) => this.handleSubmit(e, this.getLabel())}
              ><FontAwesomeIcon icon={faCircleCheck} aria-hidden="true" />
                {this.getLabel()}
              </button>

              { event.id &&
                <button
                  type="button"
                  className="event-form-btn event-form-btn--plain"
                  onClick={() => this.setState({ clearing: true })}
                ><FontAwesomeIcon icon={faTrashCan} aria-hidden="true" />
                  Clear
                </button>
              }
            </>
        }

        { event.id && event.type === 'ROAD_CONDITION' &&
          <button
            type="button"
            className={`event-form-btn event-form-btn--plain ${pendingNextUpdate ? '' : 'disabled'}`}
            aria-disabled={!pendingNextUpdate || undefined}
            onClick={() => {
              if (pendingNextUpdate) {
                patch(
                  `${API_HOST}/api/events/${event.id}`,
                  { timing: { nextUpdate: pendingNextUpdate.toISOString() } },

                ).then((event) => {
                  eventDispatch({ type: 'reset form', cancel: true, value: event, showPreview: true, showForm: false });
                  this.props.setAlertContext({
                    type: 'success',
                    message: 'Event reconfirmed',
                  });

                }).catch((error) => {
                  this.props.setAlertContext?.({ message: error.message });
                });
              }
            }}
          >
            <FontAwesomeIcon icon={faArrowsRotate} aria-hidden="true" />
            Reconfirm
          </button>
        }

        {cancelButton}
      </>;
    }

    const title = <>
      { event.id ? 'Edit' : 'New' }&nbsp;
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
        : getLabel(event.type)
      }
    </>;

    return (
    <div className="form">
      <PanelShell
        as="form"
        id="event-form"
        ref={this.formRef}
        onClose={cancel}
        barLabel={savedHighway}
        barStatus={event.approved === false && <StatusPill />}
        title={title}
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
          className="ride-panel-tabs"
          onChange={(tabName) => {
            eventDispatch({ type: 'show history', show: tabName === 'history' });
          }}>

          { canEditStartPoint &&
            <Tabs.Tab
              name='edit'
              label='Edit event'>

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
                      />
                    }
                  </FormGroup>

                  <FormGroup title="Optional details">
                    { RESTRICTIONS_FORMS.includes(event.type) &&
                      <Restrictions event={event} dispatch={eventDispatch} />
                    }

                    { DELAYS_FORMS.includes(event.type) &&
                      <Delays errors={errors} event={event} dispatch={eventDispatch} />
                    }

                    { event.type &&
                      <AdditionalMessaging
                        event={event}
                        dispatch={eventDispatch}
                        errors={errors}
                        showExternal={EXTERNAL_FORMS.includes(event.type)} />
                    }

                    { INTERNAL_FORMS.includes(event.type) &&
                      <InternalNotes event={event} dispatch={eventDispatch} />
                    }
                  </FormGroup>
                </>}
              </div>
            </Tabs.Tab>
          }

          { event.id &&
            <Tabs.Tab name='history' label='Event history' default={event.showHistory}>
              <History event={event} dispatch={eventDispatch} />
            </Tabs.Tab>
          }
        </Tabs>
      </PanelShell>

      <ConfirmDialog
        open={clearing}
        title={`Clear ${event?.id}`}
        confirmLabel={needsApproval ? 'Submit' : 'Clear event'}
        confirmIcon={faTrashCan}
        onConfirm={() => this.clearEvent(event?.id)}
        onCancel={() => this.setState({ clearing: false })}
      >
        Are you sure you want to { needsApproval ? 'submit this event to be cleared' : 'clear this event'}?
      </ConfirmDialog>
    </div>
    );
  }
}

export default connect()(EventForm);
