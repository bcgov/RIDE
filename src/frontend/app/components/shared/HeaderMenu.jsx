// React
import { useState } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown } from '@fortawesome/pro-regular-svg-icons';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react'
import { Link, NavLink } from 'react-router';

// Styling
import './HeaderMenu.scss';
import './Switch.scss';

// An entry that switches something on and off. `rest` comes from Headless, whose role has no
// on and off for screen readers, and whose onClick closes the menu
function SwitchItem({ icon, label, checked, onChange, ...rest }) {
  return (
    <button
      {...rest}
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      className="header-menu-item"
      onMouseDown={(e) => e.preventDefault()}  // the focus stays on the menu, for its keys
      onClick={() => onChange(!checked)}>
      {icon && <FontAwesomeIcon icon={icon} aria-hidden="true" />}
      {label}

      <span className="ride-switch" data-checked={checked ? '' : undefined}>
        <span className="ride-switch-handle" />
      </span>
    </button>
  );
}

// A button in the header that opens a list of links and switches.
// Props:
//   icon, label: of the button
//   items: [{ to, label, icon }]; the icon is optional. A switch has `checked` and `onChange`,
//     called with the new value, in place of `to`. The menu stays open when it is used
//   markCurrent: marks the link to the page that is shown
//   className: its dropdown opens against the right edge of the nearest positioned element
// https://headlessui.com/react/menu
export default function HeaderMenu(props) {
  /* Setup */
  // props
  const { icon, label, items, markCurrent, className } = props;

  const ItemLink = markCurrent ? NavLink : Link;

  // States
  // Headless marks the entry under the pointer and the one reached with the keys alike
  const [byKeyboard, setByKeyboard] = useState(false);

  /* Handlers */
  // Enter and Space on a switch. Headless closes the menu on them, unless the event is prevented
  const switchOnKey = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') { return; }

    const current = document.getElementById(e.currentTarget.getAttribute('aria-activedescendant'));
    if (current?.getAttribute('role') !== 'menuitemcheckbox') { return; }

    e.preventDefault();
    if (!e.repeat) { current.click(); }
  };

  /* Rendering */
  // Main Component
  return (
    <Menu
      as="div"
      className={`header-menu ${className || ''}`}
      data-keyboard={byKeyboard ? '' : undefined}
      onKeyDownCapture={() => setByKeyboard(true)}  // Headless stops the keys it uses
      onPointerMove={() => setByKeyboard(false)}>
      <MenuButton className="header-menu-btn">
        <FontAwesomeIcon icon={icon} aria-hidden="true" />
        <span className="header-label">{label}</span>
        <FontAwesomeIcon icon={faChevronDown} aria-hidden="true" className="header-menu-chevron" />
      </MenuButton>

      {/* Not modal, so a click on another header control closes the menu and still lands */}
      <MenuItems transition modal={false} className="header-menu-dropdown" onKeyDown={switchOnKey}>
        {items.map((item) => (
          <MenuItem key={item.label}>
            {item.onChange
              ? <SwitchItem {...item} />
              : <ItemLink to={item.to} className="header-menu-item">
                  {item.icon && <FontAwesomeIcon icon={item.icon} aria-hidden="true" />}
                  {item.label}
                </ItemLink>
            }
          </MenuItem>
        ))}
      </MenuItems>
    </Menu>
  )
}
