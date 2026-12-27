// React
import { useEffect, useRef, useState } from 'react';

// External imports
import { faCircleCheck, faXmark } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import Button from '../components/shared/Button';
import FormCard from '../components/shared/FormCard';
import IconButton from '../components/shared/IconButton';
import PanelShell from '../components/shared/PanelShell';
import RIDETextInput from '../components/shared/textinput';
import { isMidpoint, pointTitle } from './helpers';
import { PointMarker } from './MapCallout';

// Styling
import './AvalancheAreaForm.scss';

// no browser suggestions over the fields below
const noAutofill = (el) => el?.setAttribute('autocomplete', 'off');

// The panel to create or edit an avalanche area. The card of a point and its pin on the map
// share the editor's `linked` point.
// Props:
//   editor, dispatch: from the reducer of this folder
//   details: { district, serviceArea, highway } of the area, as texts
//   saving: holds what is typed and the buttons
//   lookingUp: holds Publish while pins are looked up
//   onSave: returns the field errors of a save that can't go ahead, so the first one gets
//     the focus
//   onCancel
//   onShowPoint: called with the key of the point to show on the map
export default function AvalancheAreaForm({
  editor, dispatch, details, saving, lookingUp, onSave, onCancel, onShowPoint,
}) {
  const { errors } = editor;
  const [ active, setActive ] = useState(null); // the point card last clicked or focused
  const panelRef = useRef();
  const inputsRef = useRef({}); // name inputs: 'name' for the area, else by point key
  const cardsRef = useRef({});
  const [ focusTarget, setFocusTarget ] = useState(null); // an invalid input, focused once its error shows
  const quietRef = useRef(false); // focus the form moves itself, which pans nothing
  const refocusRef = useRef(null); // what had focus when the window lost it
  const publishRef = useRef();
  const wasSavingRef = useRef(false);

  // the right-click menu that opened it is gone, so Tab goes on from here
  useEffect(() => { panelRef.current.focus({ preventScroll: true }); }, []);

  useEffect(() => {
    const away = () => { refocusRef.current = document.activeElement; };
    window.addEventListener('blur', away);
    return () => window.removeEventListener('blur', away);
  }, []);

  const focusQuietly = (key, options) => {
    quietRef.current = true;
    inputsRef.current[key]?.focus(options);
    quietRef.current = false;
  };

  const showPoint = (key) => {
    setActive(key);
    onShowPoint(key);
  };

  // focus moving into a card pans to its pin, but not focus the window gives
  // back, the remove button's, or a click on the title, which pans on its own
  const focusCard = (key, target) => {
    setActive(key);
    const back = target === refocusRef.current;
    refocusRef.current = null;
    if (quietRef.current || back || target.classList.contains('point-remove')) { return; }
    if (target.classList.contains('point-title') && !target.matches(':focus-visible')) { return; }
    onShowPoint(key);
  };

  // a click on a field that already has focus brings no focus event: it pans here
  const clickField = (key) => (e) => {
    if (e.button === 0 && e.currentTarget === document.activeElement) {
      onShowPoint(key);
    }
  };

  // a midpoint just placed: its card comes into view with its name to fill in
  useEffect(() => {
    const key = editor.newMidpoint;
    if (!key) { return; }

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    cardsRef.current[key]?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
    focusQuietly(key, { preventScroll: true });
  }, [editor.newMidpoint]);

  useEffect(() => {
    if (focusTarget) { focusQuietly(focusTarget.key); }
  }, [focusTarget]);

  // turning Publish off for a save took its focus: it goes back when the save fails, unless
  // something else has it by now
  useEffect(() => {
    if (wasSavingRef.current && !saving && document.activeElement === document.body) {
      publishRef.current.focus({ preventScroll: true });
    }
    wasSavingRef.current = saving;
  }, [saving]);

  const publish = () => {
    const invalid = onSave();
    if (!invalid) { return; }

    const first = invalid.name ? 'name' : editor.order.find((key) => invalid.points?.[key]);
    setFocusTarget({ key: first });
  };

  const footer = (
    <>
      <Button buttonRef={publishRef} icon={faCircleCheck} bold disabled={saving || lookingUp} onClick={publish}>
        Publish
      </Button>

      <Button variant='tertiary' icon={faXmark} bold disabled={saving} onClick={onCancel}>
        Cancel
      </Button>
    </>
  );

  const midpoints = editor.order.filter(isMidpoint);

  return (
    <PanelShell
      ref={panelRef}
      tabIndex={-1}
      title={`${editor.id ? 'Edit' : 'New'} avalanche area`}
      footer={footer}>

      <FormCard title='Details' heading='h3'>
        {/* the fields are read-only while saving, so nothing typed then is lost */}
        <RIDETextInput
          id='avalanche-area-name'
          label='Avalanche area name'
          extraClasses='field'
          value={editor.name}
          handler={(value) => dispatch({ type: 'update name', value })}
          maxLength={90}
          placeholder='Enter area name'
          readOnly={saving}
          error={errors.name}
          inputRef={(el) => {
            inputsRef.current.name = el;
            noAutofill(el);
          }} />

        <div className='details'>
          <div className='field'>
            <span className='label'>District</span>
            <p>{details.district}</p>
          </div>
          <div className='field'>
            <span className='label'>Service Area</span>
            <p>{details.serviceArea}</p>
          </div>
          <div className='field'>
            <span className='label'>Highway</span>
            <p>{details.highway}</p>
          </div>
          <div className='field'>
            <span className='label'>Active control events?</span>
            <p>{editor.has_active_events ? 'Yes' : 'No'}</p>
          </div>
        </div>
      </FormCard>

      <FormCard title='Points' heading='h3'>
        { editor.order.filter((key) => editor.points[key]).map((key) => {
          const point = editor.points[key];
          const number = midpoints.indexOf(key) + 1;
          const title = pointTitle(key, number);
          const update = (field) => (value) => dispatch({ type: 'update point', key, field, value });

          return (
            <div
              key={key}
              ref={(el) => { cardsRef.current[key] = el; }}
              role='none'
              className={`point-card ${editor.linked === key ? 'linked' : ''} ${active === key ? 'active' : ''}`}
              onMouseEnter={() => dispatch({ type: 'update linked', key, value: true })}
              onMouseLeave={() => dispatch({ type: 'update linked', key, value: false })}
              onFocus={(e) => focusCard(key, e.target)}
              onClick={(e) => {
                // its controls do this themselves
                if (!e.target.closest('button, input, label')) { showPoint(key); }
              }}>

              <div className='point-head'>
                <h4>
                  <button
                    type='button'
                    className='point-title'
                    onClick={() => showPoint(key)}>
                    <PointMarker pointKey={key} number={number} />
                    {title}
                  </button>
                </h4>

                { isMidpoint(key) &&
                  <IconButton
                    variant='small'
                    className='point-remove'
                    icon={faXmark}
                    label={`Remove ${title}`}
                    tooltip='Remove'
                    disabled={saving}
                    onClick={() => {
                      dispatch({ type: 'remove point', key });
                      // focus would fall back to the page: give it to the card before
                      setFocusTarget({ key: editor.order[editor.order.indexOf(key) - 1] });
                    }} />
                }
              </div>

              <RIDETextInput
                id={`avalanche-point-${key}-name`}
                label='Name'
                extraClasses='field'
                value={point.name}
                handler={update('name')}
                maxLength={90}
                placeholder='Enter point name'
                readOnly={saving}
                error={errors.points?.[key]}
                onMouseDown={clickField(key)}
                inputRef={(el) => {
                  inputsRef.current[key] = el;
                  noAutofill(el);
                }} />

              <RIDETextInput
                id={`avalanche-point-${key}-description`}
                label='Description (optional)'
                extraClasses='field'
                value={point.description}
                handler={update('description')}
                maxLength={200}
                placeholder='Enter description'
                readOnly={saving}
                onMouseDown={clickField(key)}
                inputRef={noAutofill} />
            </div>
          );
        })}
      </FormCard>
    </PanelShell>
  );
}
