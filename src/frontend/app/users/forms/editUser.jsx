// React
import { useContext, useId, useState } from 'react';
import { useDispatch } from 'react-redux';

// External imports
import { faCheck, faPencil } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { AlertContext } from "../../contexts";
import Dialog from "../../components/shared/Dialog";
import RadioTiles from "../../components/shared/RadioTiles";
import RIDEDropdown from "../../components/shared/dropdown.jsx";
import Switch from "../../components/shared/Switch";
import useOpenRef from "../../components/shared/useOpenRef";
import { updateUser } from "../../slices/users";
import {
  CREATOR_OPTIONS,
  EVENT_TYPE_OPTIONS,
  SEVERITY_OPTIONS,
  STATUS_OPTIONS,
  getOptionNames,
} from "../../notifications/constants";
import { getProviderName, getUserDisplayName, getUserId } from '../helpers';

// Styling
import './editUser.scss';

const ROLE_OPTIONS = ['Submitter', 'Approver'].map((role) => ({ value: role, label: role }));

export default function EditUserForm(props) {
  /* Setup */
  // Props
  const { open, user, orgs, areas = [], onClose, onClosed } = props

  // Context
  const { setAlertContext } = useContext(AlertContext);

  /* Hooks */
  // States
  const hasOrg = Array.isArray(user.organizations) && user.organizations.length > 0;
  const [ selectedOrgId, setSelectedOrgId ] = useState(hasOrg ? user.organizations[0] : null);
  const [ selectedRole, setSelectedRole ] = useState(user.is_approver);
  const [ isSuperuser, setIsSuperuser ] = useState(user.is_superuser);
  const [ submitting, setSubmitting ] = useState(false);
  const [ error, setError ] = useState('');

  const baseId = useId();
  const openRef = useOpenRef(open);
  const dispatch = useDispatch();

  /* Helpers */
  const name = getUserDisplayName(user);

  const submitForm = () => {
    setSubmitting(true);
    setError('');

    dispatch(updateUser({
      id: user.id,
      organizations: selectedOrgId ? [selectedOrgId] : [],
      is_approver: selectedRole,
      is_superuser: isSuperuser

    })).then((result) => {
      if (result.error) { throw result; }

      setAlertContext({
        type: 'success',
        message: `User successfully updated`,
        undoHandler: () => undoSubmit({
          id: user.id,
          organizations: user.organizations,
          is_approver: user.is_approver,
          is_superuser: user.is_superuser,
        })
      });

      if (openRef.current) { onClose(); }
    }).catch((err) => {
      console.error(err);
      if (openRef.current) {
        setError('The user could not be updated. Please try again.');
      } else {
        setAlertContext({ message: `${name} could not be updated. Please try again.` });
      }
    }).finally(() => {
      setSubmitting(false);
    });
  }

  const undoSubmit = (payload) => {
    dispatch(updateUser(payload)).then((result) => {
      if (result.error) {
        console.error(result);
        setAlertContext({ message: `The changes to ${name} could not be undone. Please try again from Edit.` });
      }
    });
  }

  /* Rendering */
  const provider = getProviderName(user);

  // Main component
  return (
    <Dialog
      open={open}
      title={`Edit ${name}`}
      icon={faPencil}
      confirmLabel="Update user"
      confirmIcon={faCheck}
      busy={submitting}
      error={error}
      onConfirm={submitForm}
      onCancel={onClose}
      onClosed={onClosed}
    >
      <div className="edit-user-form">
        <section>
          <h3>Basic details</h3>

          <dl className="details">
            <DetailRow label="Name">{`${user.first_name} ${user.last_name}`}</DetailRow>
            <DetailRow label="ID">{getUserId(user)}{provider && ` (${provider})`}</DetailRow>
            <DetailRow label="Email">{user.email}</DetailRow>
          </dl>
        </section>

        <section>
          <h3>Permissions</h3>

          <div className="row">
            <span className="row-label" id={`${baseId}-organization`}>Organization</span>
            <RIDEDropdown
              aria-labelledby={`${baseId}-organization`}
              placeholder="Select organization"
              items={orgs}
              value={orgs.find((org) => org.id === selectedOrgId)}
              handler={(org) => setSelectedOrgId(org.id)} />
          </div>

          <div className="row role">
            <span className="row-label" id={`${baseId}-role`}>Role</span>
            <RadioTiles
              aria-labelledby={`${baseId}-role`}
              size="large"
              stacked
              options={ROLE_OPTIONS}
              value={selectedRole ? 'Approver' : 'Submitter'}
              onChange={(value) => setSelectedRole(value === 'Approver')} />
          </div>

          <Switch label="Superuser" labelBefore size="large" checked={isSuperuser} onChange={setIsSuperuser} />
        </section>

        {/* DBC22-7325: the user's notification settings, read only */}
        <NotificationSummary user={user} areas={areas} />
      </div>
    </Dialog>
  );
}

function DetailRow({ label, children }) {
  return (
    <div className="row">
      <dt className="row-label">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

// DBC22-7325: a user's saved notification settings, read only
function NotificationSummary({ user, areas }) {
  const subscription = user.email_subscription;
  const on = !!subscription?.notification;

  // Comma separated names of the saved options, or None
  const names = (options, ids) => getOptionNames(options, ids) || 'None';

  return (
    <section>
      <h3>Notifications</h3>

      <dl>
        <DetailRow label="Email notifications">{on ? 'Yes' : 'No'}</DetailRow>

        {on &&
          <>
            <DetailRow label="Service area">
              {names(areas.map((area) => ({ id: area.id, name: area.label })), subscription.notification_areas)}
            </DetailRow>
            <DetailRow label="Event types">{names(EVENT_TYPE_OPTIONS, subscription.notification_types)}</DetailRow>
            <DetailRow label="Event severities">{names(SEVERITY_OPTIONS, subscription.notification_severities)}</DetailRow>
            <DetailRow label="Event statuses">{names(STATUS_OPTIONS, subscription.notification_statuses)}</DetailRow>
            <DetailRow label="Event creator">{names(CREATOR_OPTIONS, [subscription.notification_creator])}</DetailRow>
          </>
        }
      </dl>
    </section>
  );
}
