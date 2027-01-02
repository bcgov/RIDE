// React
import { createRef } from 'react';

// Internal imports
import { bulkUpdateRcs } from "../shared/data/roadConditions.js";
import AdditionalMessaging from "../events/forms/Additional.jsx";
import { EventForm, getErrorValues, getInitialEvent, INVALID_ADDITIONAL_CHARACTERS } from "../events/forms";
import Preview from "../events/Preview.jsx";
import { IVR_MAX_LENGTH } from "../events/references";
import Button from "../components/shared/Button";
import PanelShell from "../components/shared/PanelShell";
import ConditionPriority from "./ConditionPriority";
import NextUpdate, { NEXT_UPDATE_MISSING } from "./NextUpdate";
import PanelHeading from "./PanelHeading";

// External imports
import { faCircleCheck } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './forms.scss';

const getDefaultNextUpdate = () => {
  const now = new Date();

  // Add 30 minutes buffer - overflow is handled automatically
  now.setMinutes(now.getMinutes() + 30);
  now.setSeconds(0, 0);

  const month = now.getMonth() + 1; // JavaScript months are 0-indexed
  const day = now.getDate();
  const hour = now.getHours();
  const minute = now.getMinutes();
  const year = now.getFullYear();

  // October 1 - April 30 is winter season
  // (month > 9 or month < 5) or (month == 10 and day >= 1) or (month == 4 and day <= 30)
  const inWinterSeason = (month > 9 || month < 5) || (month === 10 && day >= 1) || (month === 4 && day <= 30);
  if (inWinterSeason) {
    const times = [5, 7, 16]; // 5:00, 7:00, 16:00
    const candidates = [];

    const currentMinutes = hour * 60 + minute;

    for (const candidateHour of times) {
      let candidateDay = day;
      let candidateMonth = month;
      let candidateYear = year;

      // If candidate time is <= current time, add 1 day
      const candidateMinutes = candidateHour * 60;
      if (candidateMinutes <= currentMinutes) {
        // Add 1 day - handle month/year rollover
        candidateDay++;
        const daysInMonth = new Date(candidateYear, candidateMonth, 0).getDate();
        if (candidateDay > daysInMonth) {
          candidateDay = 1;
          candidateMonth++;

          if (candidateMonth > 12) {
            candidateMonth = 1;
            candidateYear++;
          }
        }
      }

      // Create date with candidate time (seconds set to 0)
      const candidate = new Date(candidateYear, candidateMonth - 1, candidateDay, candidateHour, 0, 0);
      candidates.push(candidate);
    }

    // Return the minimum (earliest) candidate
    return new Date(Math.min(...candidates.map(d => d.getTime())));

    } else {
    // Use now + 1 day outside of winter season
    const nextDay = new Date(now);
    nextDay.setDate(nextDay.getDate() + 1);
    return nextDay;
  }
}

export function getInitialRc() {
  const rc = getInitialEvent();
  rc.timing.nextUpdate = getDefaultNextUpdate();
  rc.type = 'ROAD_CONDITION'
  rc.showPreview = true;
  rc.showForm = true;
  rc.from_bulk = true;

  return rc;
}

// Side panel to edit the conditions of one or more segments, with its preview at the right.
// Props:
//   segments: the segments to publish to
//   event, dispatch: the road condition being edited
//   previewEvent: the same with what only the preview shows
//   replacesMessages: the segments have different messages, which publishing replaces
//   cancel, callback: called to close it, and with the response once published
//   onFailure: called when publishing fails; some segments may have been saved
//   setAlertContext
export class RcsForm extends EventForm {
  constructor(props) {
    super(props);
    this.state = { ...this.state, saving: false, computed: null };
    this.mapRef = createRef();  // the preview expects one; there is no map here
  }

  componentDidMount() {
    this.formRef.current.focus({ preventScroll: true });
  }

  /* Handlers */
  setComputed = (computed) => this.setState({ computed });

  // Not while publishing, as the result is still to come
  close = () => {
    if (!this.state.saving) { this.props.cancel(); }
  }

  closeOnEscape = (e) => {
    // In a field, or while a row is dragged by keyboard, Escape is for that
    if (e.key !== 'Escape' || e.target.closest('input, select, textarea, .event-row-grip[aria-pressed="true"]')) { return; }
    this.close();
  }

  handleSubmit = () => {
    const { segments, event, callback, onFailure, setAlertContext } = this.props;
    const { saving, computed } = this.state;
    if (saving) { return; }

    const errors = {};

    // Validate at least one condition must be selected
    if (!event.conditions || event.conditions.length === 0) {
      errors['Conditions'] = 'At least one condition must be selected';
    }

    if (event.additional && INVALID_ADDITIONAL_CHARACTERS.test(event.additional)) {
      errors['additional'] = 'Contains unsupported special characters';
    }

    // Validate nextUpdate cannot be null; its card says which part is missing
    const nextUpdate = event.timing.nextUpdate && new Date(event.timing.nextUpdate);
    if (!nextUpdate) {
      errors['nextUpdate'] = NEXT_UPDATE_MISSING;

    } else {
      const now = new Date();
      now.setMinutes(now.getMinutes() + 2); // 2 minutes buffer
      now.setSeconds(0);
      now.setMilliseconds(0);

      if (nextUpdate < now) {
        errors['nextUpdate'] = 'Must be in the future';
      }
    }

    const ivr = computed?.ivr || '';
    if (ivr.length > IVR_MAX_LENGTH) {
      errors['ivr'] = `IVR message exceeds ${IVR_MAX_LENGTH} characters (currently ${ivr.length}).`;
    }

    // Set errors and prevent submission if validation fails
    this.setState({ errors, errorValues: getErrorValues(event) });
    if (Object.keys(errors).length > 0) {
      if (errors['ivr']) { setAlertContext({ message: errors['ivr'] }); }
      return;
    }

    this.setState({ saving: true });
    const form = { ...event, timing: { ...event.timing, nextUpdate: nextUpdate.toISOString() } };

    bulkUpdateRcs(segments.map((seg) => seg.uuid), form).then(({ ok, data }) => {
      if (!ok || !data.data.length) {
        const prefix = data.open511 ? 'Sync to Open511 failed: ' : '';
        const messages = data.open511 || [data.detail || 'Could not save road conditions'];
        setAlertContext({ message: `${prefix}${messages.join('\n')}` });
        onFailure();
        return;
      }

      callback(data);

    }).catch(() => {
      setAlertContext({ message: 'Could not save road conditions' });
      onFailure();

    }).finally(() => this.setState({ saving: false }));
  }

  /* Rendering */
  // Main Component
  render() {
    const { segments, event, previewEvent, replacesMessages, dispatch } = this.props;
    const { saving } = this.state;
    const errors = this.getOpenErrors();

    const single = segments.length === 1;

    return (
      <PanelShell
        ref={this.formRef}
        tabIndex={-1}
        aria-label="Edit road condition"
        className="rcs-form"
        onKeyDown={this.closeOnEscape}
        onClose={this.close}
        barLabel={single ? segments[0].name : `${segments.length} segments selected`}
        bodyScrolls={false}
        bodyClassName="rcs-form-columns"
        footer={<>
          <Button icon={faCircleCheck} bold wide aria-disabled={saving || undefined} onClick={this.handleSubmit}>
            {single ? 'Publish' : `Publish ${segments.length} segments`}
          </Button>

          <Button variant="tertiary" bold aria-disabled={saving || undefined} onClick={this.close}>
            Cancel
          </Button>
        </>}>

        <div className="rcs-form-main">
          <h2 className="rcs-form-title">
            <PanelHeading>Edit road condition</PanelHeading>
          </h2>

          <div className="rcs-form-cards">
            <ConditionPriority errors={errors} event={event} dispatch={dispatch} />

            <AdditionalMessaging
              title={<>Additional messaging <span className="rcs-optional">(optional)</span></>}
              heading="h3"
              hint={replacesMessages && 'The segments have different messages now. Publish replaces them all with this one.'}
              event={event}
              dispatch={dispatch}
              errors={errors} />

            <NextUpdate errors={errors} event={event} dispatch={dispatch} />
          </div>
        </div>

        <div className="rcs-form-preview">
          <Preview
            event={previewEvent}
            mapRef={this.mapRef}
            onComputed={this.setComputed}
            segments={segments} />
        </div>
      </PanelShell>
    );
  }
}

export default RcsForm;
