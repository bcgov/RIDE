// Internal imports
import { API_HOST, DEPLOYMENT_TAG, RELEASE } from '../../env.js';
import { getCookie } from "../../shared/helpers";
import { handleFormSubmit } from "../../shared/handlers";

// External imports
import { NavLink } from 'react-router';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown, faCircleUser, faUser, faUserShield } from '@fortawesome/pro-solid-svg-icons';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react'

// Styling
import './UserNavigation.scss';

// https://headlessui.com/react/menu
export default function UserNavigation(props) {
  /* Setup */
  // props
  const { authContext } = props;

  const isAdmin = !!authContext?.is_superuser;
  // DEV is tagged with a full commit hash, which is shortened as Git does. PROD has a tag and a release name
  const tag = DEPLOYMENT_TAG.replace(/^sha-([0-9a-f]{7})[0-9a-f]*$/, '$1');
  const release = [tag, RELEASE].filter(Boolean).join(' ');

  /* Rendering */
  // Main Component
  return authContext?.username && (
    <Menu as="div" className="user-nav">
      <MenuButton
        className={`user-nav-btn ${isAdmin ? 'user-nav-btn--admin' : ''}`}
        aria-label="Account settings">
        <FontAwesomeIcon icon={isAdmin ? faUserShield : faUser} aria-hidden="true" className="user-nav-icon" />
        <FontAwesomeIcon icon={faChevronDown} aria-hidden="true" className="user-nav-chevron" />
      </MenuButton>

      {/* Not modal, so a click on another header control closes the menu and still lands */}
      <MenuItems transition modal={false} className="user-nav-dropdown">
        <div className="user-nav-head">
          <FontAwesomeIcon icon={faCircleUser} aria-hidden="true" className="user-nav-avatar" />
          <p className="user-nav-email">{authContext.email}</p>

          {/* DBC22-7324: link to the user's notification settings */}
          { authContext.service_areas?.length > 0 &&
            <MenuItem>
              <NavLink className="user-nav-notifications" to="/notifications/">Notification settings</NavLink>
            </MenuItem>
          }

          <form method='post' action={`${API_HOST}/accounts/logout/`} onSubmit={handleFormSubmit}>
            <input type='hidden' name='csrfmiddlewaretoken' value={getCookie('csrftoken')} />
            {/* A menu item, so the arrow keys reach it and Enter or Space signs out */}
            <MenuItem>
              <button type='submit' className="user-nav-signout">Sign out</button>
            </MenuItem>
          </form>
        </div>

        {release &&
          <div className="user-nav-release">{release}</div>
        }
      </MenuItems>
    </Menu>
  )
}
