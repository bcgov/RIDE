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
import { faGripDots } from '@fortawesome/pro-solid-svg-icons';
import { faXmark } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import IconButton from '../components/shared/IconButton';

// Styling
import './DraggableRows.scss';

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
  children, id, index, item, isDraggable, remove, noX, rowName, footer, renderRow }) {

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

  // Only a filled row can be dragged; the empty last row shows a greyed grip
  const grip = isDraggable
    ? <button
        type="button"
        className="event-row-grip"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={`Reorder ${rowName} ${index + 1}`}>
        <FontAwesomeIcon icon={faGripDots} aria-hidden="true" />
      </button>

    : <span className="event-row-grip inactive" aria-hidden="true">
        <FontAwesomeIcon icon={faGripDots} />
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

/* A DraggableRows component is a container for a set of DraggableRow
 * components that each enclose a row's specific form fields.  It provides the
 * drag-and-drop context and maintains state for the rows, which consists
 * mainly of an ordered set of elements with an id and label, and optional extra
 * data fields.  It provides the state-changing callbacks to children as props.
 *
 * Props beyond the data ones:
 *   rowName: names a row in the grip and remove labels ("restriction")
 *   rowFooter: (item, index) => content under a filled row
 *   renderRow: lays a row out itself (see DraggableRow); Child may then be left out
 *   className: on the list
 */
export function DraggableRows({
  label, limit=5, itemsSource, Child, childErrors=[], dispatch,
  section, items=[], noX, noBlank, rowName='row', rowFooter, renderRow, className }) {

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  // change the selected value
  const change = (oldId, newValue) => {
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
      dispatch({ type: 'change order', section, value: arrayMove(items, oldIndex, newIndex) });
    }
  }

  const current = items.map((item) => item.id);

  return (
    <div className={`event-rows ${className || ''}`}>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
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
              remove={() => dispatch({ type: 'remove from list', section, id: item.id })}
              key={`${label} row ${i}`}
              noX={noX}
              rowName={rowName}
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
