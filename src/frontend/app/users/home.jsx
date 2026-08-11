// React
import { useContext, useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

// Navigation
import { useNavigate, useSearchParams } from "react-router";

// Internal imports
import { AlertContext, AuthContext } from "../contexts.js";
import RIDEDropdown from '../components/shared/dropdown';
import RIDETextInput from '../components/shared/textinput';
import RIDEModal from "../components/shared/modal";
import EditUserForm, { CAMERA_ROLES } from "./forms/editUser";
import OrgForm from "./forms/orgForm";
import Spinner from "../components/shared/spinner.jsx";
import { rememberReturnPath } from "../shared/helpers";

import {
  addOrUpdateOrganization, deleteOrganization, selectAllOrganizations, selectOrganizationsError,
  selectOrganizationsStatus,
} from '../slices/organizations';
import { updateUser, refreshUsers, selectAllUsers, userStatus, userError } from '../slices/users';
import { selectAllServiceAreas } from '../slices/serviceAreas';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCheck, faEdit, faTrashCan, faBan, faPlus } from '@fortawesome/pro-regular-svg-icons';
import { faArrowUpLong } from '@fortawesome/pro-solid-svg-icons';

// Styling
import './home.scss';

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
  const [ sortKey, setSortKey ] = useState('Name');
  const [ selectedOrg, setSelectedOrg ] = useState('All organizations');
  const [ searchText, setSearchText ] = useState('');
  const [ linkedUserId, setLinkedUserId ] = useState(null);  // DBC22-6697: show only the linked user

  // Refs
  // DBC22-6697: access request email links; "Grant permission" (?grant=) also assigns the requested organization,
  // "RIDE user management" (?user=) only shows the user
  const emailLink = useRef({
    userId: searchParams.get('grant') || searchParams.get('user'),
    grant: searchParams.has('grant'),
  });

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
      navigate('/');

    // Redirect to first page if not superuser
    } else if (!authContext.is_superuser) {
      navigate('/events/');
    }
  }, [authContext]);

  useEffect(() => {
    dispatch(refreshUsers());
  }, []);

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
    const date = new Date(dateString);
    return date.toISOString().split('T')[0];
  };

  const getUserRole = (user) => {
    const roles = [
      user.is_superuser || user.is_approver ? 'Approver' : 'Submitter',
      ...CAMERA_ROLES.filter(role => user.camera_roles.includes(role.id)).map(role => role.name),
    ].join(', ');

    return user.is_superuser ? `${roles} (admin)` : roles;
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
        case 'Name':
          valueA = `${a.first_name}${a.last_name}`.toLowerCase();
          valueB = `${b.first_name}${b.last_name}`.toLowerCase();
          break;
        case 'ID':
          valueA = a.social_username?.toLowerCase();
          valueB = b.social_username?.toLowerCase();
          break;
        case 'Email':
          valueA = a.email?.toLowerCase();
          valueB = b.email?.toLowerCase();
          break;
        case 'Organization':
          valueA = getUserOrganizationName(a).toLowerCase();
          valueB = getUserOrganizationName(b).toLowerCase();
          break;
        case 'Role':
          valueA = getUserRole(a);
          valueB = getUserRole(b);
          break;
        case 'Created':
          valueA = a.date_joined ? new Date(a.date_joined).getTime() : 0;
          valueB = b.date_joined ? new Date(b.date_joined).getTime() : 0;
          break;
        case 'Last Login':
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
        user?.social_username.toLowerCase().includes(lowerSearchText) ||
        user?.username.toLowerCase().includes(lowerSearchText) ||
        `${user?.first_name} ${user?.last_name}`.toLowerCase().includes(lowerSearchText) ||
        user?.email.toLowerCase().includes(lowerSearchText)
      );
    }

    // Apply current sort to filtered users
    filteredUsers = sortUsers(filteredUsers, sortKey, 'asc');

    // Update state
    setProcessedUsers(filteredUsers);
  }

  /* Handlers */
  const getUserDisplayName = (user) =>
    `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.email || user.username;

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

      setAlertContext({
        type: 'success',
        message: 'User successfully enabled',
      })

    }).catch(error => {
      console.error(error);
    });
  }

  const disableUserHandler = (user) => {
    dispatch(
      updateUser({ id: user.id, is_active: false })
    ).then(result => {
      if (result.error) {
        throw result;
      }

      setAlertContext({
        type: 'success',
        message: `User successfully disabled`,
        undoHandler: () => undoDisableUser(result, user.organizations)
      });

    }).catch(error => {
      console.error(error);
    });
  }

  const undoDisableUser = (action, organizations) => {
    dispatch(updateUser({
      id: action.payload.id,
      is_active: true,
      organizations
    }));
  }

  const removeOrgHandler = () => {
    dispatch(deleteOrganization(selectedOrg.id)).then((result) => {
      if (result.error) {
        throw result;
      }

      setAlertContext({
        type: 'success',
        message: `Organization successfully deleted`,
        undoHandler: () => undoRemoveOrgHandler(selectedOrg)
      });

      setSelectedOrg('All organizations');

    }).catch(error => {
      if (error.payload?.data?.error === 'has_users') {
        setAlertContext({
          message: 'Organization delete unsuccessful. Organization must be empty to be deleted.'
        });
      } else {
        console.error(error);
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
      setSelectedOrg(result.payload);
    });
  }

  /* Rendering */
  // Sub Components
  const columns = [
    'Name',
    'ID',
    'Email',
    'Organization',
    'Role',
    'Created',
    'Last Login'
  ]

  return (
    <div className='users-home'>
      <div className={'toolbar'}>
        <div className={'left'}>
          <RIDETextInput label={'Search:'} extraClasses={'extra-margin-right'} value={searchText} handler={searchHandler} maxLength={100} />

          <RIDEDropdown
            label={'Organization'}
            extraClasses={'extra-margin-right'}
            items={['All organizations', ...orgs]}
            handler={orgFilterHandler}
            value={selectedOrg} />

          <RIDEDropdown
            label={'Sort'}
            extraClasses={'extra-margin-right'}
            items={columns}
            handler={(column) => setSortKey(column)}
            value={'Name'} />
        </div>

        <div className={'right'}>
          <RIDEModal
            title={'Add RIDE organization'}
            confirmBtnText={'Add organization'}
            openButton={
              <div className={'toolbar-btn'}><FontAwesomeIcon icon={faPlus} /> <span>Add organization</span></div>
            }>

            <OrgForm areas={serviceAreas} />
          </RIDEModal>

          {selectedOrg && selectedOrg !== 'All organizations' &&
            <RIDEModal
              title={'Edit RIDE organization'}
              confirmBtnText={'Update organization'}
              openButton={
              <div className={'toolbar-btn'}><FontAwesomeIcon icon={faEdit} /> <span>Edit organization</span></div>
              }>

              <OrgForm initialOrg={selectedOrg} areas={serviceAreas} />
            </RIDEModal>
          }

          {selectedOrg && selectedOrg !== 'All organizations' &&
            <div
              className={'toolbar-btn'}
              tabIndex={0}
              onClick={() => removeOrgHandler()}
              onKeyDown={
                (keyEvent) => {
                  if (['Enter', 'NumpadEnter'].includes(keyEvent.key)) {
                    removeOrgHandler();
                  }
                }
              }>

              <FontAwesomeIcon icon={faTrashCan} /> <span>Delete organization</span>
            </div>
          }
        </div>
      </div>

      { status === 'pending' && <Spinner /> }

      { status === 'fulfilled' &&
        <div className={'users-table'}>
          {/* Header row */}
          <div className='header-row'>
            {columns.map((row, index) => (
              <div key={index} className='header'>
                {row}
                {sortKey == row &&
                  <FontAwesomeIcon icon={faArrowUpLong} className={'sort-icon ml-1'} />
                }
              </div>
            ))}
          </div>

          {/* Data columns */}
          <div className={'users-rows'}>
            {!!processedUsers.length && processedUsers.map((user) => (
              <div key={user.id} className='user-row'>
                <p>{`${user.first_name} ${user.last_name}`}</p>
                <p>{user.social_username || user.username}</p>
                <p>{user.email}</p>
                <p>{getUserOrganizationName(user)}</p>
                <p className='role'>{getUserRole(user)}</p>
                <p>{formatDate(user.date_joined)}</p>
                <p>{formatDate(user.last_login)}</p>

                <RIDEModal
                  title={'Edit RIDE User'}
                  confirmBtnText={'Update user'}
                  openButton={
                    <div className={'user-btn'}><FontAwesomeIcon icon={faEdit} /> <span>Edit</span></div>
                  }>

                  <EditUserForm user={user} orgs={orgs} areas={serviceAreas} />
                </RIDEModal>

                { user.is_active &&
                  <div
                    className={'user-btn'}
                    tabIndex={0}
                    onClick={() => disableUserHandler(user)}
                    onKeyDown={(keyEvent) => {
                      if (['Enter', 'NumpadEnter'].includes(keyEvent.key)) {
                        disableUserHandler(user);
                      }
                    }}>

                    <FontAwesomeIcon icon={faBan} /> <span>Disable</span>
                  </div>
                }

                <RIDEModal
                  title={'Edit RIDE User'}
                  confirmBtnText={'Update user'}
                  onClick={() => enableUserHandler(user)}
                  hide={user.is_active}
                  openButton={
                    <div className={'user-btn'}>
                      <FontAwesomeIcon icon={faCheck} /> <span>Enable</span>
                    </div>
                  }>

                  <EditUserForm user={user} orgs={orgs} areas={serviceAreas} />
                </RIDEModal>

              </div>
            ))}

            {!processedUsers.length &&
              <div className='empty-search'>No users found using current search and filters.</div>
            }
          </div>
        </div>
      }

      { status === 'error' && <div className='error'>
          <p>There was a problem retrieving the list of users: {err}</p>
          <p>Please refresh the page to try again.</p>
        </div>
      }
    </div>
  );
}
