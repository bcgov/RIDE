// Internal imports
import RIDEDropdown from '../components/shared/dropdown';
import { rowRoute, rowServiceArea } from './helpers';

export const ALL_AREAS = 'All service areas';
export const ALL_ROADS = 'All roads';

// Service area and road filters; each narrows the other's options.
// Props:
//   serviceAreas: the user's service areas
//   routes: every route, in road order
//   areas: avalanche areas in the user's service areas
//   events: the listed events
//   area, road: the selected service area and route, or ALL_AREAS / ALL_ROADS
//   onAreaChange, onRoadChange: called with the new selection
export default function AvalancheFilters(props) {
  /* Setup */
  // Props
  const { serviceAreas, routes, areas, events, area, road, onAreaChange, onRoadChange } = props;

  // Which roads each service area has areas or events on
  const links = [
    ...areas.map((avalancheArea) => ({ serviceArea: avalancheArea.area, route: avalancheArea.route })),
    ...events.map((event) => ({ serviceArea: rowServiceArea(event), route: rowRoute(event, routes) })),
  ];

  const areaItems = road === ALL_ROADS ? serviceAreas : serviceAreas.filter((serviceArea) => (
    links.some((link) => link.serviceArea === serviceArea.id && link.route === road.id)
  ));

  const roadItems = routes.filter((route) => (
    links.some((link) => link.route === route.id && (area === ALL_AREAS || link.serviceArea === area.id))
  ));

  /* Rendering */
  // Main Component
  return (
    <div className="avalanche-filters">
      <RIDEDropdown
        label=""
        extraClasses="avalanche-filter"
        items={[ALL_AREAS, ...areaItems]}
        handler={onAreaChange}
        value={area} />

      <RIDEDropdown
        label=""
        extraClasses="avalanche-filter"
        items={[ALL_ROADS, ...roadItems]}
        handler={onRoadChange}
        value={road} />
    </div>
  );
}
