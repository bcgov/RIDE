import { use, useEffect, useLayoutEffect, useRef } from 'react';

import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';

import { DebuggingContext, MapContext } from '../contexts';

import './ContextMenu.scss';

// OpenLayers pans and zooms on these keys from any element inside the map
const MAP_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', '+', '-']);

// options: [{ label, action, icon, disabled, debugging }]
export default function ContextMenu({ ref, options, setContextMenu, closeOnLeave = true }) {

  const debuggingIsOn = use(DebuggingContext);
  const map = use(MapContext)?.map;
  const items = options.filter((el) => !el.debugging || debuggingIsOn);
  const open = items.length > 0;

  // the last rows stay on screen while the menu closes
  const rowsRef = useRef([]);
  if (open) { rowsRef.current = items; }
  const rows = rowsRef.current;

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

    // callers put the box at the pointer; pull it back flush with the map edge,
    // so nothing is cut off and the pointer is still inside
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

    // capture phase: ahead of the page's own Escape handling, and of OpenLayers,
    // which has already panned or zoomed by the time a React handler runs
    const keydown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault(); // marks the press as used
        close();
      } else if (
        MAP_KEYS.has(e.key) && ref.current?.contains(e.target) &&
        !e.ctrlKey && !e.metaKey && !e.altKey // browser shortcuts pass
      ) {
        e.preventDefault(); // no keypress either, which OpenLayers also zooms on
        e.stopPropagation();
      }
    };

    // a menu that stays open on mouse leave closes on a left press outside it;
    // right-clicks reopen it elsewhere
    const pointerdown = (e) => {
      if (e.button === 0 && !ref.current?.contains(e.target)) { close(); }
    };

    document.addEventListener('keydown', keydown, true);
    if (!closeOnLeave) { document.addEventListener('pointerdown', pointerdown); }
    map?.on('movestart', close);
    // a move already under way when the menu opens fires no movestart
    view?.on(viewMoves, close);

    return () => {
      document.removeEventListener('keydown', keydown, true);
      document.removeEventListener('pointerdown', pointerdown);
      map?.un('movestart', close);
      view?.un(viewMoves, close);
    };
  }, [ref, open, closeOnLeave, map, setContextMenu]);

  return (
    <div
      ref={ref}
      className={`context-menu ${state}`}
      onMouseLeave={() => closeOnLeave && setContextMenu([])}
    >
      <div className="context-menu-list" role="menu">
        {rows.map((item, ii) => (
          <button
            type="button"
            role="menuitem"
            aria-disabled={item.disabled || undefined}
            className={`context-option ${item.debugging ? 'debugging' : ''}`}
            onClick={open ? item.action : undefined} // not while closing
            key={'option-' + ii}
          >
            {item.icon && <FontAwesomeIcon icon={item.icon} aria-hidden="true" />}
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
};
