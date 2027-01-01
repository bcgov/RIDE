// External imports
import { faBug, faGear, faMap, faUsers } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import HeaderMenu from './HeaderMenu';

// The Admin menu. Props:
//   showUsers, showMapSettings, showDebug: which entries it has
//   debuggingIsOn, setDebuggingIsOn: of debug mode, a switch in the menu
export default function AdminNavigation(props) {
  /* Setup */
  // props
  const { showUsers, showMapSettings, showDebug, debuggingIsOn, setDebuggingIsOn } = props;

  const items = [
    showUsers && { to: '/users/', label: 'Manage users', icon: faUsers },
    showMapSettings && { to: '/mapsetup/', label: 'Map settings', icon: faMap },
    showDebug && { label: 'Debug mode', icon: faBug, checked: debuggingIsOn, onChange: setDebuggingIsOn },
  ].filter(Boolean);

  /* Rendering */
  // Hidden for users without any of them
  if (!items.length) { return null; }

  // Main Component
  return <HeaderMenu icon={faGear} label="Admin" items={items} />;
}
