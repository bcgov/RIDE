import { use, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faBug } from '@fortawesome/pro-regular-svg-icons';

import { DebuggingContext, MapContext } from '../contexts';

import './ContextMenu.scss';

// Opens where the caller puts its box, 4px right of and below the pointer on every map, and
// closes on a press outside it, on Escape and as the map moves.
// options: [{ label, action, icon, disabled, debugging }]
// narrow: the smaller menu for the pins of the event form
export default function ContextMenu({ ref, options, setContextMenu, narrow }) {

  const debuggingIsOn = use(DebuggingContext);
  const map = use(MapContext)?.map;
  const getRows = (from) => from.filter((el) => !el.debugging || debuggingIsOn);
  const open = getRows(options).length > 0;

  const listRef = useRef();

  // the last rows stay on screen, as they were, while the menu closes
  const [last, setLast] = useState({ options: [], narrow });
  if (open && (last.options !== options || last.narrow !== narrow)) { setLast({ options, narrow }); }
  const shown = open ? { options, narrow } : last;
  const rows = getRows(shown.options);

  // callers push a new empty list on every map click; only a menu that was
  // open has something to close
  let state = '';
  if (open) {
    state = 'open';
  } else if (rows.length > 0) {
    state = 'closing';
  }

  const placedRef = useRef(); // where the menu last opened

  useLayoutEffect(() => {
    const el = ref.current;

    if (!open) {
      // a right-click that opens nothing has already moved the box: close in place
      Object.assign(el.style, placedRef.current);
      return;
    }

    // pull it back flush with the map edge, so nothing is cut off
    const box = el.offsetParent;
    if (box) {
      const maxLeft = box.clientWidth - el.offsetWidth;
      const maxTop = box.clientHeight - el.offsetHeight;
      if (el.offsetLeft > maxLeft) { el.style.left = Math.max(maxLeft, 0) + 'px'; }
      if (el.offsetTop > maxTop) { el.style.top = Math.max(maxTop, 0) + 'px'; }
    }
    placedRef.current = { left: el.style.left, top: el.style.top };
  }, [ref, open, options, debuggingIsOn]);

  useEffect(() => {
    if (!open) { return; }

    const close = () => setContextMenu([]);
    const view = map?.getView();
    const viewMoves = ['change:center', 'change:resolution'];

    // capture phase: ahead of the page's own Escape handling
    const keydown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault(); // marks the press as used
        close();
      }
    };

    const pointerdown = (e) => {
      if (ref.current?.contains(e.target)) { return; }

      // a right-click moves the box next, so there is no close motion to show
      if (e.button !== 0 || e.ctrlKey) { setLast({ options: [] }); }
      close();
    };

    document.addEventListener('keydown', keydown, true);
    document.addEventListener('pointerdown', pointerdown);
    map?.on('movestart', close);
    // a move already under way when the menu opens fires no movestart
    view?.on(viewMoves, close);

    return () => {
      document.removeEventListener('keydown', keydown, true);
      document.removeEventListener('pointerdown', pointerdown);
      map?.un('movestart', close);
      view?.un(viewMoves, close);
    };
  }, [ref, open, map, setContextMenu]);

  // rows that debug mode hides don't wait on the map until it is switched on
  useEffect(() => {
    if (!open && options.length > 0) { setContextMenu([]); }
  }, [open, options, setContextMenu]);

  // The menu takes focus while it is open, so the arrow keys work straight away.
  // It goes back only if it is still in the menu: an item may have moved it on
  useEffect(() => {
    if (!open) { return; }

    const list = listRef.current;
    const previous = document.activeElement;
    list.focus({ preventScroll: true });

    return () => {
      if (list.contains(document.activeElement)) { previous?.focus({ preventScroll: true }); }
    };
  }, [open, options]);

  const onKeyDown = (e) => {
    const items = [...listRef.current.children];
    const index = items.indexOf(document.activeElement);
    const next = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (Math.max(index, 0) - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    }[e.key];
    if (next === undefined) { return; }

    e.preventDefault();
    items[next].focus();
  };

  return (
    <div
      ref={ref}
      className={`context-menu ${state} ${shown.narrow ? 'narrow' : ''}`}
      // closed: back to where the open motion starts
      onTransitionEnd={(e) => { if (!open && e.propertyName === 'visibility') { setLast({ options: [] }); } }}
    >
      <div
        ref={listRef}
        className="context-menu-list"
        role="menu"
        aria-label="Map actions"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        {rows.map((item, ii) => (
          <button
            type="button"
            role="menuitem"
            aria-disabled={item.disabled || undefined}
            className={`context-option ${item.debugging ? 'debugging' : ''}`}
            onClick={open ? item.action : undefined} // not while closing
            key={'option-' + ii}
          >
            {(item.icon || item.debugging) &&
              <FontAwesomeIcon icon={item.icon || faBug} aria-hidden="true" />
            }
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
};
