// React
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faCircleCheck,
  faCircleExclamation,
  faCircleInfo,
  faXmark,
} from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { AlertContext } from "../../contexts.js";

// Styling
import './Alert.scss';

// How long an alert stays up, in ms
export function getAlertDuration(alert) {
  if (alert.duration) { return alert.duration; }
  if (alert.undoHandler) { return 10000; }
  return ['success', 'info'].includes(alert.type) ? 4000 : 5000;
}

function getIcon(type) {
  if (type === 'success') { return faCircleCheck; }
  if (type === 'info') { return faCircleInfo; }
  return faCircleExclamation;
}

// The page's toasts, and the hint: an instruction that stays up until the page takes it back.
// Set with setAlertContext and setHint of AlertContext.
// Props:
//   showHint: only on the page's own, not on a second one such as a dialog's
export default function Alert({ showHint }) {
  /* Setup */
  // Context
  const { alertContext: latest, setAlertContext, hint } = useContext(AlertContext);

  // States
  // A dialog shows only what comes up while it is open, not what the page already showed
  const [earlier] = useState(showHint ? undefined : latest);
  const alertContext = latest === earlier ? undefined : latest;
  const [visible, setVisible] = useState(false);
  const [renderedAlert, setRenderedAlert] = useState(alertContext);
  const [seconds, setSeconds] = useState(0);

  // Refs
  const shownRef = useRef(0); // a new key per alert, so each one slides in
  const hintRef = useRef(); // the last hint stays on screen while it closes
  if (showHint && hint) { hintRef.current = hint; }

  // The hint waits while an alert is up
  const hintVisible = !!hint && !alertContext;

  // Effects
  // Before it is painted, so that nothing is missing for a moment as an alert takes the hint's place
  useLayoutEffect(() => {
    // Do not update on closing
    if (alertContext) {
      shownRef.current += 1;
      setVisible(true);
      setRenderedAlert(alertContext);
      setSeconds(Math.round(getAlertDuration(alertContext) / 1000));

    } else {
      setVisible(false);
    }
  }, [alertContext]);

  // Countdown effect
  useEffect(() => {
    if (seconds === 0) return;

    const interval = setInterval(() => {
      setSeconds(prev => prev - 1);
    }, 1000);

    return () => clearInterval(interval);
  }, [seconds]);

  /* Main rendering function */
  return (
    // A live status region, whose content has to be spans
    <output className="alerts">
      {hintRef.current &&
        <span className={`alert ${hintVisible ? '' : 'hidden'}`}>
          <FontAwesomeIcon icon={faCircleInfo} />
          <span className="alert-text">{hintRef.current}</span>
        </span>
      }

      {renderedAlert &&
        <span className={`alert ${visible ? '' : 'hidden'}`} key={shownRef.current}>
          <FontAwesomeIcon icon={getIcon(renderedAlert.type)} />
          <span className="alert-text">{renderedAlert.message}</span>

          {renderedAlert.undoHandler &&
            <span className="alert-undo">
              <span className="alert-seconds" aria-hidden="true">{seconds}s</span>

              <button
                type="button"
                onClick={visible ? () => {
                  renderedAlert.undoHandler();
                  setAlertContext(null);
                } : undefined}>
                Undo
              </button>
            </span>
          }

          <button
            type="button"
            className="alert-dismiss"
            aria-label="Dismiss"
            onClick={() => setAlertContext(null)}>
            <FontAwesomeIcon icon={faXmark} />
          </button>
        </span>
      }
    </output>
  );
}
