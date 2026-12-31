// Internal imports
import Spinner from './spinner';

// Styling
import './ListPage.scss';

// Page of a list section: a white card on a grey page, with the title at the left,
// the filters at the right and the list under them.
// Props:
//   title: the page's heading
//   filters: 32px controls, 16px apart; they wrap under the title when narrow
//   children: a ListTable, and anything laid over the page
//   className
export default function ListPage(props) {
  /* Setup */
  // Props
  const { title, filters, children, className } = props;

  const classes = ['ride-list-page', className].filter(Boolean).join(' ');

  /* Rendering */
  // Main Component
  return (
    <div className={classes}>
      <div className="ride-list-page-card">
        <div className="ride-list-page-head">
          <h1 className="ride-list-page-title">{title}</h1>

          {filters &&
            <div className="ride-list-page-filters">{filters}</div>
          }
        </div>

        {children}
      </div>
    </div>
  );
}

// The width of a column that gives up room before the table scrolls: its own width while all
// of them fit, down to its minWidth where the table is as narrow as it gets
function getColumnWidth({ width, minWidth = width }, tableWidth, tableMinWidth) {
  if (!width || minWidth === width) { return width; }

  const share = (width - minWidth) / (tableWidth - tableMinWidth);
  return `clamp(${minWidth}px, ${minWidth}px + (100cqi - ${tableMinWidth}px) * ${share}, ${width}px)`;
}

// Bordered table with a pale blue header row that stays put while the rows scroll.
// Narrower than its columns, it scrolls sideways.
// Props:
//   label: accessible name of the table
//   columns: [{ key, label, width, minWidth }], widths in px; the first column without a
//     width takes the space left over. Columns with a minWidth narrow to it, all in step,
//     before the table scrolls. A label can be any content (a sort button, a checkbox);
//     a column of buttons with no visible label gives its name in `hiddenLabel`
//   bar: content above the header row (a count, bulk buttons)
//   children: the rows, plain <tr>s of <td>s. Useful classes on what is inside:
//     ride-list-name (16/24 main text) and ride-list-reference (small text under it).
//     A row that opens something has tabIndex={0}, and its own click, Enter and Space;
//     while that is open the row has aria-current, which fills it blue and turns text
//     with the class ride-list-open-bold bold
//   loading: a spinner in place of the rows
//   empty: message in place of the rows, when there are none
//   divided: lines between the rows instead of stripes
//   className
export function ListTable(props) {
  /* Setup */
  // Props
  const { label, columns, bar, children, loading, empty, divided, className } = props;

  const classes = [
    'ride-list',
    divided && 'ride-list--divided',
    className,
  ].filter(Boolean).join(' ');

  // Room for a name of about two lines in the column that takes the rest
  const tableWidth = columns.reduce((total, { width = 320 }) => total + width, 0);
  const tableMinWidth = columns.reduce((total, { width = 320, minWidth = width }) => total + minWidth, 0);

  /* Rendering */
  // Main Component
  return (
    <div className={classes}>
      {bar &&
        <div className="ride-list-bar">{bar}</div>
      }

      <div className="ride-list-scroll">
        <table className="ride-list-table" aria-label={label} aria-busy={loading || undefined} style={{ minWidth: tableMinWidth }}>
          <colgroup>
            {columns.map((column) => (
              <col key={column.key} style={{ width: getColumnWidth(column, tableWidth, tableMinWidth) }} />
            ))}
          </colgroup>

          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.key} scope="col">
                  {column.label ?? <span className="ride-list-hidden">{column.hiddenLabel}</span>}
                </th>
              ))}
            </tr>
          </thead>

          {!loading && !empty &&
            <tbody>{children}</tbody>
          }
        </table>

        {loading &&
          <div className="ride-list-loading"><Spinner /></div>
        }

        {!loading && empty &&
          <output className="ride-list-empty">{empty}</output>
        }
      </div>
    </div>
  );
}
