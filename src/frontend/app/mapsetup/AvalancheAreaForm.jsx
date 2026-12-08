// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleCheck, faXmark } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { isMidpoint } from './helpers';
import SidePanel from './SidePanel';

// Styling
import '../events/forms/forms.scss';

/* DBC22-7831: side panel for a new or edited avalanche area, using the event
 * form's markup and styles.  `lookingUp` holds the save while pins are looked
 * up.  `closing` closes the panel with its content held; `onClosed` runs once
 * it has gone
 */

function pointLabel(key, index) {
  if (key === 'start') { return 'Start point'; }
  if (key === 'end') { return 'End point'; }
  return `Mid point ${index}`;
}

function PointRow({ pointKey, label, point, error, dispatch }) {
  const nameId = `avalanche-point-${pointKey}-name`;
  const descriptionId = `avalanche-point-${pointKey}-description`;
  const remove = () => dispatch({ type: 'remove point', key: pointKey });

  return (
    <div className="row point">
      <div className={`input ${error ? 'error' : ''}`}>
        <label htmlFor={nameId}>{label} name</label>
        <input
          id={nameId}
          type="text"
          value={point.name}
          maxLength={90}
          autoComplete="off"
          onChange={(e) => dispatch({ type: 'update point', key: pointKey, field: 'name', value: e.target.value })}
        />
      </div>

      <div className="input">
        <label htmlFor={descriptionId}>{label} location description</label>
        <input
          id={descriptionId}
          type="text"
          value={point.description}
          maxLength={200}
          autoComplete="off"
          onChange={(e) => dispatch({ type: 'update point', key: pointKey, field: 'description', value: e.target.value })}
        />
      </div>

      { isMidpoint(pointKey)
        ? <div
            className="handle delete"
            role="button"
            tabIndex={0}
            aria-label={`Remove ${label.toLowerCase()}`}
            onClick={remove}
            onKeyDown={(keyEvent) => {
              if (['Enter', 'NumpadEnter'].includes(keyEvent.key)) { remove(); }
            }}
          >×</div>
        : <div className="handle inactive" aria-hidden="true"></div>
      }
    </div>
  );
}

export default function AvalancheAreaForm({
  editor, dispatch, details, saving, lookingUp, closing, onSave, onCancel, onClosed,
}) {
  const { errors } = editor;
  const hasErrors = !!(errors.name || errors.form || Object.keys(errors.points || {}).length);
  let midpointNumber = 0;

  const footer = <>
    <button type="submit" form="avalanche-area-form" className="primary" disabled={saving || lookingUp || closing}>
      <FontAwesomeIcon icon={faCircleCheck} />
      { editor.id ? 'Update' : 'Create' }
    </button>

    <button type="button" className="plain" disabled={saving || closing} onClick={onCancel}>
      <FontAwesomeIcon icon={faXmark} />
      Cancel
    </button>
  </>;

  return (
    <SidePanel
      title={`${editor.id ? 'Edit' : 'New'} avalanche area`}
      footer={footer}
      open={!closing}
      onClosed={onClosed}>

      <div className="form avalanche-area-form">
        <form
          id="avalanche-area-form"
          onSubmit={(e) => {
            e.preventDefault();
            onSave();
          }}
        >
          <div className="section details">
            <div className={`title ${hasErrors ? 'error' : ''}`}>
              <p>
                <strong>
                  Details
                  { errors.form && <span className="error-message">{errors.form}</span> }
                </strong>
              </p>
            </div>

            <div className="row">
              <div className="input">
                <label>District</label>
                <p className="value">{details.district || '-'}</p>
              </div>
              <div className="input">
                <label>Service Area</label>
                <p className="value">{details.serviceArea || '-'}</p>
              </div>
            </div>

            <div className="row">
              <div className="input">
                <label>Highway</label>
                <p className="value">{details.highway || '-'}</p>
              </div>
              <div className="input">
                <label>Active control events?</label>
                <p className="value">{editor.has_active_events ? 'Yes' : 'No'}</p>
              </div>
            </div>

            <div className="row">
              <div className={`input ${errors.name ? 'error' : ''}`}>
                <label htmlFor="avalanche-area-name">Avalanche area name</label>
                <input
                  id="avalanche-area-name"
                  type="text"
                  value={editor.name}
                  maxLength={90}
                  autoComplete="off"
                  onChange={(e) => dispatch({ type: 'update name', value: e.target.value })}
                />
              </div>
            </div>

            { editor.order.filter((key) => editor.points[key]).map((key) => {
              if (isMidpoint(key)) { midpointNumber += 1; }
              return (
                <PointRow
                  key={key}
                  pointKey={key}
                  label={pointLabel(key, midpointNumber)}
                  point={editor.points[key]}
                  error={errors.points?.[key]}
                  dispatch={dispatch}
                />
              );
            })}
          </div>
        </form>
      </div>
    </SidePanel>
  );
}
