// React
import { useContext, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useDispatch } from 'react-redux';

// External imports
import { format } from 'date-fns';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faPlus } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { AlertContext, AuthContext } from '../../contexts.js';
import { API_HOST } from '../../env.js';
import FormCard from '../../components/shared/FormCard';

import { patch } from '../../shared/helpers.js';
import { noteSaved } from '../../slices/events';
import { getCookie } from '../shared.jsx';

// Text box with Save and Cancel, for a new note or an edit in place. Save with an empty box
// puts the cursor back instead.
// Props:
//   label: accessible name of the text box
//   defaultValue: starting text
//   textRef: ref to the text box
//   saving: disables Save while a request is out
//   onSave(text), onCancel, onBlur(e)
function NoteComposer({ label, defaultValue, textRef: textareaRef, saving, onSave, onCancel, onBlur }) {
  // Cursor after any text when the box opens
  useEffect(() => {
    const el = textareaRef.current;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [textareaRef]);

  const save = () => {
    const text = textareaRef.current.value;
    if (text.trim().length === 0) {
      textareaRef.current.focus();
      return;
    }
    onSave(text);
  };

  // Escape in the box or on its buttons cancels the note, not the panel
  const onKeyDown = (e) => {
    if (e.key !== 'Escape') { return; }
    e.preventDefault();
    e.stopPropagation();
    onCancel();
  };

  return (
    <div className="event-note-composer">
      <textarea
        ref={textareaRef}
        name="note"
        className="ride-field-input"
        aria-label={label}
        defaultValue={defaultValue}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
      />

      <div className="event-note-actions">
        <button type="button" className="event-note-save" disabled={saving} onClick={save} onKeyDown={onKeyDown}>Save</button>
        <button type="button" className="event-text-link" onClick={onCancel} onKeyDown={onKeyDown}>Cancel</button>
      </div>
    </div>
  );
}

// One note: name, Posted or Updated date, then the text and Edit note, or
// the text box (children) while it is edited. A note not yet posted (on a new
// event) has no name or date.
function Note({ note, canEdit, editButtonRef, onEdit, children }) {
  const date = note.last_updated && new Date(note.last_updated);

  return (
    <div className="event-note">
      { note.user &&
        <div className="event-note-head">
          <span className="event-note-by">{note.user.first_name} {note.user.last_name}</span>

          { date &&
            <span className="event-note-at">
              {note.version > 0 ? 'Updated' : 'Posted'}&nbsp;
              <time dateTime={date.toISOString()} title={date.toLocaleString()}>{format(date, 'EEE MMM d, yyyy')}</time>
            </span>
          }
        </div>
      }

      { children ||
        <>
          <p className="event-note-text">{note.text}</p>

          { canEdit &&
            <div className="event-note-actions">
              <button ref={editButtonRef} type="button" className="event-text-link" onClick={onEdit}>Edit note</button>
            </div>
          }
        </>
      }
    </div>
  );
}

// ref: saveOpen() saves a note of a saved event that is still in its text box. Resolves to
//   false when it couldn't be saved, and to true when it was or there is none
export default function InternalNotes({ event, dispatch, ref }) {
  /* Setup */
  // Context
  const { authContext } = useContext(AuthContext);
  const { setAlertContext } = useContext(AlertContext);

  // Redux
  const storeDispatch = useDispatch();

  // States
  // The open text box: 'new', 'pending' (a new event's note) or a note id
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);

  // Refs
  const textRef = useRef();  // the open text box
  const requestRef = useRef(null);  // the save that is on its way
  const buttonsRef = useRef({});
  const returnFocusRef = useRef(null);
  const pendingBeforeRef = useRef(null);
  const pendingOpenRef = useRef(false);

  const isNewEvent = !event.id;

  // On a new event the one note is kept on the event and posted with it
  const pending = isNewEvent ? event.notes.find((note) => !note.id) : null;
  const hasPending = !!pending?.text;

  // Back to the link that opened the text box once it closes
  useEffect(() => {
    if (editing !== null || !returnFocusRef.current) { return; }
    const button = buttonsRef.current[returnFocusRef.current] || buttonsRef.current.add;
    returnFocusRef.current = null;
    button?.focus();
  }, [editing]);

  // As the server allows: the note's author, approvers and superusers
  const canEdit = (note) => (
    authContext.is_superuser ||
    authContext.is_approver ||
    (!!authContext.email && note.user?.email === authContext.email)
  );

  /* Handlers */
  const open = (key) => {
    if (key === 'pending') {
      pendingBeforeRef.current = pending?.text || '';
      pendingOpenRef.current = true;
    }
    setEditing(key);
  };

  // box: when given, close only if that box is still the open one (a request
  // can finish after its box was cancelled and another opened)
  const close = (key, box) => {
    returnFocusRef.current = key;
    setEditing((current) => (box === undefined || current === box ? null : current));
  };

  async function postNote(text) {
    const response = await fetch(`${API_HOST}/api/notes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRFToken': getCookie('csrftoken')
      },
      credentials: "include",
      body: JSON.stringify({
        event: event.id,
        text: text,
      }),
    });
    if (!response.ok) { throw new Error(`Note not saved (${response.status})`); }
    return response.json();
  }

  // Saves a new note, or the new text of one. One save at a time: while one is on its way, it
  // is that one. Resolves to whether it was saved; with an error says so
  const save = (text, note, error = 'Could not save the note') => {
    if (requestRef.current) { return requestRef.current; }

    setSaving(true);
    requestRef.current = (note ? patch(`${API_HOST}/api/notes/${note.id}`, { text }) : postNote(text))
      .then((value) => {
        dispatch({ type: note ? 'update note' : 'add note', eventId: event.id, value });
        storeDispatch(noteSaved({ eventId: event.id, note: value }));
        return true;
      })
      .catch(() => {
        setAlertContext({ message: error });
        return false;
      })
      .finally(() => {
        requestRef.current = null;
        setSaving(false);
      });
    return requestRef.current;
  };

  const addNote = async (text) => {
    if (await save(text)) { close('add', 'new'); }
  };

  const updateNote = async (note, text) => {
    if (await save(text, note)) { close(note.id, note.id); }
  };

  useImperativeHandle(ref, () => ({
    saveOpen: async () => {
      if (isNewEvent || editing === null) { return true; }

      const note = event.notes.find(({ id }) => id === editing);
      const { value } = textRef.current;
      if (!value.trim() || value === note?.text) { return true; }

      const saved = await save(value, note, 'Could not save the note. Cancel it to go on without it.');
      if (saved) { setEditing(null); }  // the focus stays with the button that asked for it
      return saved;
    },
  }));

  const savePending = (text) => {
    pendingOpenRef.current = false;
    dispatch({ type: 'set note', value: text });
    close('pending');
  };

  // Put back the note as it was before the box opened, or none
  const cancelPending = () => {
    pendingOpenRef.current = false;
    if (pendingBeforeRef.current) {
      dispatch({ type: 'set note', value: pendingBeforeRef.current });
    } else {
      dispatch({ type: 'remove note', value: {} });
    }
    close(pendingBeforeRef.current ? 'pending' : 'add');
  };

  /* Rendering */
  // Sub components
  const composer = (key, note) => {
    if (key === 'pending') {
      return (
        <div key={key} className="event-note">
          <NoteComposer
            label="Internal note"
            textRef={textRef}
            defaultValue={pending?.text || ''}
            onSave={savePending}
            onCancel={cancelPending}
            onBlur={(e) => pendingOpenRef.current && dispatch({ type: 'set note', value: e.target.value })}
          />
        </div>
      );
    }

    if (key === 'new') {
      return (
        <div key={key} className="event-note">
          <NoteComposer
            label="New internal note"
            textRef={textRef}
            saving={saving}
            onSave={addNote}
            onCancel={() => close('add')}
          />
        </div>
      );
    }

    return (
      <Note key={key} note={note}>
        <NoteComposer
          label="Edit internal note"
          textRef={textRef}
          defaultValue={note.text}
          saving={saving}
          onSave={(text) => updateNote(note, text)}
          onCancel={() => close(note.id)}
        />
      </Note>
    );
  };

  const notes = event.notes.filter((note) => note.id > 0);
  const canAdd = isNewEvent ? !hasPending && editing !== 'pending' : editing !== 'new';
  const isEmpty = notes.length === 0 && !hasPending && editing === null;

  // Main component
  return (
    <FormCard
      className="event-notes-card"
      bodyClassName="event-notes-body"
      title="Internal notes"
      actions={canAdd &&
        <button
          ref={(el) => { buttonsRef.current.add = el; }}
          type="button"
          className="event-text-link"
          onClick={() => open(isNewEvent ? 'pending' : 'new')}>
          <FontAwesomeIcon icon={faPlus} aria-hidden="true" />
          Add entry
        </button>
      }>

      { (editing === 'new' || editing === 'pending') && composer(editing) }

      { hasPending && editing !== 'pending' &&
        <Note
          note={pending}
          canEdit
          editButtonRef={(el) => { buttonsRef.current.pending = el; }}
          onEdit={() => open('pending')} />
      }

      { notes.map((note) => (
        editing === note.id
          ? composer(note.id, note)
          : <Note
              key={note.id}
              note={note}
              canEdit={canEdit(note)}
              editButtonRef={(el) => { buttonsRef.current[note.id] = el; }}
              onEdit={() => open(note.id)} />
      ))}

      { isEmpty &&
        <p className="event-note-empty">No internal notes yet.</p>
      }
    </FormCard>
  );
}
