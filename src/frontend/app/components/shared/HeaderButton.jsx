// External imports
import { Button } from '@headlessui/react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';

// Styling
import './HeaderButton.scss';

// The outlined buttons of the header. For one that switches something on and
// off, pass aria-pressed: it is filled while on
export default function HeaderButton(props) {
  /* Setup */
  // props
  const { icon, children, ...rest } = props;

  /* Rendering */
  // Main Component
  return (
    <Button className="header-btn" {...rest}>
      <FontAwesomeIcon icon={icon} aria-hidden="true" />
      <span className="header-label">{children}</span>
    </Button>
  )
}
