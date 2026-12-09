// React
import React from 'react';
import { connect } from 'react-redux';

// Internal imports
import { bulkUpdateRcs } from "../shared/data/roadConditions.js";
import Conditions from "../events/forms/Conditions.jsx";
import EventTiming from "../events/forms/Timing.jsx";
import AdditionalMessaging from "../events/forms/Additional.jsx";
import {
  EventForm, getInitialEvent, INVALID_ADDITIONAL_CHARACTERS, PreviewToggle
} from "../events/forms";
import { FormGroup } from "../components/shared/FormCard";
import PanelShell from "../components/shared/PanelShell";

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleCheck, faXmark } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './forms.scss';
import {convertToDateTimeLocalString as convert} from "../components/Map/helpers.js";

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
    const minCandidate = new Date(Math.min(...candidates.map(d => d.getTime())));
    return convert(minCandidate);

    } else {
    // Use now + 1 day outside of winter season
    const nextDay = new Date(now);
    nextDay.setDate(nextDay.getDate() + 1);
    return convert(nextDay);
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

export class RcsForm extends EventForm {
  /* Handlers */
  handleSubmit = (e) => {
    // currentTarget is the button even when the click lands on its icon
    const button = e.currentTarget;
    button.disabled = true;
    e.preventDefault();
    const { segPks, event, callback, setAlertContext, computed } = this.props;
    const errors = {};

    // Validate nextUpdate time cannot be null
    if (!event.timing.nextUpdate) {
      errors['nextUpdate'] = 'Next update time is required';
    }

    // Validate at least one condition must be selected
    if (!event.conditions || event.conditions.length === 0) {
      errors['Conditions'] = 'At least one condition must be selected';
    }

    if (event.additional && INVALID_ADDITIONAL_CHARACTERS.test(event.additional)) {
      errors['additional'] = 'Contains unsupported special characters';
    }

    if (event.timing.nextUpdate) {
      const now = new Date();
      now.setMinutes(now.getMinutes() + 2); // 2 minutes buffer
      now.setSeconds(0);
      now.setMilliseconds(0);

      const nextUpdateDt = new Date(event.timing.nextUpdate);
      if (nextUpdateDt < now) {
        errors['nextUpdate'] = 'Must be in the future';
      }

      event.timing.nextUpdate = nextUpdateDt.toISOString();
    }

    // DBC22-6688 ivr char limit, to be updated to 2000 as Open511 updates
    const ivr = computed?.ivr || '';
    if (ivr.length > 480) {
      errors['ivr'] = `IVR message exceeds 480 characters (currently ${ivr.length}).`;
    }

    // Set errors and prevent submission if validation fails
    this.setState({ errors });

    // Only proceed if there are no validation errors
    if (Object.keys(errors).length === 0) {
      bulkUpdateRcs(segPks, event).then(({ ok, data }) => {
        // Show error message on Open511 sync error
        if (!ok) {
          const messages = data?.open511 || [data?.detail || 'Could not save road conditions'];
          setAlertContext?.({ message: `Sync to Open511 failed: ${messages.join('\n')}` });
          return;
        }

        if (data?.status === 202) {
          callback({ status: data.status, data: data.data });
        }

      }).finally(() => button.disabled = false);
    } else {
      if (errors['ivr']) { setAlertContext?.({ message: errors['ivr'] }); }
      button.disabled = false;
    }
  }

  /* Rendering */
  // Main Component
  render() {
    const { event, dispatch, preview, cancel } = this.props;
    const { errors } = this.state;

    return (
      <div className="form rcs-form-container">
        <PanelShell
          as="form"
          id='event-form'
          className={'rcs-form'}
          ref={this.formRef}
          onClose={cancel}
          title={'Road condition details'}
          actions={
            <PreviewToggle pressed={event.showPreview} onClick={() => preview()} />
          }
          footer={<>
            <button type="button" className="event-form-btn event-form-btn--primary" onClick={(e) => this.handleSubmit(e)}>
              <FontAwesomeIcon icon={faCircleCheck} aria-hidden="true" />
              {`Publish ${this.props.segPks.length} ${this.props.segPks.length > 1 ? 'segments' : 'segment'}`}
            </button>

            <button type="button" className="event-form-btn event-form-btn--plain event-form-cancel" onClick={cancel}>
              <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
              Cancel
            </button>
          </>}>

          <FormGroup title="Basic information">
            <div className="section conditions">
              <Conditions errors={errors} event={event} dispatch={dispatch} caption={'Top condition is shown as the title of the condition to DriveBC users.'} />
            </div>

            <div className="section timing">
              <EventTiming errors={errors} event={event} dispatch={dispatch} isRoadCondition={true} />
            </div>
          </FormGroup>

          <FormGroup title="Optional details">
            <div className="section additional">
              <AdditionalMessaging event={event} dispatch={dispatch} errors={errors} />
            </div>
          </FormGroup>
        </PanelShell>
      </div>
    );
  }
}

export default RcsForm;
