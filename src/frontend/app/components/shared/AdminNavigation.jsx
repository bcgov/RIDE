// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faMap, faUsers } from '@fortawesome/pro-regular-svg-icons';
import { faChevronDown, faGear } from '@fortawesome/pro-solid-svg-icons';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react'
import { NavLink } from 'react-router';

// Styling
import './AdminNavigation.scss';

// https://headlessui.com/react/menu
export default function AdminNavigation(props) {
  /* Setup */
  // props
  const { showUsers, showMapSettings } = props;

  /* Rendering */
  // Hidden for users with neither item
  if (!showUsers && !showMapSettings) { return null; }

  // Main Component
  return (
    <Menu as="div" className="admin-nav">
      <MenuButton className="admin-nav-btn">
        <FontAwesomeIcon icon={faGear} aria-hidden="true" />
        Admin
        <FontAwesomeIcon icon={faChevronDown} aria-hidden="true" className="admin-nav-chevron" />
      </MenuButton>

      {/* Not modal, so a click on another header control closes the menu and still lands */}
      <MenuItems transition modal={false} className="admin-nav-dropdown">
        {showUsers &&
          <MenuItem>
            <NavLink to="/users/" className="admin-nav-item">
              <FontAwesomeIcon icon={faUsers} aria-hidden="true" />
              Manage users
            </NavLink>
          </MenuItem>
        }

        {showMapSettings &&
          <MenuItem>
            <NavLink to="/mapsetup/" className="admin-nav-item">
              <FontAwesomeIcon icon={faMap} aria-hidden="true" />
              Map settings
            </NavLink>
          </MenuItem>
        }
      </MenuItems>
    </Menu>
  )
}
