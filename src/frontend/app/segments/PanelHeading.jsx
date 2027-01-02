// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faPencil } from '@fortawesome/pro-solid-svg-icons';

// Styling
import './PanelHeading.scss';

// Heading text of the road condition panels, after a pencil in a circle
export default function PanelHeading({ children }) {
  return (
    <span className="rcs-heading">
      <span className="rcs-heading-icon" aria-hidden="true">
        <FontAwesomeIcon icon={faPencil} />
      </span>

      {children}
    </span>
  );
}
