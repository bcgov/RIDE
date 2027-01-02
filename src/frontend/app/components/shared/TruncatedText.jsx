// React
import { useState } from 'react';

// Internal imports
import Tooltip from './Tooltip';

// Styling
import './TruncatedText.scss';

// One line of text, cut off with an ellipsis when too long; the whole text then
// shows in a tooltip.
// Props: children (a string), className
export default function TruncatedText(props) {
  /* Setup */
  // Props
  const { children, className } = props;

  // States
  const [isCut, setIsCut] = useState(false);

  /* Rendering */
  // Main Component
  return (
    <Tooltip text={isCut ? children : ''}>
      <span
        className={`ride-truncated ${className || ''}`}
        onPointerEnter={(e) => setIsCut(e.currentTarget.scrollWidth > e.currentTarget.clientWidth)}>
        {children}
      </span>
    </Tooltip>
  );
}
