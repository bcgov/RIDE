// How many landmarks to offer at a time
export const MAX_LANDMARKS = 6;

const INTERSECTION_LETTERS = ['A', 'B', 'G'];

function isIntersection(landmark) {
  return landmark.source === 'intersections' || landmark.source === 'crossroads' ||
    INTERSECTION_LETTERS.includes(landmark.class?.charAt(0));
}

const FILTERS = {
  places: (landmark) => landmark.source === 'municipalities' || landmark.source === 'bcgnws',
  intersections: isIntersection,
  lki: (landmark) => landmark.source === 'landmarks' && !isIntersection(landmark),
};

// The landmarks in list that can still be added to the point, nearest first.
// filter: 'places', 'intersections' or 'lki'; all of them without one
export function addableLandmarks(point, list, filter) {
  const nearby = point.nearby || [];
  const chosen = nearby.map((landmark) => landmark.id);
  const municipality = nearby.find((landmark) => landmark.source === 'municipalities');

  return (list || []).filter((landmark) => {
    if (landmark.isError || chosen.includes(landmark.id)) { return false; }
    // "In Merritt" is already chosen, so "2km North of Merritt" adds nothing
    if (landmark.source === 'bcgnws' && landmark.name === municipality?.name) { return false; }
    return !FILTERS[filter] || FILTERS[filter](landmark);
  });
}

// Whether the road or its landmarks are still being looked up: pending is true for the
// road, then the set of sources still to answer
export function isLoadingLandmarks(point) {
  return point.pending === true || point.pending?.size > 0;
}
