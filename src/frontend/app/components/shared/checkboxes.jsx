// React
import { useId } from 'react';

// Internal imports
import Checkbox from './Checkbox';

// Styling
import './checkboxes.scss'

// List of checkboxes with its label at the left.
// Props:
//   label; without one, give an aria-label
//   itemsList: [{ id, name }]
//   itemsState: ids of the checked items
//   setItemsState: called with a function that returns the new ids
//   disabled
//   error: error text under the list; also turns the boxes red
//   size: 'medium' (32px rows, default) or 'large' (40px rows)
//   extraClasses: classes on the wrapper
export default function RIDECheckBoxes(props) {
  /* Setup */
  // Props
  const {
    label, itemsList, extraClasses, itemsState, setItemsState, disabled, error, size,
    'aria-label': ariaLabel,
  } = props;

  const baseId = useId();
  const labelId = `${baseId}-label`;
  const errorId = `${baseId}-error`;

  /* Rendering */
  // Main Component
  return (
    <div
      className={`ride-checkboxes ${extraClasses || ''}`}
      role="group"
      aria-label={ariaLabel}
      aria-labelledby={label ? labelId : undefined}
      aria-describedby={error ? errorId : undefined}>
      {label &&
        <span id={labelId} className={'ride-checkboxes-label'}>{label}</span>
      }

      <div className={'ride-checkboxes-items'}>
        {itemsList.map((item) => {
          const isChecked = itemsState.includes(item.id);
          return (
            <div key={item.id} className={`ride-checkboxes-items-row ${isChecked ? 'checked' : ''}`}>
              <Checkbox
                checked={isChecked}
                disabled={disabled}
                invalid={!!error}
                size={size}
                onChange={(checked) => setItemsState(() => {
                  if (checked) {
                    return [...itemsState, item.id];

                  } else {
                    return itemsState.filter((id) => id !== item.id);
                  }
                })}>
                {item.name}
              </Checkbox>
            </div>
          );
        })}

        {error &&
          <p id={errorId} className={'ride-checkboxes-error'}>{error}</p>
        }
      </div>
    </div>
  );
}
