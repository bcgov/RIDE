import { createContext } from 'react';

import { applyStyle } from 'ol-mapbox-style';
import Map from 'ol/Map';
import MVT from 'ol/format/MVT.js';
import { ScaleLine, Zoom } from 'ol/control.js';
import { circular } from 'ol/geom/Polygon';
import VectorTileLayer from 'ol/layer/VectorTile.js';
import GeoJSON from 'ol/format/GeoJSON.js';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';
import TileLayer from 'ol/layer/Tile.js';
import PointerInteraction from 'ol/interaction/Pointer.js';
import { getTransform, transform, transformExtent } from 'ol/proj';
import VectorTileSource from 'ol/source/VectorTile.js';
import XYZ from 'ol/source/XYZ.js';
import View from 'ol/View';
import proj4 from 'proj4';
import * as turf from '@turf/turf';
import { MultiLineString } from 'ol/geom';
import { Feature } from 'ol';
import { icon } from '@fortawesome/fontawesome-svg-core';
import { faMinus, faPlus } from '@fortawesome/pro-solid-svg-icons';

import overrides from './overrides.js';
import { BASE_MAP_URL, MAP_STYLE_URL } from '../../env.js';
import { post } from '../../shared/helpers'

import { lineStyle, lineStyle2 } from './styles.js';

proj4.defs([
  ["EPSG:3005", "+proj=aea +lat_1=50 +lat_2=58.5 +lat_0=45 +lon_0=-126 +x_0=1000000 +y_0=0 +ellps=GRS80 +datum=NAD83 +units=m +no_defs"],
  ["EPSG:26907", "+proj=utm +zone=7 +ellps=GRS80 +datum=NAD83 +units=m +no_defs"],
  ["EPSG:26908", "+proj=utm +zone=8 +ellps=GRS80 +datum=NAD83 +units=m +no_defs"],
  ["EPSG:26909", "+proj=utm +zone=9 +ellps=GRS80 +datum=NAD83 +units=m +no_defs"],
  ["EPSG:26910", "+proj=utm +zone=10 +ellps=GRS80 +datum=NAD83 +units=m +no_defs"],
  ["EPSG:26911", "+proj=utm +zone=11 +ellps=GRS80 +datum=NAD83 +units=m +no_defs"]
]);

export const MapContext = createContext();

/* Features at a pixel in the layers that pass `layerFilter`, topmost first.
 * A layer can set `hitTolerance` to be found that many pixels away; its
 * features come before those of layers without one.
 */
export function featuresAtPixel(map, pixel, layerFilter) {
  const tolerances = new Set(map.getAllLayers()
    .filter((layer) => layer.hitTolerance && layerFilter(layer))
    .map((layer) => layer.hitTolerance));

  const found = [...tolerances].sort((a, b) => b - a).flatMap((hitTolerance) => (
    map.getFeaturesAtPixel(pixel, {
      hitTolerance,
      layerFilter: (layer) => layer.hitTolerance === hitTolerance && layerFilter(layer),
    })
  ));

  return found.concat(map.getFeaturesAtPixel(pixel, {
    layerFilter: (layer) => !layer.hitTolerance && layerFilter(layer),
  }));
}

// handles toggling the hover state over OpenLayers features and displaying
// their preferred cursor
export function pointerMove(e) {
  // a dragged pin may be snapped away from the pointer
  if (e.dragging) { return; }

  const mapEl = e.map.getTargetElement();
  const currentCursor = mapEl.style.cursor;

  const feature = featuresAtPixel(e.map, e.pixel, (layer) => layer.listenForHover)[0];
  if (feature?.noHover || feature?.get('isPreview')) {
    return;
  }
  if (!feature?.styleState) {
    if (e.map.hoveredFeature) {
      e.map.hoveredFeature.set('hovered', false);
      e.map.hoveredFeature = null;
    }
    if (currentCursor !== 'default') {
      mapEl.style.cursor = 'default';
    }
    return;
  }

  const changed = e.map.hoveredFeature !== feature;
  if (e.map.hoveredFeature && changed) {
    e.map.hoveredFeature.set('hovered', false);
  }

  if (currentCursor === 'default' || changed) {
    mapEl.style.cursor = feature.get('cursor');
  }

  e.map.hoveredFeature = feature;
  if (!feature.get('hovered')) {
    feature.set('hovered', true);
  }
}


/* This clickhandler is solely for toggling selection state on existing map
 * elements.  Hover is handled in the pointerMove handler.
 */
export function click(evt, dispatch) {
  const feature = evt.map.getFeaturesAtPixel(evt.pixel,{
    layerFilter: (layer) => layer.listenForClicks,
  })[0];
  if (feature?.noSelect || feature?.get('noSelect')) { return; }

  else if (feature?.styleState) { // new selection
    selectFeature(evt.map, feature);
    const raw = feature.pointFeature.get('raw');
    dispatch({ type: 'reset form', value: raw, showPreview: true, showForm: false });
  } else if (evt.map.selectedFeature) {  // deselect existing selection
    selectFeature(evt.map, null);
    dispatch({ type: 'reset form' });
    evt.stopPropagation();  // prevent placing a start pin
    evt.map.route.getGeometry().setCoordinates([]);
  }
}

export function selectFeature(map, feature) {
  if (map.selectedFeature && map.selectedFeature !== feature) {
    map.selectedFeature.set('selected', false);
  }

  map.selectedFeature = feature;

  if (feature) {
    feature.set('selected', true);
  }
}

function layerStyle(feature) {
  if (!feature.get('visible')) { return null; }
  if (feature.get('selected')) { return feature.active; }
  return feature.get('hovered') ? feature.hover : feature.normal;
}

/* Creates and returns the base OpenLayers map with layers for the vector tiles
 * and a duplicate layer containing only the highway symbols and road names.
 */
export function createMap() {
  const tileSource = new VectorTileSource({
    format: new MVT({layerName: 'mvt:layer'}), // layername required for ol-mapbox-style 13+
    url: BASE_MAP_URL,
  });

  // base tile map layer
  const vectorLayer = new VectorTileLayer({
    declutter: true,
    source: tileSource,
    style: function() { return null; }, // avoids displaying blueline default style before style loads
    displayCategory: 'basemap',
  });

  // road layer
  const roadLayer = new VectorTileLayer({
    declutter: true,
    source: tileSource,
    style: function() { return null; }, // avoids displaying blueline default style before style loads
    displayCategory: 'roadmap',
  });

  // highway symbol layer
  const symbolLayer = new VectorTileLayer({
    declutter: true,
    source: tileSource,
    style: function() { return null; }, // avoids displaying blueline default style before style loads
    displayCategory: 'symbols',
  });
  // should be highest z-index so that highway symbols are always visible
  symbolLayer.setZIndex(200);

  // Set map extent (W, S, E, N)
  const extent = [-155.230138, 36.180153, -102.977437, 66.591323];
  const transformedExtent = transformExtent(extent, 'EPSG:4326', 'EPSG:3857');

  let center = localStorage.getItem('center') ? localStorage.getItem('center').split(',') : [-120.789719, 50.112778];
  let resolution = localStorage.getItem('resolution') || 40;

  const view = new View({
    projection: 'EPSG:3857',
    center: ll2g(center),
    resolution,
    maxZoom: 22,
    minZoom: 5,
    extent: transformedExtent,
    enableRotation: false,
    zoomFactor: 2.2, // https://stackoverflow.com/questions/47631644/why-is-zoom-level-interpreted-different-in-mapbox-gl-js
  });
  globalThis.view = view;

  // keep user changes
  view.on('propertychange', (e) => {
    if (e.key === 'center') {
      localStorage.setItem('center', g2ll(e.target.getCenter()));
    } else if (e.key === 'resolution') {
      localStorage.setItem('resolution', e.target.getResolution());
    }
  })

  // Apply the basemap style from the arcgis resource
  post(MAP_STYLE_URL).then(function (glStyle) {
    // DBC22-2153
    glStyle.metadata['ol:webfonts'] = '/fonts/{font-family}/{fontweight}{-fontstyle}.css';
    globalThis.glstyle = glStyle;

    // Overrides
    for (const layer of glStyle.layers) {
      overrides.merge(layer, overrides[layer.id] || {});
    }

    // clone the basemap style so we can override the style layers,
    // filtering out everything that isn't a highway symbol
    // (or population placename, see DBC22-5551).
    const symbolsStyle = {
      ...glStyle,
      layers: glStyle.layers.filter((layer) => (
        layer.id.startsWith('TRANSPORTATION/DRA/Hwy Symbols') ||
        layer.id.startsWith('POLITICAL/Populated Places') ||
        layer.id.startsWith('TRANSPORTATION/DRA/Road Names')
      )),
    };

    // for displaying roads when the aerial imagery is used instead of basemap
    const roadsStyle = {
      ...glStyle,
      layers: glStyle.layers.filter((layer) => (
        layer.id.startsWith('TRANSPORTATION') ||
        (layer.id.startsWith('POLITICAL') && !layer.id.includes('/Fill')) ||
        (layer.id.startsWith('TOPOGRAPHIC') && !layer.id.includes('/Overlay') < 0) ||
        (layer.id.startsWith('PARKS') && !layer.id.includes('/Fill'))
      )),
    };

    applyStyle(vectorLayer, glStyle, 'esri');
    applyStyle(roadLayer, roadsStyle, 'esri');
    applyStyle(symbolLayer, symbolsStyle, 'esri');
  });

  const aerialLayer = new TileLayer({
    title: "ESRI World Imagery",
    visible: false,
    source: new XYZ({
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      attributions: "Tiles © <a target='_blank' href='https://services.arcgisonline.com/ArcGIS/rest/services/'>ESRI</a>"
    })
  });

  // layer for debug elements on map
  const debugLayer = new VectorLayer({
    classname: 'debug',
    visible: true,
    source: new VectorSource({ format: new GeoJSON() }),
    style: layerStyle,
    renderBuffer: 30,
    zIndex: 300,
  });
  debugLayer.listenForHover = true;
  debugLayer.listenForClicks = false;
  debugLayer.getSource().remove = (name) => {
    debugLayer.getSource().forEachFeature((feature) => {
      if (feature.get('name') === name) {
        debugLayer.getSource().removeFeature(feature);
      }
    });
  }

  // the control is not React, so the labels are plain SVG elements
  const zoom = new Zoom({
    zoomInLabel: icon(faPlus).node[0],
    zoomOutLabel: icon(faMinus).node[0],
    duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 250,
  });
  // OpenLayers passes right-clicks on controls to the map's contextmenu handlers
  zoom.element.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  // create map
  const map = new Map({
    layers: [vectorLayer, aerialLayer, roadLayer, symbolLayer, debugLayer],
    view: view,
    moveTolerance: 7,
    controls: [zoom, new ScaleLine({ units: 'metric' })],
  });

  map.set('base', 'vector')
  map.set('vector', vectorLayer);
  map.set('roads', roadLayer);
  map.set('aerial', aerialLayer);
  map.set('symbols', symbolLayer);
  map.set('debug', debugLayer);
  return map;
}

export class Drag extends PointerInteraction {
  constructor(options) {
    super({
      handleDownEvent: handleDownEvent,
      handleDragEvent: handleDragEvent,
      handleUpEvent: handleUpEvent,
    });
    options = options || {};
    this.endHandler = options.endHandler || (() => {});
    this.menuRef = options.menuRef;
    this.dispatch = options.dispatch;
    this.resetContextMenu = options.resetContextMenu

    // the latest drag event for a feature with dragMove, and its pending frame
    this.moveEvent_ = null;
    this.frame_ = null;

    /**
     * @type {import('ol/coordinate.js').Coordinate}
     * @private
     */
    this.coordinate_ = null;

    /**
     * @type {Feature}
     * @private
     */
    this.feature_ = null;

    /**
     * @type {string|undefined}
     * @private
     */
    this.previousCursor_ = undefined;
  }
}

/**
 * @param {import('ol/MapBrowserEvent.js').default} evt Map browser event.
 * @return {boolean} `true` to start the drag sequence.
 */
function handleDownEvent(evt) {
  // only drag for left mouse
  if (evt.originalEvent.button > 0) {
    return false;
  }

  const map = evt.map;
  if (this.menuRef.current) {
    this.resetContextMenu();
  }

  const feature = featuresAtPixel(map, evt.pixel, (layer) => layer.canDragFeatures)[0];

  const canDrag = feature?.get('canDrag');
  if (canDrag) {
    this.coordinate_ = evt.coordinate;
    feature.set('dragStartCoordinate', [...feature.getGeometry().getCoordinates()]);
    this.feature_ = feature;

    // a feature with dragMove places itself, and stays put until dragged
    if (!feature.dragMove) {
      map.route?.clear();
      feature.getGeometry().setCoordinates(evt.coordinate);
    }
  }

  return canDrag;
}

/* Moves the feature to where its dragMove puts the latest drag event; it
 * stays put when dragMove returns nothing
 */
function moveFeature(drag) {
  const evt = drag.moveEvent_;
  drag.frame_ = null;
  drag.moveEvent_ = null;
  if (!evt || !drag.feature_) { return; }

  const coordinate = drag.feature_.dragMove(evt.coordinate, evt);
  if (coordinate) {
    drag.feature_.getGeometry().setCoordinates(coordinate);
  }
}

/**
 * @param {import('ol/MapBrowserEvent.js').default} evt Map browser event.
 */
function handleDragEvent(evt) {
  const mapEl = evt.map.getTargetElement();
  if (mapEl.style.cursor !== 'grabbing') {
    this.previousCursor_ = mapEl.style.cursor;
    mapEl.style.cursor = 'grabbing';
  }
  this.coordinate_ = evt.coordinate;

  // at most one dragMove per animation frame
  if (this.feature_.dragMove) {
    this.moveEvent_ = evt;
    if (!this.frame_) {
      this.frame_ = requestAnimationFrame(() => moveFeature(this));
    }
    return;
  }

  this.feature_.getGeometry().setCoordinates(evt.coordinate);
}

/**
 * @return {boolean} `false` to stop the drag sequence.
 */
function handleUpEvent(e) {
  // the last move lands before the drop
  if (this.frame_) {
    cancelAnimationFrame(this.frame_);
    moveFeature(this);
  }

  e.map.getTargetElement().style.cursor = this.previousCursor_;
  this.previousCursor_ = undefined;
  if (e.originalEvent?.button === 0) { // ignore right or middle click
    this.endHandler(e, this.feature_, this.dispatch);
    this.coordinate_ = null;
    if (this.feature_.upHandler) { this.feature_.upHandler(e) }
    this.feature_ = null;
  }

  return false;
}

export function getCoords(map, feature) {
  return transform(
    feature.getGeometry().flatCoordinates,
    map.getView().getProjection().getCode(),
    'EPSG:4326'
  );
}

export const g2ll = getTransform('EPSG:3857', 'EPSG:4326'); globalThis.g2ll = g2ll;
export const ll2g = getTransform('EPSG:4326', 'EPSG:3857'); globalThis.ll2g = ll2g;
export const bc2ll = (coords) => proj4('EPSG:3005', 'EPSG:4326', coords);
export const ll2bc = (coords) => proj4('EPSG:4326', 'EPSG:3005', coords);
export const bc2g = (coords) => proj4('EPSG:3005', 'EPSG:3857', coords);
export const g2bc = (coords) => proj4('EPSG:3857', 'EPSG:3005', coords);

// roads not considered for snapping
const EXCLUDED_CLASSES = [
  'alleyway',
  'driveway',
  'resource',
  'restricted', // e.g., access roads on school properties
  'skid',
  'strata',
  'service', // e.g., access roads on school properties
  'trail',
  'unclassified',
];

/* The name RIDE gives a DRA road segment: highways by route number (the first
 * one, if the segment carries several), except ramps; other roads by full name.
 */
export function getRoadName(properties) {
  const routeNumber = properties?.HIGHWAY_ROUTE_NUMBER?.split('+')[0];
  return (routeNumber && properties?.ROAD_CLASS !== 'ramp')
    ? `Highway ${routeNumber}`
    : properties?.ROAD_NAME_FULL;
}

// current zoom level required for features with this road class to be used
// for snapping
const MIN_ZOOM = {
  'highway': 0,
  'arterial': 0,
  'freeway': 0,
  'collector': 10,
  'ramp': 13,
  'local': 14,
  'lane': 15,
  'yield': 15,
};

/* Finds the DRA road segment nearest to coords.  Resolves to { properties,
 * closest, candidates, skipped }: the chosen segment's properties, the nearest
 * point on it, every segment considered (nearest first, with distance in
 * metres), and the segments ignored for their road class or the zoom level.
 *
 * `prefer`, if given, is a test of a segment's properties: where roads meet,
 * a segment that passes it wins over one within a metre that doesn't.
 */
export function getDRA(coords, point, map, prefer) {
  /* Resolution is projection unit per pixel.  For EPSG:3857, the unit is
   * meter; if the resolution is 30, then one pixel represents 30m.
   */
  const polygon = circular(g2ll(coords), map.getView().getResolution() * 20, 8); // 50 pixel circle
  const actual = [];
  for (let ii = 0; ii < polygon.flatCoordinates.length; ii += 2) {
    const coords = [polygon.flatCoordinates[ii], polygon.flatCoordinates[ii + 1]];
    actual.push(proj4('EPSG:3005', coords).join(' '));
  }
  const params = new URLSearchParams({
    service: 'WFS',
    version: '2.0.0',
    request: 'GetFeature',
    typeNames: 'pub:WHSE_BASEMAPPING.DRA_DGTL_ROAD_ATLAS_MPAR_SP',
    outputFormat: 'application/json',
    count: 200,
    srsName: 'EPSG:4326',
    cql_filter: `INTERSECTS(GEOMETRY, POLYGON((${actual.join(', ')})))`,
  });
  const point2 = turf.point(g2ll(coords));

  const zoom = map.getView().getZoom();

  const name = 'dra lines';
  map.get('debug').getSource().remove(name);

  return fetch('https://openmaps.gov.bc.ca/geo/wfs?' + params, {'mode': 'cors'})
    .then((body) => body.json())
    .then((data) => {
      let closest, feature, line;
      const candidates = [];
      const skipped = [];
      (data.features || []).forEach((feat) => {
        const roadClass = feat?.properties?.ROAD_CLASS;
        if (EXCLUDED_CLASSES.includes(roadClass)) {
          skipped.push({ properties: feat.properties, reason: `${roadClass} roads are never used` });
          return;
        }
        if (zoom < (MIN_ZOOM[roadClass] || 0)) {
          skipped.push({ properties: feat.properties, reason: `${roadClass} roads need zoom ${MIN_ZOOM[roadClass]}` });
          return;
        }

        feat.debugLine = getLine([feat.geometry.coordinates], name);
        // map.get('debug').getSource().addFeature(feat.debugLine);

        try {
          line = turf.lineString(feat.geometry.coordinates);
          let snapped;
          try {
            snapped = turf.nearestPointOnLine(line, point2, { units: "meters" });
          } catch (ex) {
            /* ITN linestrings sometimes contain duplicate coordinates in
             * sequence; this causes turf's function to throw the error below.
             * Retry the segment after filtering out sequential duplicates
             */
            if (ex.message === 'coordinates must contain numbers') {
              line = turf.lineString(
                feat.geometry.coordinates.filter(
                  (cc, i, list) => i < 1 || !coordsMatch(cc, list[i - 1])
                )
              );
              snapped = turf.nearestPointOnLine(line, point2, { units: "meters" });
            }
          }
          candidates.push({ properties: feat.properties, dist: snapped.properties.dist, debugLine: feat.debugLine });
          if (!closest || isNearer(snapped, feat, closest, feature, prefer)) {
            closest = snapped;
            feature = feat;
          }

        } catch (ex) {
          console.error(ex);
          console.log(closest, feature, line, point2);
        }
      });
      candidates.sort((a, b) => a.dist - b.dist);
      if (closest) {
        return { properties: feature.properties, closest, candidates, skipped };
      }
      return { candidates, skipped }; // no acceptable road found
    });
}

const DRA_SEGMENT_LIMIT = 1000;

/* DRA road segments inside the extent (in map coordinates) that also match
 * the CQL filter, as GeoJSON features in lng/lat, or null when there are too
 * many to fetch them all.  The vector tile roads carry no names, so a road is
 * found by name here.
 */
export function getDRASegments(extent, filter) {
  const [ minX, minY, maxX, maxY ] = extent;
  const corners = [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY], [minX, minY]]
    .map((corner) => g2bc(corner).join(' '));
  const params = new URLSearchParams({
    service: 'WFS',
    version: '2.0.0',
    request: 'GetFeature',
    typeNames: 'pub:WHSE_BASEMAPPING.DRA_DGTL_ROAD_ATLAS_MPAR_SP',
    outputFormat: 'application/json',
    count: DRA_SEGMENT_LIMIT,
    srsName: 'EPSG:4326',
    cql_filter: `INTERSECTS(GEOMETRY, POLYGON((${corners.join(', ')}))) AND ${filter}`,
  });

  return fetch('https://openmaps.gov.bc.ca/geo/wfs?' + params, {'mode': 'cors'})
    .then((body) => body.json())
    .then((data) => {
      const features = data.features || [];
      return features.length < DRA_SEGMENT_LIMIT ? features : null;
    });
}


export const convertToDateTimeLocalString = (date) => {
  if (!date) return '';

  const year = date.getFullYear();
  const month = (date.getMonth() + 1).toString().padStart(2, "0");
  const day = date.getDate().toString().padStart(2, "0");
  const hours = date.getHours().toString().padStart(2, "0");
  const minutes = date.getMinutes().toString().padStart(2, "0");

  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

export const selectStyle = {
  control: (css, state) => ({
    ...css,
    width: '100%',
    borderColor: state?.errors?.situation ? 'red' : 'auto',
    minHeight: 0,
  }),
  container: (css) => ({ ...css, flex: 1, }),
  input: (css) => ({ ...css, margin: 0, padding: 0 }),
  dropdownIndicator: (css) => ({ ...css, padding: 0, color: 'black' }),
  indicatorSeparator: (css) => ({ ...css, display: 'none', }),
  valueContainer: (css) => ({ ...css, padding: '0px 3px', }),
  option: (css, { data }) => {
    if (!data.closed) { return css; }
    return {
      ...css,
      ':after': {
        content: '" "',
        backgroundImage: 'url("/images/mapIcons/closure-static.png")',
        backgroundSize: '18px',
        display: 'inline-block',
        width: '16px',
        height: '16px',
      },
    }
  },
  singleValue: (css, { data }) => {
    if (!data.closed) { return css; }
    return {
      ...css,
      ':after': {
        content: '" "',
        backgroundImage: 'url("/images/mapIcons/closure-static.png")',
        backgroundSize: '18px',
        display: 'inline-block',
        width: '16px',
        height: '16px',
      },
    }
  },
};

// whether a segment's snapped point beats the closest so far, for getDRA
function isNearer(snapped, feat, closest, feature, prefer) {
  const diff = snapped.properties.dist - closest.properties.dist;
  if (prefer && Math.abs(diff) <= 1) {
    const preferred = !!prefer(feat.properties);
    if (preferred !== !!prefer(feature.properties)) { return preferred; }
  }
  return diff < 0;
}

function getLine(coords, name) {
  const f = new Feature({
    geometry: new MultiLineString(coords),
    name,
  });
  f.setStyle(lineStyle);
  f.getGeometry().transform('EPSG:4326', 'EPSG:3857');
  return f;
}


/* Finds the nearest road segment on the underlying vector tile to the
 * coordinate, then finds the nearest point on that segment and returns that
 * point, or null when no road is near.
 */
export function snapToRoad(coordinate, pixel, map) {
  const point = turf.point(g2ll(coordinate));
  let closest;
  const name = 'snapped lines';
  map.get('debug').getSource().remove(name);

  map.getFeaturesAtPixel(pixel, { hitTolerance: 50 })
    .filter((feature) => feature.get('mvt:layer')?.startsWith('DRA Roads'))
    .map((feature) => {
      const lines = multi(
        feature.getFlatCoordinates(),
        feature.getEnds().map(a => a),
        g2ll
      );
      const line = turf.multiLineString(lines);
      feature.debugLine = getLine(lines, name);
      // map.get('debug').getSource().addFeature(f.debugLine);
      feature.snapped = turf.nearestPointOnLine(line, point, { units: "meters" });
      feature.closest = !closest || feature.snapped.properties.dist < closest.dist;
      if (feature.closest) {
        if (closest) { closest.closest = false; }
        closest = feature;
      }
      feature.dist = feature.snapped.properties.dist;
      return feature;
    });

  if (!closest) { return null; }
  closest.debugLine.setStyle(lineStyle2);
  return ll2g(closest.snapped.geometry.coordinates);
}

/* As snapToRoad, falling back to the coordinate itself, and clearing other
 * features from the event pins layer once a road is found.
 */
export function getSnapped(coordinate, pixel, map) {
  const snapped = snapToRoad(coordinate, pixel, map);

  if (snapped) {
    map.pins.getSource().getFeatures().forEach((f) => {
      if (
        f.ol_uid === map.start?.ol_uid ||
        f.ol_uid === map.end?.ol_uid ||
        f.ol_uid === map.route?.ol_uid ||
        f.ol_uid === map.route2?.ol_uid ||
        f.ol_uid === map.location?.ol_uid
      ) { return; }
      map.pins.getSource().removeFeature(f);
    })
  }
  return snapped || coordinate;
}

/* Takes a renderfeatures flat coordinates and returns a nested array of
 * coordinate pairs with func applied to the pair (e.g., for transforming the
 * pair from one projection to another).
 */
function multi(l, ends, func = (a) => a) {
  let curr = [];
  let end = ends.shift();
  const all = [curr];
  for (let ii = 0; ii < l.length; ii += 2) {
    if (ii === end) {
      curr = [];
      all.push(curr);
      end = ends.shift();
    }
    curr.push(func([l[ii], l[ii + 1]]));
  }
  return all;
}

export const coordsMatch = (a, b) => (a[0] === b[0] && a[1] === b[1]);

class CustomError extends Error {
  constructor(message) {
    super(message);
    this.name = this.constructor.name; // Set the name of the error to the class name
    this.message = message; // Set the error message
    this.stack = (new Error()).stack; // Generate stack trace
  }
}

// take an object and a dotted path and return the nested value at that path
export function get(obj, path, defaultValue=undefined) {
  const travel = regexp =>
    String.prototype.split
      .call(path, regexp)
      .filter(Boolean)
      .reduce((res, key) => (res !== null && res !== undefined ? res[key] : res), obj);
  const result = travel(/[,[\]]+?/) || travel(/[,[\].]+?/);
  return result === undefined || result === obj ? defaultValue : result;
};