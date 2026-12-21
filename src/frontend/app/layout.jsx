// React
import { useEffect, useRef, useState } from 'react';

// Navigation
import { NavLink, Outlet, useSearchParams } from 'react-router';

// Redux
import { useDispatch } from 'react-redux';

import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faBug } from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import { AlertContext, AuthContext, DebuggingContext } from './contexts';
import { API_HOST, ENVIRONMENT, SHOW_DEBUG_CONTROL } from './env.js';
import { apiFetch, installActionTracking } from './shared/correlation.js';
import { setCallReporting } from './shared/externalCalls.js';
import Alert from "./components/shared/Alert";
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

  // Refs
  const isInitialAlertMount = useRef(true);
  const timeout = useRef();

  // States
  const [alertContext, setAlertContext] = useState();
  const [authContext, setAuthContext] = useState(getInitialAuthContext());
  const [debuggingIsOn, setDebuggingIsOn] = useState(getInitialDebuggingContext());

  globalThis.enableDebuging = () => setDebuggingIsOn(true);
  globalThis.disableDebuging = () => setDebuggingIsOn(false);

  // an id for each user action, sent with its API requests for the logs
  useEffect(() => installActionTracking(), []);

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
    if (isInitialAlertMount.current) {
      isInitialAlertMount.current = false;
      return;
    }

    if (alertContext) {
      // Clear existing close alert timers
      if (timeout.current) {
        clearTimeout(timeout.current);
      }

      // Set new close alert timer to reference
      timeout.current = setTimeout(() => {
        setAlertContext(null);
      }, 10000);
    }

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

      // not awaited: a request that fails outright is left to the page's
      // error reporting (shared/errorReporting.js)
      void apiFetch(`${API_HOST}/session`, {
        headers: { 'Accept': 'application/json' },
        credentials: "include",
      }).then((response) => response.json())
        .then((data) => {
          const ret = {
            loginStateKnown: true,
          };
          sessionStateKnown = true;
          setCallReporting(!!data.username);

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
          <>
            <NavLink to="/events/">Events</NavLink>

            { showUsersLink &&
              <NavLink to="/users/">Users</NavLink>
            }

            { showRoadConditionsLink &&
              <NavLink to="/segments/">Road Conditions</NavLink>
            }

            { showChainUpsLink &&
              <NavLink to="/chainups/">Chain-Ups</NavLink>
            }

            { showChainUpsLink && authContext.enable_map_setup &&
              <NavLink to="/mapsetup/">Map setup</NavLink>
            }
          </>
        }

        {(SHOW_DEBUG_CONTROL || debuggingIsOn) &&
          <div className='right debug-toggle'>
            <button
              className={debuggingIsOn ? 'debugging' : ''}
              aria-label={debuggingIsOn ? 'debug mode on' : 'debug mode off'}
              onClick={() => { localStorage.setItem('debugging', !debuggingIsOn); setDebuggingIsOn(!debuggingIsOn)}}
            ><FontAwesomeIcon icon={faBug} /></button>
          </div>
        }

        <UserNavigation authContext={authContext} />
      </header>

      <main>
        <DebuggingContext value={debuggingIsOn}>
          <AuthContext.Provider value={{authContext, setAuthContext}}>
            <AlertContext value={{alertContext, setAlertContext}}>
              <Outlet />

              <Alert />
            </AlertContext>
          </AuthContext.Provider>
        </DebuggingContext>
      </main>
    </>
  );
}