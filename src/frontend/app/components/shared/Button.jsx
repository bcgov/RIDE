// Navigation
import { Link } from 'react-router';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';

// Styling
import './Button.scss';

// Text button with an optional icon on either side.
// Props:
//   variant: 'primary' (default), 'secondary', 'tertiary', 'danger' or 'link'
//   size: 'xsmall' (24px high, 28px with an icon), 'small' (32px, 33px with an icon; default),
//         'action' (33px, larger icon: the main actions of a dialog or page; a side panel's
//         footer gives its buttons this size by itself), 'medium' (36px, with wide sides)
//         or 'large' (40px). A link has no box, so its size is that of its text
//   wide: 12px of space at the sides, not 8px
//   icon, iconAfter: Font Awesome icon definitions, before and after the label
//   bold: bold label, for side panel footers (links are always bold)
//   type: 'button' (default) or 'submit'
//   to: renders a router link; href: renders a plain link
//   disabled: for buttons only. Use aria-disabled instead to keep it focusable
//   children: the label
//   className, buttonRef; any other props go on the element
export default function Button(props) {
  /* Setup */
  // Props
  const {
    variant = 'primary', size = 'small', wide, icon, iconAfter, bold, type = 'button',
    children, className, buttonRef, ...rest
  } = props;

  const shared = {
    ...rest,
    ref: buttonRef,
    className: [
      'ride-btn',
      `ride-btn--${variant}`,
      `ride-btn--${size}`,
      wide && 'ride-btn--wide',
      bold && 'ride-btn--bold',
      className,
    ].filter(Boolean).join(' '),
  };

  /* Rendering */
  // Sub Components
  const content = (
    <>
      {icon && <FontAwesomeIcon icon={icon} aria-hidden="true" />}
      <span className="ride-btn-label">{children}</span>
      {iconAfter && <FontAwesomeIcon icon={iconAfter} aria-hidden="true" />}
    </>
  );

  // Main Component
  if (rest.to) { return <Link {...shared}>{content}</Link>; }
  if (rest.href) { return <a {...shared}>{content}</a>; }
  return <button {...shared} type={type}>{content}</button>;
}
