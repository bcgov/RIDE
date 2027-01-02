// React
import { useEffect, useId, useRef, useState } from 'react';

// External imports
import Skeleton from 'react-loading-skeleton';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faArrowRotateRight, faArrowTurnDownRight, faCity, faPlus, faRoad, faSignHanging,
} from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { addableLandmarks, isLoadingLandmarks, MAX_LANDMARKS } from './candidates';
import { getNearby } from './helpers';
import { getLandmarkIcon } from './icons';

// Wait for a pause in typing, as each search asks several services
const TYPING_PAUSE = 400;

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'places', label: 'Places', icon: faCity },
  { value: 'intersections', label: 'Intersections', icon: faRoad },
  { value: 'lki', label: 'LKI', icon: faSignHanging },
];

// The phrase with the searched text in bold, looked for in the landmark's name
// ("2km North of Exit 24") first
function Highlighted({ phrase, term }) {
  const text = phrase.toLowerCase();
  const name = text.indexOf(' of ') + 1;
  const start = term ? text.indexOf(term.toLowerCase(), name) : -1;
  if (start < 0) { return phrase; }

  const end = start + term.length;
  return <>{phrase.slice(0, start)}<strong>{phrase.slice(start, end)}</strong>{phrase.slice(end)}</>;
}

// Search field for the landmarks near a point. Focusing it opens a flyout around it with
// filters and up to six landmarks: suggestions, or matches for the text as it is typed.
// Arrow keys highlight one and Enter adds it.
// Props:
//   point, subkey, dispatch: as in Point
//   goToFunc: centers the map on coordinates
//   onAdd: called with the landmark to add
//   onFind: looks up the suggestions, for a point that has none
// https://www.w3.org/WAI/ARIA/apg/patterns/combobox/
export default function LandmarkSearch(props) {
  /* Setup */
  // Props
  const { point, subkey, dispatch, goToFunc, onAdd, onFind } = props;

  const baseId = useId();
  const listId = `${baseId}-list`;

  // Refs
  const flyoutRef = useRef();
  const inputRef = useRef();
  const timerRef = useRef();
  const searchRef = useRef(0); // the latest search; answers to older ones are ignored

  // States
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [filter, setFilter] = useState('all');
  const [active, setActive] = useState(null); // id of the highlighted landmark; rows move as answers come in
  const [waiting, setWaiting] = useState([]); // sources still to answer; 'typing' before the search

  const term = text.trim();
  const source = term ? point.searched : point.candidates;
  const landmarks = addableLandmarks(point, source, filter).slice(0, MAX_LANDMARKS);
  const isLoading = term ? waiting.length > 0 : isLoadingLandmarks(point);
  const problems = isLoading ? [] : (source || []).filter((landmark) => landmark.isError);
  const activeIndex = landmarks.findIndex((landmark) => landmark.id === active);

  // Effects
  useEffect(() => () => {
    clearTimeout(timerRef.current);
    searchRef.current += 1; // drops the answers still to come
  }, []);

  // The flyout is taller than the field it opens from
  useEffect(() => {
    if (open) { flyoutRef.current.scrollIntoView({ block: 'nearest' }); }
  }, [open]);

  /* Handlers */
  const search = (value) => {
    clearTimeout(timerRef.current);
    searchRef.current += 1;
    const current = searchRef.current;

    dispatch({ type: 'set search', subkey, search: value });
    setWaiting([]);
    if (!value) { return; }

    // A source that fails answers with an error, shown as one of the problems
    void getNearby(`set ${subkey}`, point, (action) => {
      if (current !== searchRef.current) { return; }

      if (action.type === 'add to pending') {
        setWaiting((sources) => [...sources, action.value]);
      } else {
        setWaiting((sources) => sources.filter((name) => name !== action.source));
        dispatch(action);
      }
    }, value);
  };

  const type = (value) => {
    setOpen(true);
    setText(value);
    setActive(null);
    search('');
    if (value.trim()) {
      setWaiting(['typing']);
      timerRef.current = setTimeout(() => search(value.trim()), TYPING_PAUSE);
    }
  };

  const close = () => {
    setOpen(false);
    setActive(null);
    setFilter('all');
    if (text) {
      setText('');
      search('');
    }
  };

  const add = (landmark) => {
    onAdd(landmark);
    setActive(null);
  };

  // Highlights the next landmark, or with -1 the previous one, round from either end
  const highlight = (step) => {
    if (!landmarks.length) { return; }
    const from = activeIndex < 0 && step < 0 ? 0 : activeIndex;
    setActive(landmarks[(from + step + landmarks.length) % landmarks.length].id);
  };

  const onKeyDown = (e) => {
    if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      inputRef.current.focus();
      close();

    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      inputRef.current.focus();
      setOpen(true);
      highlight(e.key === 'ArrowDown' ? 1 : -1);

    } else if (e.key === 'Enter' && e.target === inputRef.current) {
      e.preventDefault();
      if (landmarks[activeIndex]) {
        add(landmarks[activeIndex]);
      } else if (term) {
        search(term); // without waiting for the pause
      }
    }
  };

  /* Rendering */
  let status = '';
  if (isLoading) {
    status = 'Searching';
  } else if (landmarks.length) {
    status = `${landmarks.length} ${landmarks.length === 1 ? 'landmark' : 'landmarks'}`;
  } else if (term || source?.length) {
    status = 'No landmarks found';
  }

  // Main Component
  return (
    <div className="landmark-search">
      <label className="landmark-search-label" htmlFor={`${baseId}-input`}>Add nearby landmark</label>

      <div className="landmark-search-space">
        <div
          ref={flyoutRef}
          role="none"
          className={`landmark-search-box ${open ? 'open' : ''}`}
          onKeyDown={onKeyDown}
          // A click on the flyout leaves the focus in the field
          onMouseDown={(e) => { if (e.target !== inputRef.current) { e.preventDefault(); } }}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) { close(); } }}>
          <input
            ref={inputRef}
            id={`${baseId}-input`}
            type="text"
            role="combobox"
            className="ride-field-input"
            value={text}
            maxLength={100}
            placeholder="Search landmarks"
            autoComplete="off"
            spellCheck={false}
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            aria-activedescendant={open && activeIndex >= 0 ? `${baseId}-${activeIndex}` : undefined}
            onFocus={() => setOpen(true)}
            onClick={() => setOpen(true)}
            onChange={(e) => type(e.target.value)} />

          { open && <>
            <fieldset className="landmark-filters" aria-label="Show">
              {FILTERS.map(({ value, label, icon }) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={filter === value}
                  onClick={() => {
                    setFilter(value);
                    setActive(null);
                  }}>
                  { icon && <FontAwesomeIcon icon={icon} aria-hidden="true" /> }
                  {label}
                </button>
              ))}
            </fieldset>

            <div id={`${baseId}-heading`} className="landmark-search-heading">
              {term ? `Results for “${term}”` : 'Suggested'}
            </div>

            <div
              id={listId}
              role="listbox"
              className={`landmark-options ${term ? 'results' : ''}`}
              aria-labelledby={`${baseId}-heading`}>
              {landmarks.map((landmark, i) => (
                <div
                  key={landmark.id}
                  id={`${baseId}-${i}`}
                  role="option"
                  aria-selected={i === activeIndex}>
                  {/* For the mouse; the field takes the keys */}
                  <div
                    role="none"
                    className={`landmark-option ${i === activeIndex ? 'active' : ''}`}
                    onClick={() => add(landmark)}>
                    {/* Mouse only here; the same button is on the lists outside the flyout */}
                    <span
                      className="landmark-icon"
                      title={landmark.coords && 'Show on map'}
                      aria-hidden="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        goToFunc(landmark.coords);
                      }}>
                      <FontAwesomeIcon icon={getLandmarkIcon(landmark)} />
                    </span>

                    <span className="landmark-text"><Highlighted phrase={landmark.phrase} term={term} /></span>

                    { i === activeIndex &&
                      <kbd className="landmark-enter" aria-hidden="true">
                        <FontAwesomeIcon icon={faArrowTurnDownRight} />
                        Enter
                      </kbd>
                    }

                    <FontAwesomeIcon icon={faPlus} className="landmark-plus" aria-hidden="true" />
                  </div>
                </div>
              ))}
            </div>

            { isLoading && landmarks.length < MAX_LANDMARKS &&
              <div className="landmark-loading"><Skeleton width={250} height={20} /></div>
            }

            { !term && !isLoading && !source?.length &&
              <button type="button" className="event-text-link landmark-find" onClick={onFind}>
                <FontAwesomeIcon icon={faArrowRotateRight} aria-hidden="true" />
                Find nearby landmarks
              </button>
            }

            { problems.length > 0 &&
              <p className="ride-field-message landmark-search-problem">
                {problems.map((problem) => problem.phrase).join(' ')}
              </p>
            }

            <output className={`landmark-status ${status === 'No landmarks found' ? 'shown' : ''}`}>
              {status}
            </output>
          </> }
        </div>
      </div>
    </div>
  );
}
