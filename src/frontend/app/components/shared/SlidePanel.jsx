// React
import { Fragment, useState } from 'react';

// External imports
import { Transition } from '@headlessui/react';

// Styling
import './SlidePanel.scss';

// Slides a side panel in and out. Keep it on the page and change `open`; what is in it is only
// on the page while it is open or closing.
// Props:
//   open: slides it in, or out. While it closes it shows its last children, out of reach of the
//     pointer and the keyboard, so callers can drop their own state at once. Each opening
//     starts with new children; changing them while it is open slides nothing
//   side: the edge it comes from, 'left' or 'right' (the default)
//   beside: it takes room beside what is next to it in a flex row, such as a map, which gets
//     narrower as it opens. Its width is --ride-slide-width, 392px by default. Otherwise it
//     goes over the page, where className puts it
//   onOpened, onClosed: called once it is in place, and once it is gone
//   children: the panel, such as a PanelShell
//   ref, className; any other props go on the root
// For the styles around it the root has:
//   data-slide: 'open' from the moment it starts to open, 'closing' until it is gone
//   data-transition: while it moves, either way
//   data-closed: while it is, or is going, out of sight
export default function SlidePanel(props) {
  /* Setup */
  // Props
  const { open: isOpen, side = 'right', beside, onOpened, onClosed, children, className, ref, ...rest } = props;
  const open = !!isOpen;

  // States
  const [last, setLast] = useState({ open, children, opening: 0 });
  if (last.open !== open || (open && last.children !== children)) {
    setLast({
      open,
      children: open ? children : last.children,
      opening: last.opening + (open && !last.open ? 1 : 0),
    });
  }

  /* Rendering */
  // Main Component
  return (
    <Transition show={open} afterEnter={onOpened} afterLeave={onClosed}>
      <div
        {...rest}
        ref={ref}
        data-slide={open ? 'open' : 'closing'}
        inert={!open}
        // A field saves what is typed on blur, which `inert` brings about too late to count
        onBlurCapture={open ? undefined : (e) => e.stopPropagation()}
        className={`ride-slide ride-slide--${side} ${beside ? 'ride-slide--beside' : ''} ${className || ''}`}>
        <Fragment key={last.opening}>{last.children}</Fragment>
      </div>
    </Transition>
  );
}
