// React
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleExclamation, faXmark } from '@fortawesome/pro-regular-svg-icons';
import { faXmark as faXmarkSolid } from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import Alert from './Alert';
import Button from './Button';

// Styling
import './Dialog.scss';

// The frame of every dialog, on a native modal <dialog>: heading, content, confirm and cancel.
// Escape, the X and Cancel call onCancel; a click outside does nothing. The dialog fades out
// before it is gone, and then the focus goes back to where it was.
// Use ConfirmDialog for a plain question.
// Props:
//   open: shows the dialog. While it fades out it stays as it was, whatever the other props
//     are by then, and none of its controls work
//   onClosed: called once it is gone and the focus is back. A form around the dialog has to
//     stay until then
//   title, icon: the heading and its circled icon
//   children: the content, such as a form's fields
//   error: why the last attempt failed, shown above the buttons
//   confirmLabel, confirmIcon, cancelLabel: the buttons
//   narrow: the size of a short question, not of a form
//   danger: red confirm button, and Cancel has the focus at first
//   busy: greys out the confirm button while saving
//   onConfirm, onCancel; any other props go on the <dialog>
export default function Dialog({ open, onClosed, ...props }) {
  /* Setup */
  // States
  const [shown, setShown] = useState(open);  // also while it closes
  if (open && !shown) { setShown(true); }
  const closing = shown && !open;
  const remove = useCallback(() => setShown(false), []);

  // Refs
  const lastPropsRef = useRef(props);
  if (open) { lastPropsRef.current = props; }
  const wasShownRef = useRef(shown);

  // Effects
  useEffect(() => {
    if (wasShownRef.current && !shown) { onClosed?.(); }
    wasShownRef.current = shown;
  }, [shown, onClosed]);

  /* Rendering */
  // Main Component
  // Outside the map, which pans and zooms on keys pressed in anything inside it
  return shown && createPortal(
    <DialogFrame {...lastPropsRef.current} closing={closing} onFaded={remove} />,
    document.body
  );
}

function DialogFrame(props) {
  /* Setup */
  // Props
  const {
    title, icon, children, error, confirmLabel, confirmIcon, cancelLabel = 'Cancel',
    narrow, danger, busy, closing, onFaded, onConfirm, onCancel, ...rest
  } = props;

  // Refs
  const dialogRef = useRef();
  const panelRef = useRef();
  const bodyRef = useRef();
  const confirmRef = useRef();
  const cancelRef = useRef();
  const usedRef = useRef(false);  // pressed on, since it opened

  const titleId = useId();

  // Effects
  // A layout effect, as its cleanup runs before the dialog is removed and gives the focus back
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();

    // The first field, or else the button that Enter presses: confirm, except
    // where confirming destroys something
    const field = bodyRef.current.querySelector('input, select, textarea, button');
    (field || (danger ? cancelRef : confirmRef).current).focus();

    return () => dialog.close();
  }, [danger]);

  // Gone when the close motion ends, or before a frame is drawn where there is none
  useLayoutEffect(() => {
    if (!closing) { return; }

    const motion = panelRef.current.getAnimations().find((a) => a.transitionProperty === 'opacity');
    if (!motion) {
      onFaded();
      return;
    }

    // It fails when the motion is cut short, such as by the browser closing the dialog:
    // gone then too, unless the dialog has opened again or was removed
    let waiting = true;
    const done = () => { if (waiting) { onFaded(); } };
    motion.finished.then(done, done);

    return () => { waiting = false; };
  }, [closing, onFaded]);

  /* Handlers */
  // While it closes, no key or click does anything a second time
  const ignore = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };

  // Nor does the second press of a double click on what opened it, wherever that lands
  const ignoreSecondPress = (e) => {
    if (e.detail < 2) { usedRef.current = true; }
    if (!usedRef.current) { ignore(e); }
  };

  /* Rendering */
  // Main Component
  return (
    <dialog
      aria-labelledby={titleId}
      {...rest}
      ref={dialogRef}
      className={`ride-dialog ${closing ? 'closing' : ''}`}
      onKeyDownCapture={closing ? ignore : undefined}
      onMouseDownCapture={ignoreSecondPress}
      onClickCapture={ignoreSecondPress}
      onCancel={(e) => {
        // Escape: the caller closes the dialog
        e.preventDefault();
        if (!closing) { onCancel(); }
      }}
      onClose={() => {
        // the browser can close it without asking, after repeated Escapes
        if (!closing && dialogRef.current?.open === false) { onCancel(); }
      }}
    >
      <div className={`ride-dialog-panel ${narrow ? 'narrow' : ''}`} ref={panelRef} onClickCapture={closing ? ignore : undefined}>
        <div className="ride-dialog-head">
          {icon &&
            <span className="ride-dialog-icon">
              <FontAwesomeIcon icon={icon} aria-hidden="true" />
            </span>
          }

          <h2 className="ride-dialog-title" id={titleId}>{title}</h2>

          <button type="button" className="ride-dialog-close" aria-label="Close" onClick={() => onCancel()}>
            <FontAwesomeIcon icon={faXmarkSolid} aria-hidden="true" />
          </button>
        </div>

        <div className="ride-dialog-body" ref={bodyRef}>{children}</div>

        {error &&
          <p className="ride-dialog-error" role="alert">
            <FontAwesomeIcon icon={faCircleExclamation} aria-hidden="true" />
            <span>{error}</span>
          </p>
        }

        <div className="ride-dialog-actions">
          <Button
            variant={danger ? 'danger' : 'primary'}
            size="action"
            wide
            iconAfter={confirmIcon}
            buttonRef={confirmRef}
            aria-disabled={busy || undefined}
            onClick={() => { if (!busy) { onConfirm(); } }}
          >
            {confirmLabel}
          </Button>

          <Button
            variant="tertiary"
            size="action"
            wide
            className="ride-dialog-cancel"
            iconAfter={faXmark}
            buttonRef={cancelRef}
            onClick={() => onCancel()}
          >
            {cancelLabel}
          </Button>
        </div>
      </div>

      {/* The page's own alerts are behind an open dialog */}
      <Alert />
    </dialog>
  );
}
