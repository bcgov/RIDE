// React
import { useId } from 'react';

// External imports
import { Transition } from '@headlessui/react';

// Styling
import './SidePanel.scss';

// Grows open beside the map, which follows its edge. Callers keep rendering
// their last content after setting open false, until onClosed
export default function SidePanel({ title, footer, children, open = true, onOpened, onClosed }) {
  const titleId = useId();

  return (
    <Transition show={open} appear afterEnter={onOpened} afterLeave={onClosed}>
      <aside className='mapsetup-panel' aria-labelledby={titleId}>
        <div className='mapsetup-panel-head'>
          <h2 id={titleId}>{title}</h2>
        </div>

        <div className='mapsetup-panel-scroll'>
          {children}
        </div>

        <div className='mapsetup-panel-foot'>
          {footer}
        </div>
      </aside>
    </Transition>
  );
}
