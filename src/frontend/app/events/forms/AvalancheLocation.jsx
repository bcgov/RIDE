// React
import { use, useEffect } from 'react';
import { useDispatch, useSelector } from 'react-redux';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleDot } from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import { API_HOST } from '../../env';
import { AuthContext } from '../../contexts';
import FormCard from '../../components/shared/FormCard';
import FormField, { FieldSelect } from '../../components/shared/FormField';
import { get } from '../../shared/helpers';
import { refreshAvalancheAreas, selectAllAvalancheAreas } from '../../slices/avalancheAreas';
import { aliasOptions, areaAliases, areasFor, highwayOptions, toLocation } from '../../avalanche/helpers';

const TITLE = <><FontAwesomeIcon icon={faCircleDot} aria-hidden="true" />Location</>;

// A select with a first empty option
function CascadeSelect({ value, placeholder, onChange, children, ...rest }) {
  return (
    <FieldSelect {...rest} value={value || ''} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">{placeholder}</option>
      {children}
    </FieldSelect>
  );
}

// "Area - Start to End" as text; the area's name is saved on the points, for users who
// can't read the areas. The server can still refuse the area or a point
function ReadOnlyLocation({ errors, area, start, end }) {
  const points = [start?.point?.name, end?.point?.name].filter(Boolean).join(' to ');
  const areaName = area?.name || start?.point?.area;

  return (
    <FormCard title={TITLE} className="event-location-card">
      <FormField label="Highway" plainLabel>
        <p className="event-field-text">{start?.name}</p>
      </FormField>

      <FormField
        label="Avalanche area"
        plainLabel
        error={errors.avalanche_area || errors.avalanche_start || errors.avalanche_end}>
        <p className="event-field-text">{areaName ? `${areaName} - ${points}` : points}</p>
      </FormField>
    </FormCard>
  );
}

// The Highway, Alias and Avalanche area options, with the chosen ones first when
// they aren't among them
function selectOptions(allAreas, serviceAreaIds, { highway, alias, area }) {
  const highways = highwayOptions(allAreas, serviceAreaIds);
  if (highway && !highways.includes(highway)) { highways.unshift(highway); }

  // the server keeps only an alias of the chosen area, so once there is one only its aliases are offered
  let aliases = [];
  if (area) {
    aliases = areaAliases(area);
  } else if (highway) {
    aliases = aliasOptions(allAreas, highway, serviceAreaIds);
  }
  if (alias && !aliases.includes(alias)) { aliases.unshift(alias); }

  const areas = highway ? areasFor(allAreas, highway, serviceAreaIds) : [];
  if (area && !areas.includes(area)) { areas.unshift(area); }

  return { highways, aliases, areas };
}

// The 'set avalanche' action for changes to the selects. Changing a select clears the
// ones below it; the alias is the highway's, so it leaves the area and points alone,
// and is cleared only by an area without it.
//   current: the highway, alias, area, start and end shown
function avalancheAction(current, changes, allAreas) {
  const next = { ...current, ...changes };
  if ('highway' in changes) {
    Object.assign(next, { alias: null, area: null, start: null, end: null });
  } else if ('area' in changes) {
    Object.assign(next, { start: null, end: null });
  }

  const nextArea = allAreas.find((candidate) => candidate.id === next.area);
  if ('area' in changes && nextArea && next.alias && !areaAliases(nextArea).includes(next.alias)) {
    next.alias = null;
  }
  const startPoint = nextArea?.points?.find((point) => point.id === next.start);
  const endPoint = nextArea?.points?.find((point) => point.id === next.end);

  return {
    type: 'set avalanche',
    value: next,
    start: startPoint ? toLocation(startPoint, next.alias) : null,
    end: endPoint ? toLocation(endPoint) : null,
  };
}

// The Location card of an event in an avalanche area. Highway, then
// Alias, Avalanche area, Start point and End point, instead of map pins; the
// server builds the location and line from the area's points.
// Props:
//   errors: the form's errors, keyed avalanche_highway, avalanche_area,
//     avalanche_start and avalanche_end
//   event: the event, with location.avalanche
//   dispatch: the event reducer's
//   readOnly: shows "Area - Start to End" as text, for users who can't edit it
export default function AvalancheLocation({ errors, event, dispatch, readOnly }) {
  /* Setup */
  const appDispatch = useDispatch();

  // Context
  const { authContext } = use(AuthContext);

  // Redux
  const allAreas = useSelector(selectAllAvalancheAreas);

  const avalanche = event.location.avalanche || {};
  const { start, end } = event.location;
  const area = allAreas.find((candidate) => candidate.id === avalanche.area);

  // Effects
  // Read again for every form, and once the server refuses the area or a point, as they can be
  // changed in Map settings while this page is open
  const isRefused = !!(errors.avalanche_area || errors.avalanche_start || errors.avalanche_end);
  useEffect(() => {
    if (!readOnly) { appDispatch(refreshAvalancheAreas()); }
  }, [readOnly, isRefused, appDispatch]);

  // Areas saved without time zones, such as sample ones, get the start's here, as the server
  // does when it saves the event. Otherwise the dates would be entered in the browser's
  const startPoint = area?.points?.find((point) => point.id === avalanche.start)?.location;
  const [lng, lat] = (!readOnly && !startPoint?.timezone && startPoint?.coords) || [];
  useEffect(() => {
    if (lng === undefined) { return; }

    let ignore = false;
    get(`${API_HOST}/api/timezone`, { lat, lng })
      .then(({ timezone }) => { if (!ignore) { dispatch({ type: 'set start', value: { timezone } }); } })
      .catch((error) => console.error(error));
    return () => { ignore = true; };
  }, [lat, lng, dispatch]);

  /* Rendering */
  if (readOnly) {
    return <ReadOnlyLocation errors={errors} area={area} start={start} end={end} />;
  }

  // Superusers see every service area's avalanche areas
  const serviceAreaIds = authContext?.is_superuser ? null : (authContext?.service_areas || []);

  // A saved event keeps only the area and points, so its highway and alias come from them
  const highway = avalanche.highway ?? area?.road_name ?? (avalanche.area ? start?.name : null) ?? null;
  const alias = avalanche.alias !== undefined ? avalanche.alias : (start?.alias || null);

  const { highways, aliases, areas } = selectOptions(allAreas, serviceAreaIds, { highway, alias, area });
  const points = area?.points || [];

  const update = (changes) => {
    const current = {
      highway, alias, area: avalanche.area ?? null, start: avalanche.start ?? null, end: avalanche.end ?? null,
    };
    dispatch(avalancheAction(current, changes, allAreas));
  };

  return (
    <FormCard title={TITLE} className="event-location-card">
      <FormField label="Highway" error={errors.avalanche_highway}>
        <CascadeSelect
          name="avalanche-highway"
          value={highway}
          placeholder="Select a highway"
          invalid={!!errors.avalanche_highway}
          onChange={(value) => update({ highway: value })}
        >
          {highways.map((name) => <option key={name} value={name}>{name}</option>)}
        </CascadeSelect>
      </FormField>

      <FormField label="Alias (optional)">
        <CascadeSelect
          name="avalanche-alias"
          value={alias}
          placeholder={highway ? 'None' : 'Select a highway first'}
          disabled={!highway}
          onChange={(value) => update({ alias: value })}
        >
          {aliases.map((name) => <option key={name} value={name}>{name}</option>)}
        </CascadeSelect>
      </FormField>

      <FormField label="Avalanche area" error={errors.avalanche_area}>
        <CascadeSelect
          name="avalanche-area"
          value={avalanche.area}
          placeholder={highway ? 'Select an avalanche area' : 'Select a highway first'}
          disabled={!highway}
          invalid={!!errors.avalanche_area}
          onChange={(value) => update({ area: value })}
        >
          {areas.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
        </CascadeSelect>
      </FormField>

      <FormField label="Start point" error={errors.avalanche_start}>
        <CascadeSelect
          name="avalanche-start"
          value={avalanche.start}
          placeholder={area ? 'Select a start point' : 'Select an avalanche area first'}
          disabled={!area}
          invalid={!!errors.avalanche_start}
          onChange={(value) => update({ start: value })}
        >
          {points.map((point) => <option key={point.id} value={point.id}>{point.name}</option>)}
        </CascadeSelect>
      </FormField>

      <FormField label="End point" error={errors.avalanche_end}>
        <CascadeSelect
          name="avalanche-end"
          value={avalanche.end}
          placeholder={area ? 'Select an end point' : 'Select an avalanche area first'}
          disabled={!area}
          invalid={!!errors.avalanche_end}
          onChange={(value) => update({ end: value })}
        >
          {points.map((point) => <option key={point.id} value={point.id}>{point.name}</option>)}
        </CascadeSelect>
      </FormField>
    </FormCard>
  );
}
