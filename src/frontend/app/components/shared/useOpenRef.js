import { useEffect, useRef } from 'react';

// Whether a dialog is still open, for a form whose save can be answered after it was closed.
// An error inside the dialog would then go unseen, so it belongs in a page alert.
export default function useOpenRef(open) {
  const openRef = useRef(open);

  useEffect(() => {
    openRef.current = open;
    return () => { openRef.current = false; };
  }, [open]);

  return openRef;
}
