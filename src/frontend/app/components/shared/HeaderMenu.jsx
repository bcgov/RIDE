// React
import { useState } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown } from '@fortawesome/pro-regular-svg-icons';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react'
import { Link, NavLink } from 'react-router';

// Styling
import './HeaderMenu.scss';

// A button in the header that opens a list of links.
// Props:
//   icon, label: of the button
//   items: [{ to, label, icon }]; the icon is optional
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
      <MenuItems transition modal={false} className="header-menu-dropdown">
        {items.map((item) => (
          <MenuItem key={item.to}>
            <ItemLink to={item.to} className="header-menu-item">
              {item.icon && <FontAwesomeIcon icon={item.icon} aria-hidden="true" />}
              {item.label}
            </ItemLink>
          </MenuItem>
        ))}
      </MenuItems>
    </Menu>
  )
}
