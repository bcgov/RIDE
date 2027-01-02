// Internal imports
import RIDEDropdown from '../components/shared/dropdown';

export const ALL_AREAS = 'All service areas';
export const ALL_ROADS = 'All roads';

// Service area and road filters; each narrows the other's options.
// Props:
//   serviceAreas, routes: the ones to choose from
//   area, road: the selected service area and route, or ALL_AREAS / ALL_ROADS
//   areaCovered, roadCovered: a panel lies over the filter, so Tab passes it
//   onAreaChange, onRoadChange: called with the new selection
export default function AvalancheFilters(props) {
  /* Setup */
  // Props
  const { serviceAreas, routes, area, road, areaCovered, roadCovered, onAreaChange, onRoadChange } = props;

  /* Rendering */
  // Main Component
  return (
    <>
      <RIDEDropdown
        aria-label="Service area"
        items={[ALL_AREAS, ...serviceAreas]}
        handler={onAreaChange}
        tabIndex={areaCovered ? -1 : undefined}
        value={area} />

      <RIDEDropdown
        aria-label="Road"
        items={[ALL_ROADS, ...routes]}
        handler={onRoadChange}
        tabIndex={roadCovered ? -1 : undefined}
        value={road} />
    </>
  );
}
