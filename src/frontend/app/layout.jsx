// React
import { useEffect, useState } from 'react';

// Navigation
import { NavLink, Outlet, useSearchParams } from 'react-router';

// Redux
import { useDispatch } from 'react-redux';

import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faBug } from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import { AlertContext, AuthContext, DebuggingContext } from './contexts';
import { API_HOST, ENVIRONMENT, SHOW_DEBUG_CONTROL } from './env.js';
import AdminNavigation from "./components/shared/AdminNavigation";
import Alert, { getAlertDuration } from "./components/shared/Alert";
import UserNavigation from "./components/shared/UserNavigation";

import Logo from './shared/icons/Logo.jsx';
import {
  refreshConditions,
  refreshDistricts,
  refreshDistrictBoundaries,
  refreshOrganizations,
  refreshRoutes,
  refreshSegments,
  refreshServiceAreas,
  refreshServiceAreaBoundaries,
  refreshTrafficImpacts,
} from './slices';

// Styling
import './layout.scss';

function getInitialDebuggingContext() {
  if (!SHOW_DEBUG_CONTROL) return false;

  return JSON.parse(localStorage.getItem('debugging')) || false;
}

let callingSession = false;
let sessionStateKnown = false;

function getEnv() {
  if (globalThis.location.host.startsWith('localhost')) {
    return <div className="lozenge">local</div>
  } else if (['dev', 'test', 'uat'].includes(ENVIRONMENT)) {
    return <div className="lozenge">{ENVIRONMENT}</div>
  }
}

export default function Layout() {
  /* Setup */
  // Routing
  const [searchParams, setSearchParams] = useSearchParams();

  // States
  const [alertContext, setAlertContext] = useState();
  const [hint, setHint] = useState(null);
  const [authContext, setAuthContext] = useState(getInitialAuthContext());
  const [debuggingIsOn, setDebuggingIsOn] = useState(getInitialDebuggingContext());

  globalThis.enableDebuging = () => setDebuggingIsOn(true);
  globalThis.disableDebuging = () => setDebuggingIsOn(false);

  // DBC22-8073: shared lists load once the session allows them: organization
  // names for any signed-in user, to ask to join one, the rest when verified
  const storeDispatch = useDispatch();
  const signedIn = !!authContext.username;
  const isVerified = !!authContext.is_verified;
  useEffect(() => {
    if (signedIn) { storeDispatch(refreshOrganizations()); }
  }, [signedIn, isVerified, storeDispatch]);  // again with every field once verified

  useEffect(() => {
    if (!isVerified) { return; }

    storeDispatch(refreshConditions());
    storeDispatch(refreshDistricts());
    storeDispatch(refreshRoutes());
    storeDispatch(refreshServiceAreas());
    storeDispatch(refreshSegments());
    storeDispatch(refreshTrafficImpacts());
    storeDispatch(refreshServiceAreaBoundaries());
    storeDispatch(refreshDistrictBoundaries());
  }, [isVerified, storeDispatch]);

  // Effects
  useEffect(() => {
    if (!alertContext) { return; }

    // Close the alert after its own time; a newer alert restarts the clock
    const timeout = setTimeout(() => {
      setAlertContext(null);
    }, getAlertDuration(alertContext));

    return () => clearTimeout(timeout);
  }, [alertContext]);

  useEffect(() => {
    if (searchParams.get('inactive')) {
      setAlertContext({
        message: 'Your account has been disabled. Please contact a RIDE administrator for access.'
      });

      // DBC22-7322: keep other params, e.g. ?event= links from notification emails
      searchParams.delete('inactive');
      setSearchParams(searchParams, { replace: true });
    }
  }, []);

  /* Helpers */
  function getInitialAuthContext() {
    if (!sessionStateKnown && !callingSession) {
      callingSession = true;

      fetch(`${API_HOST}/session`, {
        headers: { 'Accept': 'application/json' },
        credentials: "include",
      }).then((response) => response.json())
        .then((data) => {
          const ret = {
            loginStateKnown: true,
          };
          sessionStateKnown = true;

          if (data.username) {
            ret.username = data.username;
            ret.email = data.email;
            ret.is_superuser = data.is_superuser;
            ret.is_approver = data.is_approver;
            ret.is_verified = data.is_verified;
            ret.service_areas = Array.isArray(data.service_areas) ? data.service_areas : [];
            ret.request_organization = data.request_organization;
            ret.enable_map_setup = data.enable_map_setup;
          }
          setAuthContext((prior) => {
            if (ret.loginStateKnown != prior.loginStateKnown) { return ret; }
            if (ret.username != prior.username) { return ret; }
            if (ret.email != prior.email) { return ret; }
            if (ret.is_superuser != prior.is_superuser) { return ret; }
            if (ret.is_approver != prior.is_approver) { return ret; }
            if (ret.is_verified != prior.is_verified) { return ret; }
            if (ret.request_organization != prior.request_organization) { return ret; }
            if (ret.enable_map_setup != prior.enable_map_setup) { return ret; }
            if ((ret.service_areas || []).join(',') != (prior.service_areas || []).join(',')) { return ret; }
            return prior;
          });
        })
        .finally(() => {
          callingSession = false;
        });
    }

    return { loginStateKnown: false };
  }

  // DBC22-8073: request_organization is false once access is requested, so
  // use is_verified (in an organization, or a superuser) as the API does
  const has_organization = authContext.loginStateKnown && !!authContext.is_verified;
  const showUsersLink = has_organization && authContext.is_superuser;
  const showRoadConditionsLink = has_organization;
  const showChainUpsLink = has_organization && authContext.is_superuser;
  // the Avalanche page is for approvers, while chain-ups are for superusers only
  const showAvalancheLink = has_organization && authContext.is_approver;

  /* Rendering */
  // Main component
  return (
    <>
      <header className={`env-${ENVIRONMENT}`}>
        <NavLink to="/" className="logo">
          <Logo />
          { getEnv() }
        </NavLink>

        {authContext.username &&
          <nav className="main-nav" aria-label="Main">
            <NavLink to="/events/" data-label="Events">Events</NavLink>

            { showRoadConditionsLink &&
              <NavLink to="/segments/" data-label="Road conditions">Road conditions</NavLink>
            }

            { showChainUpsLink &&
              <NavLink to="/chainups/" data-label="Chain-ups">Chain-ups</NavLink>
            }

            { showAvalancheLink &&
              <NavLink to="/avalanche/" data-label="Avalanche">Avalanche</NavLink>
            }
          </nav>
        }

        <div className="header-actions">
          {(SHOW_DEBUG_CONTROL || debuggingIsOn) &&
            <div className='debug-toggle'>
              <button
                className={debuggingIsOn ? 'debugging' : ''}
                aria-label={debuggingIsOn ? 'debug mode on' : 'debug mode off'}
                onClick={() => { localStorage.setItem('debugging', !debuggingIsOn); setDebuggingIsOn(!debuggingIsOn)}}
              ><FontAwesomeIcon icon={faBug} /></button>
            </div>
          }

          <AdminNavigation
            showUsers={showUsersLink}
            showMapSettings={showChainUpsLink && authContext.enable_map_setup}
          />

          <UserNavigation authContext={authContext} />
        </div>
      </header>

      <main>
        <DebuggingContext value={debuggingIsOn}>
          <AuthContext.Provider value={{authContext, setAuthContext}}>
            <AlertContext value={{alertContext, setAlertContext, hint, setHint}}>
              <Outlet />

              <Alert />
            </AlertContext>
          </AuthContext.Provider>
        </DebuggingContext>
      </main>
    </>
  );
}