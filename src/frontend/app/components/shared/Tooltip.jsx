// React
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// Styling
import './Tooltip.scss';

// Gap between the control and the tooltip, and the inset kept from the window edges
const GAP = 7;
const MARGIN = 8;

// Hover tooltip for a single control.
// Props:
//   text: the tooltip text; nothing shows when empty
//   children: the control; the wrapper has no box, so layout is unchanged
// The tooltip is a fixed layer on document.body, so no panel overflow clips it.
// It sits below the control, flips above near the bottom of the window, and
// shows on hover or keyboard focus.
export default function Tooltip(props) {
  /* Setup */
  // Props
  const { text, children } = props;

  // Refs
  const tipRef = useRef();

  // States
  const [anchor, setAnchor] = useState(null);

  // Effects
  // Placed before paint, once the tooltip's own size is known
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (!anchor || !tip) { return; }

    const r = anchor.getBoundingClientRect();
    const t = tip.getBoundingClientRect();

    let top = r.bottom + GAP;
    if (top + t.height > window.innerHeight - MARGIN) {
      top = r.top - GAP - t.height;
    }

    const left = r.left + (r.width / 2) - (t.width / 2);

    tip.style.top = `${Math.max(top, MARGIN)}px`;
    tip.style.left = `${Math.min(Math.max(left, MARGIN), window.innerWidth - MARGIN - t.width)}px`;
  }, [anchor, text]);

  // Scrolling anywhere or resizing would leave it floating, so it hides
  useEffect(() => {
    if (!anchor) { return; }

    const hide = () => setAnchor(null);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);

    return () => {
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [anchor]);

  /* Handlers */
  const hide = () => setAnchor(null);

  const onFocus = (e) => {
    // Keyboard focus only, not the focus a click leaves behind
    if (e.target.matches(':focus-visible')) {
      setAnchor(e.currentTarget.firstElementChild);
    }
  };

  /* Rendering */
  // Main Component
  return (
    <>
      <span
        className="ride-tooltip-anchor"
        onPointerEnter={(e) => setAnchor(e.currentTarget.firstElementChild)}
        onPointerLeave={hide}
        onPointerDown={hide}
        onKeyDown={hide}
        onFocus={onFocus}
        onBlur={hide}>
        {children}
      </span>

      {anchor && text &&
        createPortal(
          <div ref={tipRef} className="ride-tooltip" role="tooltip">{text}</div>,
          document.body
        )
      }
    </>
  );
}
