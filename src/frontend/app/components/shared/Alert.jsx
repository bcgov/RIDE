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

// A second press of the key that closed an alert must not press what gets the focus
const FOCUS_DELAY = 500;

// Where the focus goes from an alert that closes: back to what had it as the alert came up, or
// else to the page's heading. Not if it has gone somewhere else by then
function giveFocusBack(opener, alerts) {
  const isLost = document.activeElement === document.body || alerts.contains(document.activeElement);
  if (!isLost) { return; }

  if (opener?.isConnected && opener !== document.body) { opener.focus({ preventScroll: true }); }
  if (opener && document.activeElement === opener) { return; }

  const heading = document.querySelector('main h1');
  if (!heading) { return; }
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
}

// The page's toasts, and the hint: an instruction that stays up until the page takes it back.
// Set with setAlertContext and setHint of AlertContext. A toast stays up while the focus is in
// it, and Ctrl+Z or Cmd+Z presses its Undo.
// Props:
//   showHint: only on the page's own, not on a second one such as a dialog's
export default function Alert({ showHint }) {
  /* Setup */
  // Context
  const { alertContext: latest, setAlertContext, hint, heldAlert, setHeldAlert } = useContext(AlertContext);

  // States
  // A dialog shows only what comes up while it is open, not what the page already showed
  const [earlier] = useState(showHint ? undefined : latest);
  const alertContext = latest === earlier ? undefined : latest;
  const [visible, setVisible] = useState(false);
  const [renderedAlert, setRenderedAlert] = useState(alertContext);
  const [seconds, setSeconds] = useState(0);

  // Refs
  const ref = useRef();
  const openerRef = useRef();  // had the focus as the alert came up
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
      if (!ref.current.contains(document.activeElement)) { openerRef.current = document.activeElement; }
      setVisible(true);
      setRenderedAlert(alertContext);
      setSeconds(Math.round(getAlertDuration(alertContext) / 1000));

    } else {
      setVisible(false);
    }
  }, [alertContext]);

  // A dialog that closes with the focus in its alert doesn't hear it leave
  useLayoutEffect(() => () => setHeldAlert(null), [setHeldAlert]);

  // Countdown effect
  const isHeld = !!alertContext && heldAlert === alertContext;
  useEffect(() => {
    if (seconds === 0 || isHeld) return;

    const interval = setInterval(() => {
      setSeconds(prev => prev - 1);
    }, 1000);

    return () => clearInterval(interval);
  }, [seconds, isHeld]);

  /* Handlers */
  const close = () => {
    const alerts = ref.current;
    if (alerts.contains(document.activeElement)) {
      setTimeout(() => giveFocusBack(openerRef.current, alerts), FOCUS_DELAY);
    }
    setAlertContext(null);
  };

  const undo = () => {
    renderedAlert.undoHandler();
    close();
  };

  const release = (e) => {
    // Still inside, or only the browser's window lost it
    const isInside = [e.relatedTarget, document.activeElement].some((el) => e.currentTarget.contains(el));
    if (!isHeld || isInside) { return; }
    setHeldAlert(null);
    setSeconds(Math.round(getAlertDuration(alertContext) / 1000));
  };

  useEffect(() => {
    if (!visible || !alertContext?.undoHandler) { return; }

    const onKeyDown = (e) => {
      const isUndo = e.key.toLowerCase() === 'z' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey;
      // A field undoes its own text, and an open dialog covers the page's alert
      const isTaken = e.defaultPrevented || e.repeat || e.target.closest('input, textarea, select') ||
        (showHint && document.querySelector('dialog[open]'));
      if (!isUndo || isTaken) { return; }

      e.preventDefault();
      undo();
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });

  /* Main rendering function */
  return (
    // A live status region, whose content has to be spans
    <output
      ref={ref}
      className="alerts"
      onFocus={() => { if (alertContext) { setHeldAlert(alertContext); } }}
      onBlur={release}>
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
                aria-keyshortcuts="Control+Z Meta+Z"
                onClick={visible ? undo : undefined}>
                Undo
              </button>
            </span>
          }

          <button
            type="button"
            className="alert-dismiss"
            aria-label="Dismiss"
            onClick={close}>
            <FontAwesomeIcon icon={faXmark} />
          </button>
        </span>
      }
    </output>
  );
}
