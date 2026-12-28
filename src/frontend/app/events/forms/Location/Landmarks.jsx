// React
import { useEffect, useRef, useState } from 'react';

// External imports
import Skeleton from 'react-loading-skeleton';
import {
  DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors,
} from '@dnd-kit/core';
import {
  arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { restrictToVerticalAxis, restrictToParentElement } from '@dnd-kit/modifiers';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faArrowRotateRight, faInputText, faPlus, faXmark } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { getLandmarkDispatch } from '../../../components/Map/layers/Pins';
import IconButton from '../../../components/shared/IconButton';
import Tooltip from '../../../components/shared/Tooltip';
import { gripDots, useAnnouncements, useKeepFocus } from '../../shared';
import { addableLandmarks, isLoadingLandmarks, MAX_LANDMARKS } from './candidates';
import { getNearby } from './helpers';
import { getLandmarkIcon } from './icons';
import LandmarkSearch from './LandmarkSearch';

const MAX_CUSTOM_LENGTH = 100;
const CUSTOM = { id: 'other', type: 'other', phrase: '', distance: Infinity };

// A landmark's icon; a button that centers the map on it when it has a place on the map
function LandmarkIcon({ landmark, goToFunc }) {
  const icon = <FontAwesomeIcon icon={getLandmarkIcon(landmark)} aria-hidden="true" />;

  if (!landmark.coords) {
    return <span className="landmark-icon">{icon}</span>;
  }

  return (
    <Tooltip text="Show on map">
      <button
        type="button"
        className="landmark-icon"
        aria-label={`Show on map: ${landmark.phrase}`}
        onClick={() => goToFunc(landmark.coords)}>
        {icon}
      </button>
    </Tooltip>
  );
}

// The custom landmark's text. It is kept on Enter or on leaving the field; an empty
// one never reaches the event, as its text would be published.
function CustomLandmark({ phrase, onChange, focusOnMount }) {
  /* Setup */
  // Refs
  const ref = useRef();

  // States
  const [draft, setDraft] = useState(phrase);
  const [synced, setSynced] = useState(phrase);
  const [focused, setFocused] = useState(false);

  // Follow the text when it changes outside the field
  if (synced !== phrase) {
    setSynced(phrase);
    setDraft(phrase);
  }

  // Effects
  useEffect(() => {
    if (focusOnMount) { ref.current.focus(); }
  }, []);

  /* Handlers */
  const commit = () => {
    if (draft !== phrase) { onChange(draft); }
  };

  /* Rendering */
  // Main Component
  return (
    <>
      <input
        ref={ref}
        type="text"
        className="landmark-custom"
        value={draft}
        maxLength={MAX_CUSTOM_LENGTH}
        placeholder="Enter custom landmark name"
        aria-label="Custom landmark"
        autoComplete="off"
        onChange={(e) => setDraft(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          commit();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          }
        }} />

      {focused &&
        <span className="landmark-count">{draft.length}/{MAX_CUSTOM_LENGTH}</span>
      }
    </>
  );
}

// A selected landmark: grip, icon, text and a remove button
function SelectedLandmark({ landmark, goToFunc, onRemove, children }) {
  /* Setup */
  const {
    attributes, listeners, setActivatorNodeRef, setNodeRef, transform, isDragging,
  } = useSortable({ id: landmark.id });

  const name = landmark.phrase || 'custom landmark';

  /* Rendering */
  // Main Component
  return (
    <li
      ref={setNodeRef}
      className={`landmark-selected ${children ? 'custom' : ''} ${isDragging ? 'dragging' : ''}`}
      style={{ transform: CSS.Translate.toString(transform) }}>
      <button
        type="button"
        className="event-row-grip"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={`Reorder ${name}`}>
        <FontAwesomeIcon icon={gripDots} aria-hidden="true" />
      </button>

      <LandmarkIcon landmark={landmark} goToFunc={goToFunc} />

      {children || <span className="landmark-text">{landmark.phrase}</span>}

      <IconButton
        icon={faXmark}
        label={`Remove ${name}`}
        tooltip="Remove"
        variant="small"
        className="landmark-remove"
        onClick={onRemove} />
    </li>
  );
}

// The landmarks chosen for a point, a search for more, and the nearest ones to add.
// Their order is the order they are published in.
export default function Landmarks({ point, subkey, dispatch, goToFunc, map }) {
  /* Setup */
  // Refs
  const rootRef = useRef();
  const keepFocus = useKeepFocus(rootRef, 'input');

  const nearby = point.nearby || [];
  const hasCustom = nearby.some((landmark) => landmark.id === CUSTOM.id);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  // States
  // The custom row is open, though it may have no text yet
  const [customOpen, setCustomOpen] = useState(false);

  const selected = customOpen && !hasCustom ? [...nearby, CUSTOM] : nearby;
  const suggestions = addableLandmarks(point, point.candidates).slice(0, MAX_LANDMARKS);
  const problems = (point.candidates || []).filter((candidate) => candidate.isError);
  const isLoading = isLoadingLandmarks(point);

  /* Handlers */
  const handleDragEnd = ({ active, over }) => {
    if (!over || active.id === over.id) { return; }

    const oldIndex = selected.findIndex((landmark) => landmark.id === active.id);
    const newIndex = selected.findIndex((landmark) => landmark.id === over.id);
    const value = arrayMove(selected, oldIndex, newIndex).filter((landmark) => landmark !== CUSTOM);
    dispatch({ type: 'change nearby order', subkey, value });
  };

  const add = (candidate) => {
    keepFocus('.landmark-add');
    dispatch({ type: 'add nearby', key: subkey, candidate });
  };

  const remove = (id) => {
    keepFocus('.landmark-remove');
    if (id === CUSTOM.id) { setCustomOpen(false); }
    dispatch({ type: 'remove nearby', key: subkey, id });
  };

  const setCustom = (phrase) => {
    setCustomOpen(true);
    if (!phrase.trim()) {
      dispatch({ type: 'remove nearby', key: subkey, id: CUSTOM.id });
    } else if (hasCustom) {
      dispatch({
        type: 'change nearby order',
        subkey,
        value: nearby.map((landmark) => (landmark.id === CUSTOM.id ? { ...landmark, phrase } : landmark)),
      });
    } else {
      add({ ...CUSTOM, phrase });
    }
  };

  // Saved events come without suggestions. Looking them up also updates the chosen
  // landmarks, so it waits to be asked
  const refresh = () => getNearby(`set ${subkey}`, point, getLandmarkDispatch(map[subkey], dispatch));

  const announcements = useAnnouncements(
    selected.map((landmark) => landmark.id),
    (id) => selected.find((landmark) => landmark.id === id)?.phrase || 'Custom landmark',
  );

  /* Rendering */
  // Main Component
  return (
    <div className="landmarks" ref={rootRef}>
      <h6 className="landmarks-title">Closest landmark</h6>

      { selected.length === 0 && <p className="landmarks-none">None selected</p> }

      { selected.length > 0 &&
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          accessibility={{ announcements }}
          onDragEnd={handleDragEnd}
          modifiers={[restrictToVerticalAxis, restrictToParentElement]}>
          <SortableContext items={selected} strategy={verticalListSortingStrategy}>
            <ul className="landmarks-selected" aria-label="Closest landmarks">
              {selected.map((landmark) => (
                <SelectedLandmark
                  key={landmark.id}
                  landmark={landmark}
                  goToFunc={goToFunc}
                  onRemove={() => remove(landmark.id)}>
                  { landmark.id === CUSTOM.id &&
                    <CustomLandmark phrase={landmark.phrase} onChange={setCustom} focusOnMount={customOpen} />
                  }
                </SelectedLandmark>
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      }

      <LandmarkSearch
        point={point}
        subkey={subkey}
        dispatch={dispatch}
        goToFunc={goToFunc}
        onAdd={add}
        onFind={refresh} />

      <ul className="landmarks-suggested" aria-label="Suggested landmarks">
        {suggestions.map((landmark) => (
          <li key={landmark.id} className="landmark-suggestion">
            <LandmarkIcon landmark={landmark} goToFunc={goToFunc} />

            <button
              type="button"
              className="landmark-add"
              aria-label={`Add ${landmark.phrase}`}
              onClick={() => add(landmark)}>
              <span className="landmark-text">{landmark.phrase}</span>
              <FontAwesomeIcon icon={faPlus} aria-hidden="true" />
            </button>
          </li>
        ))}

        { isLoading && suggestions.length < MAX_LANDMARKS &&
          <li className="landmark-loading"><Skeleton width={250} height={20} /></li>
        }

        { problems.length > 0 && !isLoading &&
          <li className="landmark-problem">
            {problems.map((problem) => problem.phrase).join(' ')}{' '}
            <button type="button" className="event-text-link" onClick={refresh}>Try again</button>
          </li>
        }

        { !isLoading && !point.candidates?.length &&
          <li className="landmark-find">
            <button type="button" className="event-text-link" onClick={refresh}>
              <FontAwesomeIcon icon={faArrowRotateRight} aria-hidden="true" />
              Find nearby landmarks
            </button>
          </li>
        }

        { !hasCustom && !customOpen &&
          <li className="landmark-suggestion">
            <span className="landmark-icon"><FontAwesomeIcon icon={faInputText} aria-hidden="true" /></span>

            <button
              type="button"
              className="landmark-add"
              aria-label="Add custom landmark"
              onClick={() => setCustomOpen(true)}>
              <span className="landmark-text">Custom landmark</span>
              <FontAwesomeIcon icon={faPlus} aria-hidden="true" />
            </button>
          </li>
        }
      </ul>
    </div>
  );
}
