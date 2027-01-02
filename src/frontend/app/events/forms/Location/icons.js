import {
  faArchway, faBuilding, faCity, faInputText, faMapLocation, faRoad, faSignHanging, faTree,
} from '@fortawesome/pro-regular-svg-icons';
import { faCircleDot, faLocationDot } from '@fortawesome/pro-solid-svg-icons';

// Same shapes and colours as the pins on the map
export const PIN_ICONS = { start: faCircleDot, end: faLocationDot };

// By landmark type; the other types are roads
const LANDMARK_ICONS = {
  D1: faArchway,
  R1: faTree,
  R2: faTree,
  S4: faSignHanging,
  Y1: faMapLocation,
  Y3: faMapLocation,
  Y4: faMapLocation,
};

export function getLandmarkIcon(landmark) {
  if (['intersections', 'landmarks', 'crossroads'].includes(landmark.source)) {
    return LANDMARK_ICONS[landmark.class] || faRoad;
  }
  if (landmark.type === 'other') { return faInputText; }
  return landmark.size === 'minor' ? faBuilding : faCity;
}
