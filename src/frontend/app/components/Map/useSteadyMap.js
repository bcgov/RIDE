// React
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

// Internal imports
import { getMotion } from './helpers';

// Room kept around a point, in pixels
const MARGIN = 64;

// The middle of the map on the screen, by the size it is drawn at
const getMiddle = (map) => map.getTargetElement().getBoundingClientRect().left + map.getSize()[0] / 2;

// Where a point is on the map, in pixels from its top left corner. The map's own function
// for this goes by the last frame drawn
function getPixel(map, point) {
  const [width, height] = map.getSize();
  const center = map.getView().getCenter();
  const resolution = map.getView().getResolution();
  return [
    width / 2 + (point[0] - center[0]) / resolution,
    height / 2 - (point[1] - center[1]) / resolution,
  ];
}

function isInView(map, point) {
  const [x, y] = getPixel(map, point);
  const [width, height] = map.getSize();
  return x >= 0 && x <= width && y >= 0 && y <= height;
}

// The width of the map at the left of the options panel
function getFreeWidth(map) {
  const options = map.getTargetElement().querySelector('.layers-control');
  return map.getSize()[0] - (options?.offsetWidth || 0);
}

// Moves the map as little as needed to show the point, clear of the options panel
function keepInView(map, point) {
  const view = map.getView();
  const [x, y] = getPixel(map, point);
  const fit = (value, size) => (
    size < 2 * MARGIN ? size / 2 : Math.min(Math.max(value, MARGIN), size - MARGIN)
  );
  const dx = x - fit(x, getFreeWidth(map));
  const dy = y - fit(y, map.getSize()[1]);
  if (!dx && !dy) { return; }

  const center = view.getCenter();
  const resolution = view.getResolution();
  view.animate({ center: [center[0] + dx * resolution, center[1] - dy * resolution], duration: getMotion(300) });
}

// A panel that slides open or closed beside the map resizes it with each frame. This keeps the
// roads where they are on the screen, and moves them along with the panel only once it reaches
// the point. The map and its panels are children of one element.
//   panels: changes with the panels beside the map; falsy when there are none
//   getPoint: called for the map coordinate to keep in view, if any
//   crowdedWidth: a map narrower than this is crowded
// Returns:
//   isCrowded
//   onOpened: for the panels to call once they are open; the map then has its new size
export default function useSteadyMap(map, panels, getPoint, crowdedWidth = 0) {
  /* Hooks */
  // While a panel moves, the point to keep in view, with its distance from the edges where that
  // is under the margin; or that the map was on its way to a point, which stays in the middle
  const keptRef = useRef(null);
  const followRef = useRef(null);
  const [isCrowded, setIsCrowded] = useState(false);

  useEffect(() => {
    if (!map) { return; }

    const target = map.getTargetElement();
    const page = target.parentElement;
    let last = null;

    const follow = () => {
      map.updateSize();
      if (!map.getSize()) { return; }

      setIsCrowded(map.getSize()[0] < crowdedWidth);

      // A window that is resized keeps the middle of the map in the middle
      const place = { middle: getMiddle(map), pageWidth: page.clientWidth };
      const shift = last?.pageWidth === place.pageWidth ? place.middle - last.middle : 0;
      last = place;
      if (!shift) { return; }

      const view = map.getView();
      if (!keptRef.current?.isCentred && !view.getAnimating()) {
        const resolution = view.getResolution();
        const pan = (pixels) => {
          const [x, y] = view.getCenter();
          view.setCenter([x + pixels * resolution, y]);
        };

        pan(shift);
        if (keptRef.current) {
          const { point, left, right } = keptRef.current;
          const [x] = getPixel(map, point);
          pan(x - Math.max(left, Math.min(x, getFreeWidth(map) - right)));
        }
      }
      map.renderSync(); // in the frame that has the new size
    };

    followRef.current = follow;
    const observer = new ResizeObserver(follow);
    observer.observe(target);
    return () => observer.disconnect();
  }, [map, crowdedWidth]);

  useLayoutEffect(() => {
    keptRef.current = map?.getView().getAnimating() ? { isCentred: true } : null;
    if (!map || !panels || keptRef.current) { return; }

    const point = getPoint?.();
    if (!point || !isInView(map, point)) { return; }

    const [x] = getPixel(map, point);
    keptRef.current = { point, left: Math.min(x, MARGIN), right: Math.min(getFreeWidth(map) - x, MARGIN) };
  }, [map, panels]);

  const onOpened = useCallback(() => {
    followRef.current?.(); // the last step, which the observer sees after this
    const point = keptRef.current?.point;
    if (point && !map.getView().getAnimating()) { keepInView(map, point); }
    keptRef.current = null;
  }, [map]);

  return { isCrowded, onOpened };
}
