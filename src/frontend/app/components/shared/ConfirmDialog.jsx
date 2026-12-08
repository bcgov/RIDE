// React
import { useEffect, useId, useRef } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faXmark } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './ConfirmDialog.scss';

// A native modal <dialog>, opened and closed through `open`. Callers keep the
// subject set after closing, so the text holds while the dialog goes
export default function ConfirmDialog(props) {
  /* Setup */
  // Props
  const {
    open, title, children, confirmLabel, confirmIcon, cancelLabel = 'Cancel',
    danger, onConfirm, onCancel,
  } = props;

  // Refs
  const dialogRef = useRef();
  const confirmRef = useRef();
  const cancelRef = useRef();

  const titleId = useId();
  const textId = useId();

  // Effects
  useEffect(() => {
    const dialog = dialogRef.current;
    if (open && !dialog.open) {
      dialog.showModal();
      // Enter confirms, except where confirming destroys something
      (danger ? cancelRef : confirmRef).current.focus();

    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, danger]);

  // Keys pressed in the dialog stay there: OpenLayers pans and zooms on keys
  // from anything inside the map, and a React handler would run too late
  useEffect(() => {
    const dialog = dialogRef.current;
    const stop = (e) => e.stopPropagation();
    dialog.addEventListener('keydown', stop);
    dialog.addEventListener('keypress', stop);

    return () => {
      dialog.removeEventListener('keydown', stop);
      dialog.removeEventListener('keypress', stop);
    };
  }, []);

  /* Rendering */
  // Main Component
  return (
    <dialog
      ref={dialogRef}
      className={`confirm-dialog ${danger ? 'danger' : ''}`}
      aria-labelledby={titleId}
      aria-describedby={textId}
      onCancel={(e) => {
        // Escape: the caller closes the dialog by changing `open`
        e.preventDefault();
        onCancel();
      }}
      onClose={() => {
        // the browser can close it without asking, after repeated Escapes
        if (open && !dialogRef.current.open) { onCancel(); }
      }}
    >
      <div className="confirm-dialog-head">
        {confirmIcon &&
          <span className="confirm-dialog-icon">
            <FontAwesomeIcon icon={confirmIcon} aria-hidden="true" />
          </span>
        }

        <h2 className="confirm-dialog-title" id={titleId}>{title}</h2>

        <button type="button" className="confirm-dialog-close" aria-label="Close" onClick={() => onCancel()}>
          <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
        </button>
      </div>

      <p className="confirm-dialog-text" id={textId}>{children}</p>

      <div className="confirm-dialog-actions">
        <button type="button" ref={confirmRef} className="confirm-dialog-confirm" onClick={() => onConfirm()}>
          {confirmLabel}
          {confirmIcon && <FontAwesomeIcon icon={confirmIcon} aria-hidden="true" />}
        </button>

        <button type="button" ref={cancelRef} className="confirm-dialog-cancel" onClick={() => onCancel()}>
          {cancelLabel}
          <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
        </button>
      </div>
    </dialog>
  );
}
