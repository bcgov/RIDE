// React
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faMagnifyingGlass, faXmark } from '@fortawesome/pro-regular-svg-icons';
import { faChevronDown, faSliders } from '@fortawesome/pro-solid-svg-icons';
import { Transition } from '@headlessui/react';

// Internal imports
import Button from '../components/shared/Button';
import IconButton from '../components/shared/IconButton';
import RadioTiles from '../components/shared/RadioTiles';

// Styling
import './Filters.scss';

// Keys of the collapsed sections, until the page is loaded again
const collapsedSections = new Set();

// Fades the list at an edge only while there is more to scroll to
const setFades = (el) => {
  el.style.setProperty('--fade-top', el.scrollTop > 0 ? '16px' : '0px');
  el.style.setProperty('--fade-bottom', el.scrollTop + el.clientHeight < el.scrollHeight - 1 ? '16px' : '0px');
};

// The map's Filters button and its panel, which is open when the page loads and stays open
// until the button, its X or Escape closes it.
// Props:
//   sections: [{ key, title, options, value, onChange, disabled }], each a list to choose one
//     from, with the props of RadioTiles
//   onToggled: called once the panel is in place, and once it is gone
//   ref: escape() clears the search it is pressed in or else closes the panel, and returns
//     false when there is nothing to do
export default function Filters({ ref, sections, onToggled }) {
  /* Setup */
  const id = useId();

  // Refs
  const buttonRef = useRef();
  const panelRef = useRef();
  const searchRef = useRef();
  const scrollRef = useRef();

  // States
  const [ open, setOpen ] = useState(true);
  const [ query, setQuery ] = useState('');
  const [ collapsed, setCollapsed ] = useState(() => new Set(collapsedSections));

  /* Handlers */
  const toggleOpen = () => {
    if (!open) { setQuery(''); }
    setOpen(!open);
  };

  const close = () => {
    if (panelRef.current.contains(document.activeElement)) { buttonRef.current.focus(); }
    setOpen(false);
  };

  const toggleSection = (key) => {
    if (!collapsedSections.delete(key)) { collapsedSections.add(key); }
    setCollapsed(new Set(collapsedSections));
  };

  useImperativeHandle(ref, () => ({
    escape() {
      if (!open) { return false; }
      if (query && document.activeElement === searchRef.current) {
        setQuery('');
      } else {
        close();
      }
      return true;
    },
  }), [open, query]);

  /* Helpers */
  const text = query.trim();
  const shown = sections
    .map((section) => ({
      ...section,
      options: section.options.filter(({ label }) => label.toLowerCase().includes(text.toLowerCase())),
    }))
    .filter((section) => section.options.length > 0);
  const rowCounts = shown.map(({ options }) => options.length).join();

  /* Hooks */
  // Effects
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

  // Rows come and go with the search, the sections and the other filters
  useLayoutEffect(() => setFades(scrollRef.current));

  // The row just chosen stays in view when a list over it gets shorter or longer
  useLayoutEffect(() => {
    const row = document.activeElement;
    if (scrollRef.current.contains(row)) { row.scrollIntoView({ block: 'nearest' }); }
  }, [rowCounts]);

  /* Rendering */
  // Main Component
  return (
    <>
      <Button
        className='map-filters-open'
        variant='secondary'
        bold
        icon={faSliders}
        buttonRef={buttonRef}
        aria-expanded={open}
        aria-controls={`${id}-panel`}
        onClick={toggleOpen}>
        Filters
      </Button>

      <Transition show={open} unmount={false} afterEnter={onToggled} afterLeave={onToggled}>
        <section ref={panelRef} id={`${id}-panel`} className='map-filters' aria-labelledby={`${id}-title`}>
          <div className='map-filters-head'>
            <h2 id={`${id}-title`}>Filters</h2>
            <IconButton variant='small' icon={faXmark} label='Close filters' tooltip='Close' onClick={close} />
          </div>

          <div className='map-filters-search'>
            <input
              ref={searchRef}
              type='text'
              aria-label='Search filters'
              placeholder='Search'
              autoComplete='off'
              spellCheck={false}
              value={query}
              onChange={(e) => setQuery(e.target.value)} />

            { query
              ? <button
                  type='button'
                  className='map-filters-clear'
                  aria-label='Clear search'
                  onClick={() => {
                    setQuery('');
                    searchRef.current.focus();
                  }}>
                  <FontAwesomeIcon icon={faXmark} aria-hidden='true' />
                </button>

              : <FontAwesomeIcon icon={faMagnifyingGlass} className='map-filters-search-icon' aria-hidden='true' />
            }
          </div>

          <div ref={scrollRef} className='map-filters-scroll'>
            { shown.map(({ key, title, ...group }) => {
              const expanded = !collapsed.has(key);
              // A search also finds rows in a collapsed section
              const visible = expanded || !!text;
              return (
                <div key={key} className={`map-filters-section ${visible ? '' : 'collapsed'}`}>
                  <h3>
                    <button
                      type='button'
                      aria-expanded={expanded}
                      aria-controls={`${id}-${key}`}
                      onClick={() => toggleSection(key)}>
                      {title}
                      <FontAwesomeIcon icon={faChevronDown} aria-hidden='true' />
                    </button>
                  </h3>

                  <div id={`${id}-${key}`} className='map-filters-rows' hidden={!visible}>
                    <RadioTiles {...group} stacked aria-label={title} />
                  </div>
                </div>
              );
            })}

            {/* Always on the page, as screen readers only read out what changes in it */}
            <output className='map-filters-empty'>
              {text && !shown.length ? `No filters match “${text}”` : ''}
            </output>
          </div>
        </section>
      </Transition>
    </>
  );
}
