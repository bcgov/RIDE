// React
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faMagnifyingGlass, faXmark } from '@fortawesome/pro-regular-svg-icons';
import { faChevronDown, faSliders } from '@fortawesome/pro-solid-svg-icons';
import { Transition } from '@headlessui/react';

// Styling
import './Filters.scss';

// OpenLayers pans and zooms on these keys from any element inside the map
const MAP_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', '+', '-']);

// collapsed section keys last until the page reloads
const collapsedSections = new Set();

// fade the list at an edge only while there is more to scroll to
const setFades = (el) => {
  el.style.setProperty('--fade-t', el.scrollTop > 0 ? '16px' : '0px');
  el.style.setProperty('--fade-b', el.scrollTop + el.clientHeight < el.scrollHeight - 1 ? '16px' : '0px');
};

// sections: [{ key, title, disabled, rows: [{ key, label, checked, onSelect }] }],
// each a list of radio rows. Open when the page loads, and stays open until the
// button, X or Escape closes it;
// the page calls ref.current.escape() and gets false when there was nothing to do
export default function Filters({ ref, sections }) {
  const id = useId();
  const [ open, setOpen ] = useState(true);
  const [ query, setQuery ] = useState('');
  const [ collapsed, setCollapsed ] = useState(() => new Set(collapsedSections));
  const buttonRef = useRef();
  const panelRef = useRef();
  const searchRef = useRef();
  const scrollRef = useRef();

  const show = () => {
    setQuery('');
    setOpen(true);
  };

  const close = (refocus) => {
    setOpen(false);
    if (refocus) { buttonRef.current.focus(); }
  };

  useImperativeHandle(ref, () => ({
    escape() {
      if (!open) { return false; }
      if (document.activeElement === searchRef.current && query) {
        setQuery('');
      } else {
        close(panelRef.current.contains(document.activeElement));
      }
      return true;
    },
  }), [open, query]);

  // capture phase, ahead of OpenLayers; no preventDefault, so the list still scrolls
  useEffect(() => {
    const stop = (e) => {
      if (
        MAP_KEYS.has(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey &&
        (buttonRef.current?.contains(e.target) || panelRef.current?.contains(e.target))
      ) {
        e.stopPropagation();
      }
    };
    document.addEventListener('keydown', stop, true);
    document.addEventListener('keypress', stop, true);
    return () => {
      document.removeEventListener('keydown', stop, true);
      document.removeEventListener('keypress', stop, true);
    };
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    const update = () => setFades(el);
    const observer = new ResizeObserver(update);
    observer.observe(el);
    el.addEventListener('scroll', update, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', update);
    };
  }, []);

  // rows shown or hidden by search, sections or filters
  useLayoutEffect(() => setFades(scrollRef.current));

  const toggle = (key) => {
    if (!collapsedSections.delete(key)) { collapsedSections.add(key); }
    setCollapsed(new Set(collapsedSections));
  };

  const raw = query.trim();
  const q = raw.toLowerCase();
  const shown = sections
    .map((section) => ({ ...section, rows: section.rows.filter((row) => row.label.toLowerCase().includes(q)) }))
    .filter((section) => section.rows.length > 0);

  return (
    <>
      <button
        ref={buttonRef}
        type='button'
        className='map-filters-btn'
        aria-expanded={open}
        aria-controls={`${id}-panel`}
        onClick={() => open ? close() : show()}>
        <FontAwesomeIcon icon={faSliders} />
        Filters
      </button>

      <Transition show={open} unmount={false}>
        <section ref={panelRef} id={`${id}-panel`} className='map-filters' aria-labelledby={`${id}-title`}>
          <div className='map-filters-head'>
            <h2 id={`${id}-title`}>Filters</h2>
            <button type='button' className='map-filters-close' aria-label='Close filters' onClick={() => close(true)}>
              <FontAwesomeIcon icon={faXmark} />
            </button>
          </div>

          <div className='map-filters-search'>
            <input
              ref={searchRef}
              type='search'
              placeholder='Search'
              aria-label='Search filters'
              autoComplete='off'
              spellCheck={false}
              value={query}
              onChange={(e) => setQuery(e.target.value)} />

            { raw
              ? <button
                  type='button'
                  className='map-filters-clear'
                  aria-label='Clear search'
                  onClick={() => { setQuery(''); searchRef.current.focus(); }}>
                  <FontAwesomeIcon icon={faXmark} />
                </button>
              : <FontAwesomeIcon icon={faMagnifyingGlass} />
            }
          </div>

          <div ref={scrollRef} className='map-filters-scroll'>
            { shown.map((section) => {
              const expanded = !collapsed.has(section.key);
              return (
                <fieldset
                  key={section.key}
                  className={`map-filters-section${expanded || q ? '' : ' collapsed'}`}
                  disabled={section.disabled}>
                  <legend>
                    <button
                      type='button'
                      className='map-filters-heading'
                      aria-expanded={expanded}
                      aria-controls={`${id}-${section.key}`}
                      onClick={() => toggle(section.key)}>
                      {section.title}
                      <FontAwesomeIcon icon={faChevronDown} />
                    </button>
                  </legend>

                  {/* a search still finds rows in a collapsed section */}
                  <div id={`${id}-${section.key}`} className='map-filters-group' hidden={!expanded && !q}>
                    { section.rows.map((row) => (
                      <label key={row.key} className='map-filters-row'>
                        <input
                          type='radio'
                          name={`${id}-${section.key}`}
                          checked={row.checked}
                          onChange={row.onSelect} />
                        <span>{row.label}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              );
            })}

            { q && !shown.length &&
              <p className='map-filters-empty'>No filters match “{raw}”</p>
            }
          </div>
        </section>
      </Transition>
    </>
  );
}
