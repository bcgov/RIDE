// React
import { useContext, useRef, useState } from 'react';
import { useDispatch } from 'react-redux';

// External imports
import { faCheck, faPlus, faUserGroup } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { AlertContext } from "../../contexts.js";
import { addOrUpdateOrganization, deleteOrganization } from '../../slices/organizations.js';
import Button from "../../components/shared/Button";
import Dialog from "../../components/shared/Dialog";
import FormField, { FieldInput } from "../../components/shared/FormField";
import RIDECheckBoxes from "../../components/shared/checkboxes.jsx";
import useOpenRef from "../../components/shared/useOpenRef";

// Styling
import './orgForm.scss';

export default function OrgForm(props) {
  /* Setup */
  // Props
  const { open, initialOrg, areas, onClose, onClosed } = props;

  // Context
  const { setAlertContext } = useContext(AlertContext);

  /* Hooks */
  // States
  const [ name, setName ] = useState(initialOrg?.name || '');
  const [ serviceAreas, setServiceAreas ] = useState(initialOrg?.service_areas || []);
  const [ contactName, setContactName ] = useState(initialOrg?.contact_name || '');
  const [ contactId, setContactId ] = useState(initialOrg?.contact_id || '');
  const [ submitting, setSubmitting ] = useState(false);
  const [ error, setError ] = useState('');  // not about one field
  const [ fieldErrors, setFieldErrors ] = useState({});

  // Refs
  const nameRef = useRef();
  const areasRef = useRef();
  const openRef = useOpenRef(open);

  const dispatch = useDispatch();

  /* Helpers */
  const validateForm = () => {
    const errors = {};

    if (!name.trim()) {
      errors.name = 'Organization name is required.';
    }

    if (serviceAreas.length === 0) {
      errors.serviceAreas = 'An Organization must have access to at least one Service Area. Select at least one.';
    }

    setError('');
    setFieldErrors(errors);

    // The first field with an error, which may be scrolled out of view
    if (errors.name) {
      nameRef.current.focus();
    } else if (errors.serviceAreas) {
      areasRef.current.querySelector('[role="checkbox"]')?.focus();
    }

    return !Object.keys(errors).length;
  }

  const clearFieldError = (key) => {
    if (fieldErrors[key]) { setFieldErrors({ ...fieldErrors, [key]: undefined }); }
  }

  const submitForm = () => {
    if (!validateForm()) {
      return;
    }

    setSubmitting(true);
    const change = initialOrg ? 'updated' : 'added';
    const payload = {
      id: initialOrg?.id,
      name: name,
      service_areas: serviceAreas,
      contact_name: contactName,
      contact_id: contactId
    };

    dispatch(addOrUpdateOrganization(payload)).then((result) => {
      if (result.error) {
        throw result;
      }

      setAlertContext({
        type: 'success',
        message: `Organization successfully ${change}`,
        undoHandler: () => initialOrg ? undoUpdateSubmit() : undoAddSubmit(result.payload.id)
      });

      if (openRef.current) { onClose(); }

    }).catch((err) => {
      const isDuplicate = err?.payload?.data?.error === 'unique_name';
      const message = isDuplicate
        ? 'Organization name already exists. Can not add again.'
        : `The organization could not be ${change}. Please try again.`;
      if (!isDuplicate) { console.error(err); }

      if (!openRef.current) {
        setAlertContext({ message });
      } else if (isDuplicate) {
        setFieldErrors({ name: message });
        nameRef.current?.focus();
      } else {
        setError(message);
      }

    }).finally(() => {
      setSubmitting(false);
    });
  }

  const undoAddSubmit = (id) => {
    dispatch(deleteOrganization(id)).then(checkUndo);
  }

  const undoUpdateSubmit = () => {
    dispatch(addOrUpdateOrganization({
      id: initialOrg.id,
      name: initialOrg.name,
      service_areas: initialOrg.service_areas,
      contact_name: initialOrg.contact_name,
      contact_id: initialOrg.contact_id
    })).then(checkUndo);
  }

  const checkUndo = (result) => {
    if (result.error) {
      console.error(result);
      setAlertContext({ message: `The changes to ${name} could not be undone. Please try again.` });
    }
  }

  /* Rendering */
  // Main component
  return (
    <Dialog
      open={open}
      title={`${initialOrg ? 'Edit' : 'Add'} RIDE organization`}
      icon={faUserGroup}
      confirmLabel={`${initialOrg ? 'Update' : 'Add'} organization`}
      confirmIcon={initialOrg ? faCheck : faPlus}
      busy={submitting}
      error={error}
      onConfirm={submitForm}
      onCancel={onClose}
      onClosed={onClosed}
    >
      <div className="org-form">
        <section>
          <h3>Basic details</h3>

          <FormField label="Organization name" error={fieldErrors.name}>
            <FieldInput
              ref={nameRef}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                clearFieldError('name');
              }}
              invalid={!!fieldErrors.name}
              maxLength={30} />
          </FormField>

          <FormField
            label="Service areas"
            plainLabel
            aside={
              <Button
                variant="link"
                size="xsmall"
                className="clear-areas"
                aria-disabled={!serviceAreas.length || undefined}
                onClick={() => setServiceAreas([])}
              >
                Clear all
              </Button>
            }
          >
            <div ref={areasRef}>
              <RIDECheckBoxes
                aria-label="Service areas"
                itemsList={areas.map((area) => ({ id: area.id, name: area.label }))}
                itemsState={serviceAreas}
                setItemsState={(value) => {
                  setServiceAreas(value);
                  clearFieldError('serviceAreas');
                }}
                error={fieldErrors.serviceAreas}
                size="large" />
            </div>
          </FormField>
        </section>

        <section>
          <h3>Optional fields</h3>

          <div className="contact">
            <FormField label="Authoritative contact">
              <FieldInput value={contactName} onChange={(e) => setContactName(e.target.value)} maxLength={30} />
            </FormField>

            <FormField label="Contact IDIR/BCeID">
              <FieldInput value={contactId} onChange={(e) => setContactId(e.target.value)} maxLength={30} />
            </FormField>
          </div>
        </section>
      </div>
    </Dialog>
  );
}
