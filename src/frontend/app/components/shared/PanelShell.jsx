// React
import { useId } from 'react';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faXmark } from '@fortawesome/pro-solid-svg-icons';

// Styling
import './PanelShell.scss';

// Side panel frame for event forms: edit bar, head, subhead, scrolling body and footer.
// Fills its container, such as a SlidePanel, which slides it in and out.
// Props:
//   onClose: shows the dark edit bar with a Close button that calls it
//   closeLabel: text of the Close button
//   barLabel: text at the left of the edit bar (the event's highway)
//   barStatus: beside barLabel
//   title: the panel heading (may hold controls, such as a type select)
//   tabbed: a larger title 24px in and no line under the head, for a panel with
//     cropped Tabs under it
//   subtitle: small line under the title
//   actions: controls at the right of the head
//   subhead: content under the head that doesn't scroll, such as tab handles
//   children: the body
//   bodyScrolls: false when a child (such as Tabs) does its own scrolling
//   footer: actions in the bar at the bottom
//   as: the root element, 'section' by default ('form' to wrap it all in a form)
//   className, bodyClassName; any other props go on the root
export default function PanelShell(props) {
  /* Setup */
  // Props
  const {
    onClose, closeLabel = 'Close', barLabel, barStatus,
    title, tabbed, subtitle, actions, subhead, children, bodyScrolls = true, footer,
    as: Root = 'section', className, bodyClassName, ...rest
  } = props;

  const titleId = useId();
  // A div has no role to name, so only label landmarks and forms
  const labelled = title && Root !== 'div';

  /* Rendering */
  // Main Component
  return (
    <Root
      aria-labelledby={labelled ? titleId : undefined}
      {...rest}
      className={`ride-panel-shell ${className || ''}`}>

      {onClose &&
        <div className="ride-panel-edit-bar">
          <span className="ride-panel-bar-label">{barLabel}</span>

          {barStatus &&
            <span className="ride-panel-bar-status">{barStatus}</span>
          }

          <button type="button" className="ride-panel-close" onClick={onClose}>
            <span>{closeLabel}</span>
            <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
          </button>
        </div>
      }

      {(title || subtitle || actions) &&
        <div className={`ride-panel-head ${tabbed ? 'ride-panel-head--tabbed' : ''}`}>
          {(title || subtitle) &&
            <div className="ride-panel-heading">
              {title &&
                <h2 id={titleId} className="ride-panel-title">{title}</h2>
              }

              {subtitle &&
                <div className="ride-panel-subtitle">{subtitle}</div>
              }
            </div>
          }

          {actions &&
            <div className="ride-panel-actions">{actions}</div>
          }
        </div>
      }

      {subhead &&
        <div className="ride-panel-subhead">{subhead}</div>
      }

      <div className={`ride-panel-body ${bodyScrolls ? '' : 'ride-panel-body--fixed'} ${bodyClassName || ''}`}>
        {children}
      </div>

      {footer &&
        <div className="ride-panel-foot">{footer}</div>
      }
    </Root>
  );
}
