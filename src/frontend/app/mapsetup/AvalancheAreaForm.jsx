// React
import { useEffect, useRef, useState } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleCheck, faXmark } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import RIDETextInput from '../components/shared/textinput';
import { isMidpoint, pointTitle } from './helpers';
import { PointMarker } from './MapCallout';
import SidePanel from './SidePanel';

// Styling
import './AvalancheAreaForm.scss';

// no browser suggestions over the fields below
const noAutofill = (el) => el?.setAttribute('autocomplete', 'off');

/* DBC22-7831: side panel for a new or edited avalanche area.  `onSave`
 * returns the field errors of a failed save, so the first one takes focus.
 * `lookingUp` holds the save while pins are looked up.  `closing` closes the
 * panel with its content held; `onClosed` runs once it has gone.  A point's
 * card and its pin share the editor's `linked` point.
 */
export default function AvalancheAreaForm({
  editor, dispatch, details, saving, lookingUp, closing,
  onSave, onCancel, onOpened, onClosed, onShowPoint,
}) {
  const { errors } = editor;
  const [ active, setActive ] = useState(null); // the point card last clicked or focused
  const inputsRef = useRef({}); // name inputs: 'name' for the area, else by point key
  const cardsRef = useRef({});
  const [ focusTarget, setFocusTarget ] = useState(null); // an invalid input, focused once its error shows
  const quietRef = useRef(false); // focus the form moves itself, which pans nothing
  const refocusRef = useRef(null); // what had focus when the window lost it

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

  // focus moving into a card pans to its pin, but not focus the window gives
  // back, the remove button's, or a click on the title, which pans on its own
  const focusCard = (key, target) => {
    setActive(key);
    const back = target === refocusRef.current;
    refocusRef.current = null;
    if (quietRef.current || back || target.classList.contains('remove')) { return; }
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
    if (focusTarget) {
      focusQuietly(focusTarget.key);
    }
  }, [focusTarget]);

  const publish = () => {
    const invalid = onSave();
    if (!invalid) { return; }

    const first = invalid.name ? 'name' : editor.order.find((key) => invalid.points?.[key]);
    setFocusTarget({ key: first });
  };

  const footer = <>
    <button type='button' className='primary' disabled={saving || lookingUp || closing} onClick={publish}>
      <FontAwesomeIcon icon={faCircleCheck} /> Publish
    </button>
    <button type='button' className='plain' disabled={saving || closing} onClick={onCancel}>
      <FontAwesomeIcon icon={faXmark} /> Cancel
    </button>
  </>;

  const midpoints = editor.order.filter(isMidpoint);

  return (
    <SidePanel
      title={`${editor.id ? 'Edit' : 'New'} avalanche area`}
      footer={footer}
      open={!closing}
      onOpened={onOpened}
      onClosed={onClosed}>

      <section className='card'>
        <h3>Details</h3>

        {/* read only while saving or closing, so nothing typed then is lost */}
        <RIDETextInput
          id='avalanche-area-name'
          label='Avalanche area name'
          extraClasses='field'
          value={editor.name}
          handler={(value) => dispatch({ type: 'update name', value })}
          maxLength={90}
          placeholder='Enter area name'
          readOnly={saving || closing}
          error={errors.name}
          inputRef={(el) => {
            inputsRef.current.name = el;
            noAutofill(el);
          }} />

        <dl className='facts'>
          <div>
            <dt>District</dt>
            <dd>{details.district}</dd>
          </div>
          <div>
            <dt>Service Area</dt>
            <dd>{details.serviceArea}</dd>
          </div>
          <div>
            <dt>Highway</dt>
            <dd>{details.highway}</dd>
          </div>
          <div>
            <dt>Active control events?</dt>
            <dd>{editor.has_active_events ? 'Yes' : 'No'}</dd>
          </div>
        </dl>
      </section>

      <section className='card'>
        <h3>Points</h3>

        { editor.order.filter((key) => editor.points[key]).map((key) => {
          const point = editor.points[key];
          const number = midpoints.indexOf(key) + 1;
          const title = pointTitle(key, number);
          const update = (field) => (value) => dispatch({ type: 'update point', key, field, value });

          return (
            <div
              key={key}
              ref={(el) => { cardsRef.current[key] = el; }}
              className={`point-card${editor.linked === key ? ' linked' : ''}${active === key ? ' active' : ''}`}
              onMouseEnter={() => dispatch({ type: 'update linked', key, value: true })}
              onMouseLeave={() => dispatch({ type: 'update linked', key, value: false })}
              onFocus={(e) => focusCard(key, e.target)}>

              <div className='point-head'>
                <h4>
                  <button
                    type='button'
                    className='point-title'
                    onClick={() => {
                      setActive(key);
                      onShowPoint(key);
                    }}>
                    <PointMarker pointKey={key} number={number} />
                    {title}
                  </button>
                </h4>
                { isMidpoint(key) &&
                  <button
                    type='button'
                    className='remove'
                    aria-label={`Remove ${title}`}
                    disabled={saving || closing}
                    onClick={() => {
                      dispatch({ type: 'remove point', key });
                      // focus would fall back to the page: give it to the card before
                      setFocusTarget({ key: editor.order[editor.order.indexOf(key) - 1] });
                    }}>
                    <FontAwesomeIcon icon={faXmark} />
                  </button>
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
                readOnly={saving || closing}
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
                readOnly={saving || closing}
                onMouseDown={clickField(key)}
                inputRef={noAutofill} />
            </div>
          );
        })}
      </section>
    </SidePanel>
  );
}
