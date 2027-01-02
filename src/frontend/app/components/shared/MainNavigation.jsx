// React
import { useLayoutEffect, useRef, useState } from 'react';

// External imports
import { faBars } from '@fortawesome/pro-regular-svg-icons';
import { NavLink } from 'react-router';

// Internal imports
import HeaderMenu from './HeaderMenu';

// Styling
import './MainNavigation.scss';

// The links to the pages, in the middle of the header. Where they don't all fit, as in a narrow
// or zoomed window, they are in a menu instead.
// Props:
//   links: [{ to, label }]
export default function MainNavigation({ links }) {
  /* Hooks */
  // Refs
  const navRef = useRef();
  const linksRef = useRef();

  // States
  const [fits, setFits] = useState(true);

  // Effects
  // The row stays on the page, out of sight, so that it is known when it fits again
  useLayoutEffect(() => {
    const measure = () => setFits(linksRef.current.offsetWidth <= navRef.current.clientWidth);
    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(navRef.current);
    observer.observe(linksRef.current);
    return () => observer.disconnect();
  }, []);

  /* Rendering */
  // Main Component
  return (
    <nav className={`main-nav ${fits ? '' : 'main-nav--menu'}`} aria-label="Main" ref={navRef}>
      <div className="main-nav-row">
        <div className="main-nav-links" ref={linksRef}>
          {links.map(({ to, label }) => <NavLink key={to} to={to} data-label={label}>{label}</NavLink>)}
        </div>
      </div>

      {!fits && <HeaderMenu icon={faBars} label="Menu" items={links} markCurrent />}
    </nav>
  );
}
