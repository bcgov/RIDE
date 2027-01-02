// React
import { forwardRef, useImperativeHandle, useRef, useState } from 'react';

// Internal imports
import RIDECheckBoxes from '../../components/shared/checkboxes.jsx';
import RIDEDropdown from '../../components/shared/dropdown.jsx';
import {
  CREATOR_OPTIONS,
  EVENT_TYPE_OPTIONS,
  SEVERITY_EVENT_TYPES,
  SEVERITY_OPTIONS,
  STATUS_OPTIONS,
} from '../constants';

// DBC22-7324: notification filters, following DBC's NotificationEventType form
// (validate and getPayload through a ref) on RIDE's checkbox and dropdown components
const NotificationSettingsForm = forwardRef((props, ref) => {
  /* Setup */
  // Props
  const { settings, areaOptions, disabled } = props;  // disabled while saving

  // Refs
  const formRef = useRef();

  // States
  const [ areas, setAreas ] = useState(settings.notification_areas || []);
  const [ types, setTypes ] = useState(settings.notification_types || []);
  const [ severities, setSeverities ] = useState(settings.notification_severities || []);
  const [ statuses, setStatuses ] = useState(settings.notification_statuses || []);
  const [ creator, setCreator ] = useState(settings.notification_creator || 'all');
  const [ errors, setErrors ] = useState({});

  const needsSeverity = types.some((type) => SEVERITY_EVENT_TYPES.includes(type));

  // A change clears its field's error (and severities', which depend on types)
  const clearingErrors = (setter, ...keys) => (value) => {
    setter(value);
    setErrors((prior) => Object.fromEntries(Object.entries(prior).filter(([key]) => !keys.includes(key))));
  };

  /* Helpers */
  useImperativeHandle(ref, () => ({
    validateNotificationSettings() {
      const newErrors = {};
      if (!areas.length) {
        newErrors.areas = 'At least one service area must be selected.';
      }
      if (!types.length) {
        newErrors.types = 'At least one event type must be selected.';
      }
      if (needsSeverity && !severities.length) {
        newErrors.severities = 'At least one event severity must be selected.';
      }
      if (!statuses.length) {
        newErrors.statuses = 'At least one event status must be selected.';
      }

      setErrors(newErrors);

      // The first list with an error, which may be scrolled out of view
      const index = ['areas', 'types', 'severities', 'statuses'].findIndex((key) => newErrors[key]);
      if (index >= 0) {
        const checklist = formRef.current.querySelectorAll('.notification-settings-checklist')[index];
        checklist.querySelector('[role="checkbox"]')?.focus();
      }

      return index < 0;
    },

    getPayload() {
      return {
        notification_areas: areas,
        notification_types: types,
        notification_severities: severities,
        notification_statuses: statuses,
        notification_creator: creator,
      };
    }
  }));

  /* Rendering */
  // Main component
  return (
    <div ref={formRef} className='notification-settings-form'>
      <RIDECheckBoxes
        label='Service areas'
        extraClasses='notification-settings-checklist'
        itemsList={areaOptions}
        itemsState={areas}
        disabled={disabled}
        error={errors.areas}
        size='large'
        setItemsState={clearingErrors(setAreas, 'areas')} />

      <RIDECheckBoxes
        label='Event types'
        extraClasses='notification-settings-checklist'
        itemsList={EVENT_TYPE_OPTIONS}
        itemsState={types}
        disabled={disabled}
        error={errors.types}
        size='large'
        setItemsState={clearingErrors(setTypes, 'types', 'severities')} />

      <RIDECheckBoxes
        label='Event severities'
        extraClasses='notification-settings-checklist'
        itemsList={SEVERITY_OPTIONS}
        itemsState={severities}
        disabled={disabled}
        error={errors.severities}
        size='large'
        setItemsState={clearingErrors(setSeverities, 'severities')} />

      <RIDECheckBoxes
        label='Event statuses'
        extraClasses='notification-settings-checklist'
        itemsList={STATUS_OPTIONS}
        itemsState={statuses}
        disabled={disabled}
        error={errors.statuses}
        size='large'
        setItemsState={clearingErrors(setStatuses, 'statuses')} />

      <RIDEDropdown
        label={<>Event creator<span className='notification-settings-hint'>(Follows rules above)</span></>}
        extraClasses='notification-settings-field notification-settings-creator'
        items={CREATOR_OPTIONS}
        value={CREATOR_OPTIONS.find((option) => option.id === creator)}
        disabled={disabled}
        size='medium'
        handler={(option) => setCreator(option.id)} />
    </div>
  );
});

NotificationSettingsForm.displayName = 'NotificationSettingsForm';

export default NotificationSettingsForm;
