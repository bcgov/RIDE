// External imports
import { faBug } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import HeaderButton from './HeaderButton';

// Not in use yet: what the button opens has no wireframe. Its use in layout.jsx
// is commented out until then
export default function ReportBugButton(props) {
  /* Setup */
  // props
  const { onClick } = props;

  /* Rendering */
  // Main Component
  return <HeaderButton icon={faBug} onClick={onClick}>Report bug</HeaderButton>;
}
