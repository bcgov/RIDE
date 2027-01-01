// React
import { useEffect, useLayoutEffect, useRef } from 'react';

// External imports
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  restrictToVerticalAxis,
  restrictToParentElement,
} from '@dnd-kit/modifiers';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faXmark } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import IconButton from '../components/shared/IconButton';

// Styling
import './DraggableRows.scss';

// The design's grip, with smaller dots than Font Awesome's
export const gripDots = {
  prefix: 'ride',
  iconName: 'grip-dots',
  icon: [
    10.5, 5.25, [], '',
    'M8.75 .875a.875 .875 0 1 1 1.75 0a.875 .875 0 1 1-1.75 0M4.375 .875a.875 .875 0 1 1 1.75 0a.875 .875 0 1 1-1.75 0'
      + 'M0 .875a.875 .875 0 1 1 1.75 0a.875 .875 0 1 1-1.75 0M8.75 4.375a.875 .875 0 1 1 1.75 0a.875 .875 0 1 1-1.75 0'
      + 'M4.375 4.375a.875 .875 0 1 1 1.75 0a.875 .875 0 1 1-1.75 0M0 4.375a.875 .875 0 1 1 1.75 0a.875 .875 0 1 1-1.75 0',
  ],
};

/* What a screen reader hears as a row is moved, in place of dnd-kit's own words, which have
 * only the ids of the rows. ids: the rows in their order; getName: the name of one, by its id
 */
export function useAnnouncements(ids, getName) {
  const movedRef = useRef(false);
  const place = (id) => `position ${ids.indexOf(id) + 1} of ${ids.length}`;

  return {
    onDragStart: ({ active }) => {
      movedRef.current = false;
      return `Picked up ${getName(active.id)}, at ${place(active.id)}.`;
    },
    // It starts over its own place, which would replace the words above at once
    onDragOver: ({ active, over }) => {
      if (!over || (!movedRef.current && over.id === active.id)) { return undefined; }
      movedRef.current = true;
      return `${getName(active.id)} is at ${place(over.id)}.`;
    },
    onDragEnd: ({ active, over }) => `${getName(active.id)} was dropped at ${place((over || active).id)}.`,
    onDragCancel: ({ active }) => `Moving was cancelled. ${getName(active.id)} is back at ${place(active.id)}.`,
  };
}

/* A DraggableRow is a container for form fields that participates in a set of
 * rows enclosed by a DraggableRows component.  The parent component provides
 * the drag-and-drop functionality in a vertical list; the row provides the
 * grip button for dragging and a trailing remove button.
 *
 * The specific form fields for the row are children of the DraggableRow.  All
 * state is maintained by the parent component, with state-changing callbacks
 * passed in as props.
 *
 * renderRow, when given, lays the row out itself from { item, index, isBlank,
 * grip, remove, children }; footer goes under the row.
 */
function DraggableRow({
  children, id, index, item, isDraggable, remove, noX, rowName, gripIcon, footer, renderRow }) {

  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
  } = useSortable({ id });

  const style = {
    transform: CSS.Translate.toString(transform),
    transition: null,
  };

  // Only a filled row can be dragged; on the empty last row the grip is only drawn
  const grip = isDraggable
    ? <button
        type="button"
        className="event-row-grip"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={`Reorder ${rowName} ${index + 1}`}>
        <FontAwesomeIcon icon={gripIcon} aria-hidden="true" />
      </button>

    : <span className="event-row-grip inactive" aria-hidden="true">
        <FontAwesomeIcon icon={gripIcon} />
      </span>;

  // The empty last row has no remove button, only a space that keeps it aligned
  let removeButton = null;
  if (!noX) {
    removeButton = isDraggable
      ? <IconButton
          icon={faXmark}
          label={`Remove ${rowName}`}
          variant="small"
          className="event-row-remove"
          onClick={() => remove(id)} />

      : <span className="event-row-remove-space" aria-hidden="true" />;
  }

  return (
    <div
      className="event-row"
      ref={isDraggable ? setNodeRef : null}
      style={style}
    >
      { renderRow
        ? renderRow({ item, index, isBlank: !isDraggable, grip, remove: removeButton, children })

        : <div className="event-row-main">
            {grip}

            <div className="event-row-body">
              { children }
            </div>

            {removeButton}
          </div>
      }

      { footer }
    </div>
  );
}

/* For buttons that go away when they're used, such as Remove and Add. Without this
 * the keyboard focus would go to the top of the page.
 *   rootRef: what the buttons are in
 *   fallback: selector of the field to go to when none of the buttons is left
 * Returns a function to call with the buttons' selector, before the change. The focus then
 * goes to the button that comes in its place, or else to the last one.
 */
export function useKeepFocus(rootRef, fallback) {
  const usedRef = useRef(null);

  // Not useEffect: one that is still waiting from an earlier render would run before the change
  useLayoutEffect(() => {
    if (!usedRef.current) { return; }
    const { selector, index } = usedRef.current;
    usedRef.current = null;

    const buttons = [...rootRef.current.querySelectorAll(selector)];
    const next = buttons[index] || buttons.at(-1) || [...rootRef.current.querySelectorAll(fallback)].at(-1);
    next?.focus();
  });

  return (selector) => {
    const used = document.activeElement;
    if (!used?.matches(`${selector}:focus-visible`)) { return; }
    usedRef.current = { selector, index: [...rootRef.current.querySelectorAll(selector)].indexOf(used) };
  };
}

/* A DraggableRows component is a container for a set of DraggableRow
 * components that each enclose a row's specific form fields.  It provides the
 * drag-and-drop context and maintains state for the rows, which consists
 * mainly of an ordered set of elements with an id and label, and optional extra
 * data fields.  It provides the state-changing callbacks to children as props.
 *
 * Props beyond the data ones:
 *   rowName: names a row in the grip and remove labels ("restriction")
 *   gripIcon: icon of the grips, instead of the small dots
 *   rowFooter: (item, index) => content under a filled row
 *   renderRow: lays a row out itself (see DraggableRow); Child may then be left out
 *   nextField: selector of the row's field to go to once its item is chosen
 *   errorId: id of the error of the list as a whole, for its empty row
 *   className: on the list
 */
export function DraggableRows({
  label, limit=5, itemsSource, Child, childErrors=[], dispatch,
  section, items=[], noX, noBlank, rowName='row', gripIcon=gripDots, rowFooter, renderRow, nextField, errorId, className }) {

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  // Rows are keyed by position, so the focus has to follow the one moved by keyboard
  const listRef = useRef();
  const movedToRef = useRef(null);
  useEffect(() => {
    if (movedToRef.current === null) { return; }
    listRef.current.querySelectorAll('.event-row-grip')[movedToRef.current]?.focus();
    movedToRef.current = null;
  }, [items]);

  // The blank row goes away at the limit, or when it's no longer asked for, and the focus with it.
  // This is its field, just filled in. If it's still there, react-select handles the focus
  const filledRef = useRef(null);
  const chosenRef = useRef(null); // the id just chosen, when its row has a next field
  useLayoutEffect(() => {
    const index = items.findIndex((item) => item.id === chosenRef.current);
    if (index >= 0) {
      listRef.current.querySelectorAll('.event-row')[index].querySelector(nextField)?.focus();
    } else if (filledRef.current && !filledRef.current.isConnected) {
      [...listRef.current.querySelectorAll('.form-select__input')].at(-1).focus();
    }
    filledRef.current = null;
    chosenRef.current = null;
  }, [items, nextField]);

  const keepFocus = useKeepFocus(listRef, 'input:not([type="hidden"], :disabled)');
  const remove = (id) => {
    keepFocus('.event-row-remove');
    dispatch({ type: 'remove from list', section, id });
  };

  // change the selected value
  const change = (oldId, newValue) => {
    filledRef.current = oldId === 0 ? document.activeElement : null;
    chosenRef.current = nextField ? newValue.id : null;
    dispatch({ type: 'update list', section, id: oldId, value: newValue });
  };

  // update the item with extra information
  const update = (id, updates) => {
    dispatch( { type: 'update item', section, id, value: updates })
  };

  function handleDragEnd(event) {
    if (event.over && event.active.id !== event.over.id) {
      const oldIndex = items.findIndex((el) => el.id === event.active.id);
      const newIndex = items.findIndex((el) => el.id === event.over.id);
      if (event.activatorEvent.type === 'keydown') { movedToRef.current = newIndex; }
      dispatch({ type: 'change order', section, value: arrayMove(items, oldIndex, newIndex) });
    }
  }

  const current = items.map((item) => item.id);

  const getName = (id) => {
    const index = current.indexOf(id);
    return items[index]?.label || `${rowName} ${index + 1}`;
  };
  const announcements = useAnnouncements(current, getName);

  return (
    <div ref={listRef} className={`event-rows ${className || ''}`}>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        accessibility={{ announcements }}
        onDragEnd={handleDragEnd}
        modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      >
        <SortableContext items={items} strategy={verticalListSortingStrategy}>
          {/* current items */}
          {items.map((item, i) => (
            <DraggableRow
              id={item.id}
              index={i}
              item={item}
              isDraggable={true}
              remove={() => remove(item.id)}
              key={`${label} row ${i}`}
              noX={noX}
              rowName={rowName}
              gripIcon={gripIcon}
              footer={rowFooter?.(item, i)}
              renderRow={renderRow}
            >
              { Child &&
                <Child
                  id={item.id}
                  index={i}
                  item={{ ...item, value: item.id, label: item.label }}
                  itemsSource={itemsSource}
                  change={change}
                  update={update}
                  current={current}
                  dispatch={dispatch}
                  errors={childErrors[i]}
                />
              }
            </DraggableRow>
          ))}

          {/* empty row if more allowed */}
          { items.length < limit && !noBlank &&
            <DraggableRow
              id={0}
              index={items.length}
              item={{id: 0, label: ''}}
              isDraggable={false}
              remove={() => null}
              key={`empty row`}
              noX={noX}
              rowName={rowName}
              gripIcon={gripIcon}
              renderRow={renderRow}
            >
              { Child &&
                <Child
                  id={0}
                  index={items.length}
                  item={{id: 0, label: ''}}
                  itemsSource={itemsSource}
                  change={change}
                  update={update}
                  current={current}
                  errorId={errorId}
                />
              }
            </DraggableRow>
          }
        </SortableContext>
      </DndContext>
    </div>
  );
}

export function getCookie(key) {
  const cookies = document.cookie.split('; ')
  const cookie = cookies.filter(c => c.startsWith(key + '='))
  if (cookie[0]) { return cookie[0].split('=')[1]; }
  return '';
}
