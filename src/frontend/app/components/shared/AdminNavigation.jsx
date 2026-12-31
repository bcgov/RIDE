// External imports
import { faGear, faMap, faUsers } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import HeaderMenu from './HeaderMenu';

export default function AdminNavigation(props) {
  /* Setup */
  // props
  const { showUsers, showMapSettings } = props;

  const items = [
    showUsers && { to: '/users/', label: 'Manage users', icon: faUsers },
    showMapSettings && { to: '/mapsetup/', label: 'Map settings', icon: faMap },
  ].filter(Boolean);

  /* Rendering */
  // Hidden for users with neither item
  if (!items.length) { return null; }

  // Main Component
  return <HeaderMenu icon={faGear} label="Admin" items={items} />;
}
