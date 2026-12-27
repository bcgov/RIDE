// React
import { useId, useState } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faArrowRotateLeft, faChevronDown, faChevronUp, faCircleCheck, faCirclePlus, faClipboardCheck, faUser,
} from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import IconButton from '../../components/shared/IconButton';
import { getChanges } from './changes';
import VersionStamp from './VersionStamp';

// The step this version marks in the event's life, if any
function getMilestone({ version, status, approved, diff }) {
  if (version === 0) {
    return { icon: faCirclePlus, text: approved ? 'Event created' : 'Event creation requested' };
  }
  if (status === 'Active' && diff.status === 'Inactive') {
    return { icon: faArrowRotateLeft, text: approved ? 'Event reactivated' : 'Event reactivation requested' };
  }
  if (status === 'Inactive' && diff.status === 'Active') {
    return { icon: faCircleCheck, text: approved ? 'Event cleared' : 'Event clearing requested' };
  }
  if (approved && diff.approved === false) {
    return { icon: faClipboardCheck, text: status === 'Inactive' ? 'Event clearing approved' : 'Approved and published' };
  }
  return null;
}

// One change: a line saying what it was and, while the card is open, the new value over the old
function Change({ icon, label, values, open }) {
  return (
    <div className="version-change">
      <div className="version-change-label">
        <FontAwesomeIcon icon={icon} aria-hidden="true" />
        <strong>{label}</strong>
      </div>

      {open && values.map(({ current, previous }) => (
        <div key={[...current, '', ...previous].join('\n')} className="version-values">
          {current.map((value) => <ins key={value}>{value}</ins>)}
          {previous.map((value) => <del key={value}>{value}</del>)}
        </div>
      ))}
    </div>
  );
}

// A version of an event: when it was saved, what it changed and who saved it.
// Props:
//   event: the version, with its `diff` from the one before
//   before: the one before, if any
//   isSelected: it's the version shown in the preview
//   onSelect: shows it in the preview; without it the card only opens and closes
export default function Version({ event, before, isSelected, onSelect }) {
  /* Setup */
  const { first_name: firstName, last_name: lastName, email } = event.user;
  const milestone = getMilestone(event);
  const groups = getChanges(event, before);

  /* Hooks */
  const [open, setOpen] = useState(true);
  const bodyId = useId();

  /* Rendering */
  // Main Component
  return (
    <li>
      <div
        className={`version ${isSelected ? 'version--selected' : ''} ${onSelect ? 'version--selectable' : ''}`}
        role="none"
        onClick={onSelect}>

        <div className={`version-head ${groups.length ? 'version-head--toggle' : ''}`}>
          {/* The card takes the click, so all of it selects the version */}
          {onSelect ?
            <button type="button" className="version-select" aria-pressed={isSelected}>
              <VersionStamp event={event} />
            </button> :
            <VersionStamp event={event} />
          }

          {groups.length > 0 &&
            <IconButton
              variant="small"
              icon={open ? faChevronUp : faChevronDown}
              label={`Version ${event.version} details`}
              tooltip={open ? 'Hide details' : 'Show details'}
              aria-expanded={open}
              aria-controls={bodyId}
              onClick={(e) => {
                e.stopPropagation();
                setOpen(!open);
              }} />
          }
        </div>

        <div className={`version-body ${milestone && !groups.length ? 'version-body--step' : ''}`} id={bodyId}>
          {milestone &&
            <div className="version-milestone">
              <FontAwesomeIcon icon={milestone.icon} aria-hidden="true" />
              <strong>{milestone.text}</strong>
            </div>
          }

          {groups.map(({ title, changes }) => (
            <section key={title} className="version-group">
              <h3 className="version-group-title">{title}</h3>
              {changes.map((item) => <Change key={item.label} {...item} open={open} />)}
            </section>
          ))}

          <div className="version-author">
            <FontAwesomeIcon icon={faUser} aria-hidden="true" />
            <span>{`${firstName || ''} ${lastName || ''}`.trim() || email}</span>
          </div>
        </div>
      </div>
    </li>
  );
}
