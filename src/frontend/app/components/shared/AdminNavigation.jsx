// React
import { useState } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown, faGear, faMap, faUsers } from '@fortawesome/pro-regular-svg-icons';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react'
import { Link } from 'react-router';

// Styling
import './AdminNavigation.scss';

// https://headlessui.com/react/menu
export default function AdminNavigation(props) {
  /* Setup */
  // props
  const { showUsers, showMapSettings } = props;

  // States
  // Headless marks the entry under the pointer and the one reached with the keys alike
  const [byKeyboard, setByKeyboard] = useState(false);

  /* Rendering */
  // Hidden for users with neither item
  if (!showUsers && !showMapSettings) { return null; }

  // Main Component
  return (
    <Menu
      as="div"
      className="admin-nav"
      data-keyboard={byKeyboard ? '' : undefined}
      onKeyDownCapture={() => setByKeyboard(true)}  // Headless stops the keys it uses
      onPointerMove={() => setByKeyboard(false)}>
      <MenuButton className="admin-nav-btn">
        <FontAwesomeIcon icon={faGear} aria-hidden="true" />
        Admin
        <FontAwesomeIcon icon={faChevronDown} aria-hidden="true" className="admin-nav-chevron" />
      </MenuButton>

      {/* Not modal, so a click on another header control closes the menu and still lands */}
      <MenuItems transition modal={false} className="admin-nav-dropdown">
        {showUsers &&
          <MenuItem>
            <Link to="/users/" className="admin-nav-item">
              <FontAwesomeIcon icon={faUsers} aria-hidden="true" />
              Manage users
            </Link>
          </MenuItem>
        }

        {showMapSettings &&
          <MenuItem>
            <Link to="/mapsetup/" className="admin-nav-item">
              <FontAwesomeIcon icon={faMap} aria-hidden="true" />
              Map settings
            </Link>
          </MenuItem>
        }
      </MenuItems>
    </Menu>
  )
}
