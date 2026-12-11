// Styling
import './FormCard.scss';

// Group of form cards under a small grey heading ("Basic information").
// Props:
//   title: the heading
//   children: the cards
//   id, className
export function FormGroup(props) {
  /* Setup */
  // Props
  const { title, children, id, className } = props;

  /* Rendering */
  // Main Component
  return (
    <section id={id} className={`ride-form-group ${className || ''}`}>
      <h3 className="ride-form-group-title">{title}</h3>
      {children}
    </section>
  );
}

// White card in a side panel form, with a head row and a body.
// Props:
//   title: the card heading (may hold an icon or a <label>)
//   actions: optional controls at the right of the head (chips, a count, a link)
//   children: the card body
//   id, className: on the <section>
//   bodyClassName: extra class on the body, for its gap and padding
export default function FormCard(props) {
  /* Setup */
  // Props
  const { title, actions, children, id, className, bodyClassName } = props;

  /* Rendering */
  // Main Component
  return (
    <section id={id} className={`ride-form-card ${className || ''}`}>
      <div className="ride-form-card-head">
        <h4 className="ride-form-card-title">{title}</h4>

        {actions &&
          <div className="ride-form-card-actions">{actions}</div>
        }
      </div>

      <div className={`ride-form-card-body ${bodyClassName || ''}`}>
        {children}
      </div>
    </section>
  );
}
