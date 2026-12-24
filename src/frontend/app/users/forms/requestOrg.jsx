// React
import { useContext, useRef, useState } from 'react';
import { useSelector } from 'react-redux';

// External imports
import { faCheck, faUserPlus } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { API_HOST } from '../../env';
import { post, ServerError } from '../../shared/helpers';
import { AlertContext } from "../../contexts";
import Dialog from '../../components/shared/Dialog';
import FormField, { FieldSelect } from '../../components/shared/FormField';
import useOpenRef from '../../components/shared/useOpenRef';
import { selectAllOrganizations } from '../../slices/organizations';

// Styling
import './requestOrg.scss';

export default function RequestOrg({ open, setRequestingOrg }) {
  /* Setup */
  // Context
  const { setAlertContext } = useContext(AlertContext);

  /* Hooks */
  // Refs
  const selectRef = useRef();
  const openRef = useOpenRef(open);

  // Selectors
  const organizations = useSelector(selectAllOrganizations);

  // States
  const [ submitting, setSubmitting ] = useState(false);  // DBC22-6697: sending the email can take a while
  const [ error, setError ] = useState('');
  const [ selectError, setSelectError ] = useState('');  // nothing chosen

  /* Handlers */
  const submitForm = () => {
    setError('');

    const organization = selectRef.current.value;
    if (!organization) {
      setSelectError('You must select an organization to continue');
      selectRef.current.focus();
      return;
    }

    setSubmitting(true);
    post(`${API_HOST}/api/users/request`, {
      type: 'ADD_TO_ORGANIZATION', organization,
    }).then(() => {
      setRequestingOrg(false);
      setAlertContext({ type: 'success', message: 'Request submitted' });
    }).catch((err) => {
      // DBC22-6697: e.g. the email to RIDE admins couldn't be sent; nothing was saved
      const message = err instanceof ServerError ? 'Your request could not be sent. Please try again.' : err.message;
      if (openRef.current) {
        setError(message);
      } else {
        setAlertContext({ message });
      }
    }).finally(() => setSubmitting(false));
  }

  // It opens by itself, so nothing gets the focus back: the page's heading, as on a new page
  const focusPage = () => {
    const heading = document.querySelector('main h1');
    if (!heading || document.activeElement !== document.body) { return; }

    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  };

  /* Rendering */
  // Main component
  return (
    <Dialog
      open={open}
      onClosed={focusPage}
      title='Request access'
      icon={faUserPlus}
      confirmLabel='Submit'
      confirmIcon={faCheck}
      busy={submitting}
      error={error}
      onConfirm={submitForm}
      onCancel={() => setRequestingOrg(false)}
    >
      <div className='request-organization'>
        <p>You currently have view-only access. Please choose the organization
          to which you should be added and click on the <strong>Submit</strong> button. An admin will
          verify your account and organization and make the update.
        </p>

        <FormField label='Organization' error={selectError}>
          <FieldSelect
            ref={selectRef}
            defaultValue=''
            invalid={!!selectError}
            onChange={() => setSelectError('')}
          >
            <option disabled hidden value=''>Select organization</option>
            {organizations.map((org) => (
              <option value={org.id} key={org.id}>{org.name}</option>
            ))}
          </FieldSelect>
        </FormField>
      </div>
    </Dialog>
  );
}
