// React
import { useId } from 'react';

// Internal imports
import Dialog from './Dialog';

// Styling
import './ConfirmDialog.scss';

// Asks before an action, opened and closed through `open`.
// Takes the props of Dialog; the confirm icon is also the heading's
export default function ConfirmDialog(props) {
  /* Setup */
  // Props
  const { children, confirmIcon, ...rest } = props;

  const textId = useId();

  /* Rendering */
  // Main Component
  return (
    <Dialog {...rest} narrow icon={confirmIcon} confirmIcon={confirmIcon} aria-describedby={textId}>
      <p className="confirm-dialog-text" id={textId}>{children}</p>
    </Dialog>
  );
}
