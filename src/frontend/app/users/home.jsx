// React
import { useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

// Navigation
import { useNavigate, useSearchParams } from "react-router";

// Internal imports
import { AlertContext, AuthContext } from "../contexts.js";
import Button from '../components/shared/Button';
import ConfirmDialog from '../components/shared/ConfirmDialog';
import RIDEDropdown from '../components/shared/dropdown';
import { FieldInput } from '../components/shared/FormField';
import IconButton from '../components/shared/IconButton';
import ListPage, { ListTable } from '../components/shared/ListPage';
import Tooltip from '../components/shared/Tooltip';
import EditUserForm from "./forms/editUser";
import OrgForm from "./forms/orgForm";
import { getProviderName, getUserDisplayName, getUserId } from './helpers';
import { rememberReturnPath } from "../shared/helpers";

import {
  addOrUpdateOrganization, deleteOrganization, selectAllOrganizations, selectOrganizationsError,
  selectOrganizationsStatus,
} from '../slices/organizations';
import { updateUser, refreshUsers, selectAllUsers, userStatus, userError } from '../slices/users';
import { selectAllServiceAreas } from '../slices/serviceAreas';

// External imports
import { TZDate } from '@date-fns/tz';
import { format } from 'date-fns';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faArrowDown19, faArrowDownAZ, faBan, faCheck, faEdit, faPlus, faTrashCan,
} from '@fortawesome/pro-regular-svg-icons';
import { faMagnifyingGlass } from '@fortawesome/pro-solid-svg-icons';

// Styling
import './home.scss';

const TIME_ZONE = 'America/Vancouver';

// Widths are the least each column needs; on a wider page they all grow in proportion
const COLUMNS = [
  { key: 'name', label: 'Name', width: 230 },
  { key: 'id', label: 'ID', width: 138 },
  { key: 'email', label: 'Email', width: 184 },
  { key: 'organization', label: 'Organization', width: 154 },
  { key: 'role', label: 'Role', width: 111 },
  { key: 'created', label: 'Created', width: 111 },
  { key: 'lastLogin', label: 'Last login', width: 101 },
  { key: 'actions', hiddenLabel: 'Actions', width: 131 },
];

const DATE_COLUMNS = new Set(['created', 'lastLogin']);

// Every column but the buttons; names sort by first name, then last
const SORT_OPTIONS = COLUMNS.filter(({ label }) => label).map(({ key, label }) => ({
  key,
  name: key === 'name' ? 'First name' : label,
}));

export function meta() {
  return [
    { title: "RIDE Users" },
  ];
}

export default function Home() {
  /* Setup */
  // Navigation
  const navigate = useNavigate();
  const [ searchParams, setSearchParams ] = useSearchParams();

  /* Hooks */
  // Context
  const { setAlertContext } = useContext(AlertContext);
  const { authContext } = useContext(AuthContext);

  // States
  const [ processedUsers, setProcessedUsers ] = useState([]);
  const [ sortKey, setSortKey ] = useState('name');
  const [ selectedOrg, setSelectedOrg ] = useState('All organizations');
  const [ searchText, setSearchText ] = useState('');
  const [ linkedUserId, setLinkedUserId ] = useState(null);  // DBC22-6697: show only the linked user
  const [ editedUserId, setEditedUserId ] = useState(null);
  const [ enabledMessage, setEnabledMessage ] = useState(null);  // { text }, once a user is enabled
  const [ orgForm, setOrgForm ] = useState(null);  // 'add', 'edit' or closed
  const [ deletingOrg, setDeletingOrg ] = useState(null);  // the organization to confirm deleting

  // The forms on screen, also while they fade out
  const [ shownUserId, dropUserForm ] = useLast(editedUserId);
  const [ shownOrgForm, dropOrgForm ] = useLast(orgForm);

  // Refs
  // DBC22-6697: access request email links; "Grant permission" (?grant=) also assigns the requested organization,
  // "RIDE user management" (?user=) only shows the user
  const emailLink = useRef({
    userId: searchParams.get('grant') || searchParams.get('user'),
    grant: searchParams.has('grant'),
  });
  const togglingUserIdRef = useRef(null);  // being enabled or disabled
  const isMountedRef = useRef(false);
  const editedUserIdRef = useRef();
  editedUserIdRef.current = editedUserId;

  const needsOrgId = useId();

  // Selectors
  const serviceAreas = useSelector(selectAllServiceAreas);
  const orgs = useSelector(selectAllOrganizations);
  const orgsStatus = useSelector(selectOrganizationsStatus);
  const orgsError = useSelector(selectOrganizationsError);
  const users = useSelector(selectAllUsers);
  const status = useSelector(userStatus);
  const err = useSelector(userError);

  const dispatch = useDispatch();

  // Effects
  useEffect(() => {
    if (!authContext?.loginStateKnown) { return; }

    if (!authContext.username) {
      // Redirect to landing page if not logged in, returning here after login
      rememberReturnPath();
      navigate('/', { replace: true });

    // Redirect to first page if not superuser
    } else if (!authContext.is_superuser) {
      navigate('/events/', { replace: true });
    }
  }, [authContext]);

  useEffect(() => {
    if (authContext?.is_superuser) { dispatch(refreshUsers()); }
  }, [authContext]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  // Once the dialog is open, as that leaves out a message the page already showed
  useEffect(() => {
    if (enabledMessage) { setAlertContext({ type: 'success', message: enabledMessage.text }); }
  }, [enabledMessage, setAlertContext]);

  useEffect(() => {
    filterAndSortUsers();
  }, [users, orgs, sortKey, selectedOrg, searchText, linkedUserId]);

  // DBC22-6697: show the user linked from an access request email, granting their
  // requested organization.  Runs once: emailLink is cleared before anything else
  useEffect(() => {
    const { userId, grant } = emailLink.current;
    if (!userId || !authContext?.is_superuser || status !== 'fulfilled' || (grant && orgsStatus === 'pending')) {
      return;
    }

    emailLink.current = {};
    setSearchParams((params) => { params.delete('grant'); params.delete('user'); return params; }, { replace: true });

    const user = users.find(u => u.id === Number(userId));
    if (!user) {
      setAlertContext({ message: 'The user from this access request could not be found.' });
      return;
    }

    // The search box shows why only this user is listed
    setSearchText(user.email || user.social_username || user.username);
    setLinkedUserId(user.id);
    if (grant) {
      grantRequestedOrg(user);
    }
  }, [authContext, status, users, orgsStatus]);

  useEffect(() => {
    // Sync selectedOrg with orgs list if it changes
    if (selectedOrg !== 'All organizations') {
      const updatedOrg = orgs.find(org => org.id === selectedOrg.id);
      if (updatedOrg) {
        setSelectedOrg(updatedOrg);

      } else {
        setSelectedOrg('All organizations');
      }
    }
  }, [orgs]);

  /* Helpers */
  const formatDate = (dateString) => {
    if (!dateString) return '';
    return format(new TZDate(dateString, TIME_ZONE), 'dd-MMM-yyyy');
  };

  const getUserRole = (user) => {
    if (user.is_superuser) {
      return 'Approver (admin)';
    }

    return user.is_approver ? 'Approver' : 'Submitter';
  }

  const getUserOrganizationName = (user) => {
    const userOrgId = user.organizations?.[0];
    if (!userOrgId) {
      return '';
    }

    const organization = orgs.find(org => org.id === userOrgId);
    return organization?.name || user.group || '';
  }

  // Add this function in the Helpers section
  const sortUsers = (unsortedUsers, key, direction) => {
    if (!unsortedUsers || !key) return users;

    const sortedUsers = [...unsortedUsers].sort((a, b) => {
      let valueA, valueB;

      // Determine values based on column key
      switch (key) {
        case 'name':
          valueA = `${a.first_name}${a.last_name}`.toLowerCase();
          valueB = `${b.first_name}${b.last_name}`.toLowerCase();
          break;
        case 'id':
          valueA = getUserId(a).toLowerCase();
          valueB = getUserId(b).toLowerCase();
          break;
        case 'email':
          valueA = a.email?.toLowerCase();
          valueB = b.email?.toLowerCase();
          break;
        case 'organization':
          valueA = getUserOrganizationName(a).toLowerCase();
          valueB = getUserOrganizationName(b).toLowerCase();
          break;
        case 'role':
          valueA = getUserRole(a);
          valueB = getUserRole(b);
          break;
        case 'created':
          valueA = a.date_joined ? new Date(a.date_joined).getTime() : 0;
          valueB = b.date_joined ? new Date(b.date_joined).getTime() : 0;
          break;
        case 'lastLogin':
          valueA = a.last_login ? new Date(a.last_login).getTime() : 0;
          valueB = b.last_login ? new Date(b.last_login).getTime() : 0;
          break;
        default:
          return 0;
      }

      // Handle null/undefined values
      if (valueA === null || valueA === undefined) return direction === 'asc' ? -1 : 1;
      if (valueB === null || valueB === undefined) return direction === 'asc' ? 1 : -1;

      // Compare based on direction
      if (valueA < valueB) return direction === 'asc' ? -1 : 1;
      if (valueA > valueB) return direction === 'asc' ? 1 : -1;
      return 0;
    });

    return sortedUsers;
  };

  const filterAndSortUsers = () => {
    // Filter users based on selected organization
    let filteredUsers = [...users];

    // DBC22-6697: only the user linked from the email, until the filters change
    if (linkedUserId) {
      setProcessedUsers(users.filter(user => user.id === linkedUserId));
      return;
    }

    // Apply organization filter
    if (selectedOrg !== 'All organizations') {
      filteredUsers = users.filter(user => user.organizations?.[0] === selectedOrg.id);
    }

    // Apply search text filter
    if (searchText) {
      const lowerSearchText = searchText.toLowerCase();
      filteredUsers = filteredUsers.filter(user =>
        user.social_username?.toLowerCase().includes(lowerSearchText) ||
        user.username.toLowerCase().includes(lowerSearchText) ||
        `${user.first_name} ${user.last_name}`.toLowerCase().includes(lowerSearchText) ||
        user.email.toLowerCase().includes(lowerSearchText)
      );
    }

    // Apply current sort to filtered users
    filteredUsers = sortUsers(filteredUsers, sortKey, 'asc');

    // Update state
    setProcessedUsers(filteredUsers);
  }

  /* Handlers */
  const grantRequestedOrg = (user) => {
    const name = getUserDisplayName(user);

    if (user.organizations?.length) {
      const orgName = getUserOrganizationName(user);
      setAlertContext({ message: orgName ? `${name} already belongs to ${orgName}.` : `${name} already belongs to an organization.` });
      return;
    }

    if (!user.is_active) {  // the API clears a disabled user's organizations
      setAlertContext({ message: `${name} is disabled. Enable the user before granting permissions.` });
      return;
    }

    if (!user.requested_organization) {
      setAlertContext({ message: `${name} has no pending request to join an organization.` });
      return;
    }

    const org = orgs.find(o => o.id === user.requested_organization);
    if (!org && orgsError) {  // organizations didn't load, so it may well exist
      setAlertContext({ message: `Permissions could not be granted to ${name}. Try again from Edit.` });
      return;
    }

    if (!org) {
      setAlertContext({ message: `The organization ${name} asked to join no longer exists.` });
      return;
    }

    dispatch(
      updateUser({ id: user.id, organizations: [org.id] })
    ).then(result => {
      if (result.error) {
        throw result;
      }

      setAlertContext({
        type: 'success',
        message: `User granted permissions to ${org.name} as ${user.is_approver ? 'an Approver' : 'a Submitter'}.`,
      });

    }).catch(error => {
      console.error(error);
      setAlertContext({ message: `Permissions could not be granted to ${name}. Try again from Edit.` });
    });
  }

  const searchHandler = (text) => {
    setLinkedUserId(null);
    setSearchText(text);
  }

  const orgFilterHandler = (filter) => {
    setLinkedUserId(null);
    setSelectedOrg(filter);
  }

  const enableUserHandler = (user) => {
    setAlertContext();
    return dispatch(
      updateUser({ id: user.id, is_active: true })
    ).then(result => {
      if (result.error) {
        throw result;
      }

      // Disabling cleared the user's organization, so offer to set it again,
      // unless another user is being edited by now
      const isEditing = editedUserIdRef.current != null;
      if (!isEditing) { setEditedUserId(user.id); }

      const needsOrg = !isEditing && isMountedRef.current && !result.payload.organizations?.length;
      const text = `User successfully enabled${needsOrg ? '. Select an organization.' : ''}`;
      if (isMountedRef.current) {
        setEnabledMessage({ text });
      } else {
        setAlertContext({ type: 'success', message: text });
      }

    }).catch(error => {
      console.error(error);
      setAlertContext({ message: `${getUserDisplayName(user)} could not be enabled. Please try again.` });
    });
  }

  const disableUserHandler = (user) => {
    return dispatch(
      updateUser({ id: user.id, is_active: false })
    ).then(result => {
      if (result.error) {
        throw result;
      }

      setAlertContext({
        type: 'success',
        message: `User successfully disabled`,
        undoHandler: () => undoDisableUser(user)
      });

    }).catch(error => {
      console.error(error);
      setAlertContext({ message: `${getUserDisplayName(user)} could not be disabled. Please try again.` });
    });
  }

  const toggleActiveHandler = (user) => {
    // Not again while the first click is saving, which would report a failure
    if (togglingUserIdRef.current === user.id) { return; }

    togglingUserIdRef.current = user.id;
    const toggle = user.is_active ? disableUserHandler : enableUserHandler;
    toggle(user).finally(() => { togglingUserIdRef.current = null; });
  }

  const undoDisableUser = (user) => {
    dispatch(updateUser({
      id: user.id,
      is_active: true,
      organizations: user.organizations
    })).then(result => {
      if (result.error) {
        console.error(result);
        setAlertContext({ message: `${getUserDisplayName(user)} could not be enabled. Please try again.` });
      }
    });
  }

  const removeOrgHandler = (org) => {
    setDeletingOrg(null);
    dispatch(deleteOrganization(org.id)).then((result) => {
      if (result.error) {
        throw result;
      }

      setAlertContext({
        type: 'success',
        message: `Organization successfully deleted`,
        undoHandler: () => undoRemoveOrgHandler(org)
      });

      setSelectedOrg('All organizations');

    }).catch(error => {
      if (error.payload?.data?.error === 'has_users') {
        setAlertContext({
          message: 'Organization delete unsuccessful. Organization must be empty to be deleted.'
        });
      } else {
        console.error(error);
        setAlertContext({ message: `${org.name} could not be deleted. Please try again.` });
      }
    });
  }

  // Recreate deleted organization
  const undoRemoveOrgHandler = (org) => {
    const payload = {
      name: org.name,
      service_areas: org.service_areas,
      contact_name: org.contact_name,
      contact_id: org.contact_id
    };

    dispatch(addOrUpdateOrganization(payload)).then((result) => {
      if (result.error) {
        throw result;
      }

      setSelectedOrg(result.payload);

    }).catch(error => {
      console.error(error);
      setAlertContext({ message: `${org.name} could not be restored. Add it again from Add organization.` });
    });
  }

  /* Rendering */
  // Only for superusers, who are not known until the session loads
  if (!authContext?.is_superuser) { return null; }

  // Sub Components
  const columns = COLUMNS.map((column) => (column.key === sortKey ? {
    ...column,
    label: (
      <span className="users-sorted">
        {column.label}
        <FontAwesomeIcon icon={DATE_COLUMNS.has(column.key) ? faArrowDown19 : faArrowDownAZ} aria-hidden="true" />
        <span className="ride-list-hidden">sorted ascending</span>
      </span>
    ),
  } : column));

  // Edit and Delete act on the organization chosen in the filter, and stay greyed out until there is one
  const needsOrg = selectedOrg === 'All organizations';
  const needsOrgText = 'Select an organization first';
  const orgActionProps = {
    variant: 'tertiary',
    'aria-disabled': needsOrg || undefined,
    'aria-describedby': needsOrg ? needsOrgId : undefined,
  };

  const toolbar = (
    <>
      <div className="users-search">
        <FieldInput
          aria-label="Search"
          placeholder="Search"
          value={searchText}
          onChange={(e) => searchHandler(e.target.value)}
          maxLength={100} />
        <FontAwesomeIcon icon={faMagnifyingGlass} aria-hidden="true" />
      </div>

      <div className="users-filters">
        <RIDEDropdown
          label="Organization"
          size="medium"
          extraClasses="users-org-filter"
          items={['All organizations', ...orgs]}
          handler={orgFilterHandler}
          value={selectedOrg} />

        <RIDEDropdown
          label="Sort"
          size="medium"
          items={SORT_OPTIONS}
          handler={({ key }) => setSortKey(key)}
          value={SORT_OPTIONS.find(({ key }) => key === sortKey)} />
      </div>

      <div className="users-org-actions">
        <Button variant="tertiary" icon={faPlus} onClick={() => setOrgForm('add')}>
          Add organization
        </Button>

        <Tooltip text={needsOrg && needsOrgText}>
          <Button {...orgActionProps} icon={faEdit} onClick={() => { if (!needsOrg) { setOrgForm('edit'); } }}>
            Edit organization
          </Button>
        </Tooltip>

        <Tooltip text={needsOrg && needsOrgText}>
          <Button
            {...orgActionProps}
            icon={faTrashCan}
            className="users-delete-org"
            onClick={() => { if (!needsOrg) { setDeletingOrg(selectedOrg); } }}
          >
            Delete organization
          </Button>
        </Tooltip>

        <span id={needsOrgId} hidden>{needsOrgText}</span>
      </div>
    </>
  );

  const shownUser = shownUserId && users.find(user => user.id === shownUserId);

  // Main Component
  // A form dismissed while saving calls onClose later, which leaves a form opened since alone
  return (
    <ListPage title="Users" className="users-home">
      <ListTable
        label="Users"
        columns={columns}
        bar={toolbar}
        divided
        loading={['idle', 'pending'].includes(status)}
        empty={status === 'error' ?
          `There was a problem retrieving the list of users: ${err}. Please refresh the page to try again.` :
          !processedUsers.length && 'No users found using current search and filters.'
        }>
        {processedUsers.map((user) => (
          <UserRow
            key={user.id}
            user={user}
            organization={getUserOrganizationName(user)}
            role={getUserRole(user)}
            created={formatDate(user.date_joined)}
            lastLogin={formatDate(user.last_login)}
            onEdit={() => setEditedUserId(user.id)}
            onToggleActive={() => toggleActiveHandler(user)} />
        ))}
      </ListTable>

      {shownOrgForm &&
        <OrgForm
          key={shownOrgForm}
          open={!!orgForm}
          initialOrg={shownOrgForm === 'edit' ? selectedOrg : undefined}
          areas={serviceAreas}
          onClose={() => setOrgForm((prev) => prev === shownOrgForm ? null : prev)}
          onClosed={dropOrgForm} />
      }

      {shownUser &&
        <EditUserForm
          key={shownUser.id}
          open={!!editedUserId}
          user={shownUser}
          orgs={orgs}
          areas={serviceAreas}
          onClose={() => setEditedUserId((prev) => prev === shownUser.id ? null : prev)}
          onClosed={dropUserForm} />
      }

      <ConfirmDialog
        open={!!deletingOrg}
        title="Delete RIDE organization?"
        confirmLabel="Delete organization"
        confirmIcon={faTrashCan}
        danger
        onConfirm={() => removeOrgHandler(deletingOrg)}
        onCancel={() => setDeletingOrg(null)}
      >
        This will delete {deletingOrg?.name}.
        <br />
        Please ensure there are no users assigned to this organization before deleting.
      </ConfirmDialog>
    </ListPage>
  );
}

// What a form was opened with, kept after it closes until it is dropped
function useLast(value) {
  const [ last, setLast ] = useState(value);
  if (value && value !== last) { setLast(value); }

  const drop = useCallback(() => setLast(null), []);
  return [ value || last, drop ];
}

function UserRow(props) {
  /* Setup */
  // Props
  const { user, organization, role, created, lastLogin, onEdit, onToggleActive } = props;

  const name = getUserDisplayName(user);
  const provider = getProviderName(user);
  const [ mailbox, domain ] = user.email.split('@');

  /* Rendering */
  // Main Component
  return (
    <tr className={user.is_active ? '' : 'disabled'}>
      <td>
        <div className="ride-list-name">{name}</div>
        {!user.is_active && <div className="users-disabled-note">Disabled</div>}
      </td>

      <td>
        <strong>{getUserId(user)}</strong>
        {provider && <div className="users-provider">{provider}</div>}
      </td>

      {/* A long address wraps before its domain */}
      <td>{mailbox}{domain && <>@<wbr />{domain}</>}</td>
      <td className="users-org">{organization}</td>
      <td><strong>{role}</strong></td>
      <td className="users-date">{created}</td>
      <td className="users-date">{lastLogin}</td>

      <td>
        <div className="users-actions">
          <IconButton
            variant="flyout"
            icon={faEdit}
            label={`Edit ${name}`}
            tooltip="Edit user"
            onClick={onEdit} />

          <IconButton
            variant="flyout"
            icon={user.is_active ? faBan : faCheck}
            label={`${user.is_active ? 'Disable' : 'Enable'} ${name}`}
            tooltip={user.is_active ? 'Disable user' : 'Enable user'}
            onClick={onToggleActive} />
        </div>
      </td>
    </tr>
  );
}
