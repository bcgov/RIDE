import { createContext, useId, useRef, useState } from 'react';

import './Tabs.scss';

// One tab. Props:
//   name: its key; label: the text on its handle, or other content that stays as wide when open
//   default: open first, even if it shows up late; otherwise the first tab is
//   count: number in a red badge after the label; none when 0 or not given
function Tab({ children }) {
  return <div className='tab-control'>{children}</div>;
}

export const TabContext = createContext('');

/* Every tab's body stays mounted, the closed ones hidden by CSS; inside one,
 * TabContext has the open tab's name.
 * Props:
 *   children: Tabs.Tab elements; falsy ones are skipped
 *   onChange: called with the name of a newly opened tab
 *   hideSingleTabHandle: no handles while there is only one tab
 *   errors: { [name]: true } turns a tab's handle red
 *   label: accessible name for the row of handles
 *   cropped: handles only as wide as their text, 24px apart and from the sides
 *   inert: out of reach of the pointer and the keyboard, such as under a panel that covers them
 *   className
 */
export default function Tabs(props) {
  const { children, onChange, hideSingleTabHandle, errors, label, cropped, inert, className } = props;

  const [selected, setSelected] = useState();
  const baseId = useId();
  const handlesRef = useRef();

  const tabs = (Array.isArray(children) ? children : [children]).filter(Boolean);
  const names = tabs.map((child) => child.props.name);

  // The opening tab is fixed on the first render that has a default one, so a later
  // change of `default` doesn't move the user; a selected tab that goes away falls back
  const [initial, setInitial] = useState();
  const preferred = tabs.find((child) => child.props.default)?.props.name;
  const fallback = names.includes(initial) ? initial : (preferred || names[0]);
  if (initial === undefined && preferred) { setInitial(preferred); }
  const currentTab = names.includes(selected) ? selected : fallback;

  const showHandles = tabs.length > 1 || !hideSingleTabHandle;

  const open = (name) => {
    if (currentTab !== name) {
      setSelected(name);
      onChange?.(name);
    }
  };

  const onKeyDown = (e) => {
    const index = names.indexOf(currentTab);
    const next = {
      ArrowRight: (index + 1) % names.length,
      ArrowLeft: (index - 1 + names.length) % names.length,
      Home: 0,
      End: names.length - 1,
    }[e.key];
    if (next === undefined) { return; }

    e.preventDefault();
    open(names[next]);
    handlesRef.current.children[next].focus();
  };

  return (
    <TabContext.Provider value={currentTab}>
      <div className={`tabs-control ${cropped ? 'tabs-control--cropped' : ''} ${className || ''}`} inert={inert}>
        { showHandles &&
          <div className='tabs-handles' role='tablist' aria-label={label} ref={handlesRef}>
            {tabs.map((child) => {
              const { name, label: tabLabel, count } = child.props;
              const isOpen = currentTab === name;
              return (
                <button
                  type="button"
                  role="tab"
                  id={`${baseId}-${name}-tab`}
                  aria-selected={isOpen}
                  aria-controls={`${baseId}-${name}-panel`}
                  tabIndex={isOpen ? 0 : -1}
                  key={`${name}-handle`}
                  className={`tab-handle ${isOpen ? 'active' : ''} ${errors?.[name] ? 'error' : ''}`}
                  onKeyDown={onKeyDown}
                  onClick={(e) => {
                    e.stopPropagation();
                    open(name);
                  }}
                >
                  {typeof tabLabel === 'string'
                    ? <span className='tab-label' data-label={tabLabel}>{tabLabel}</span>
                    : tabLabel
                  }
                  {!!count && <span className={`tab-count ${count > 9 ? 'tab-count--wide' : ''}`}>{count}</span>}
                </button>
              );
            })}
          </div>
        }

        {tabs.map((child) => {
          const name = child.props.name;
          return (
            <div
              key={`${name}-body`}
              role={showHandles ? 'tabpanel' : undefined}
              id={`${baseId}-${name}-panel`}
              aria-labelledby={showHandles ? `${baseId}-${name}-tab` : undefined}
              className={`tab-body ${currentTab === name ? 'open' : ''}`}
            >{child}</div>
          );
        })}
      </div>
    </TabContext.Provider>
  );
}

Tabs.Tab = Tab;
