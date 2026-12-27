// React
import { useEffect, useRef, useState } from 'react';

// Navigation
import { NavLink, Outlet, useLocation } from 'react-router';

// Redux
import { useDispatch } from 'react-redux';

// Internal imports
import { AlertContext, AuthContext, DebuggingContext } from './contexts';
import { API_HOST, ENVIRONMENT, SHOW_DEBUG_CONTROL } from './env.js';
import AdminNavigation from "./components/shared/AdminNavigation";
import Alert, { getAlertDuration } from "./components/shared/Alert";
import EnvBadge from "./components/shared/EnvBadge";
import MainNavigation from "./components/shared/MainNavigation";
// import ReportBugButton from "./components/shared/ReportBugButton";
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

function getInitialDebuggingContext() {
  if (!SHOW_DEBUG_CONTROL) return false;

  return JSON.parse(localStorage.getItem('debugging')) || false;
}

let callingSession = false;
let sessionStateKnown = false;

export default function Layout() {
  /* Setup */
  // Routing
  const { pathname } = useLocation();

  // Refs
  const mainRef = useRef();
  const shownPathRef = useRef(pathname);

  // States
  const [alertContext, setAlertContext] = useState();
  const [heldAlert, setHeldAlert] = useState(null);  // stays up while the focus is in it
  const [hint, setHint] = useState(null);  // an instruction that stays up, with no time of its own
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
    if (!alertContext || heldAlert === alertContext) { return; }

    // Close the alert after its own time; a newer alert, or leaving one
    // that had the focus, restarts the clock
    const timeout = setTimeout(() => {
      setAlertContext(null);
    }, getAlertDuration(alertContext));

    return () => clearTimeout(timeout);
  }, [alertContext, heldAlert]);

  // Moving to another page starts the keyboard and screen readers at its heading,
  // unless the page has already put the focus in one of its own fields
  useEffect(() => {
    if (pathname === shownPathRef.current) { return; }
    shownPathRef.current = pathname;

    const focusHeading = () => {
      const heading = mainRef.current?.querySelector('h1');
      if (!heading || mainRef.current.contains(document.activeElement)) { return; }

      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    };

    // A header menu gives the focus back to its button two frames after a click
    let frame;
    const wait = (frames) => {
      frame = requestAnimationFrame(() => (frames ? wait(frames - 1) : focusHeading()));
    };
    wait(2);

    return () => cancelAnimationFrame(frame);
  }, [pathname]);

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
  // For approvers, while chain-ups are for superusers only
  const showAvalancheLink = has_organization && authContext.is_approver;

  // The links in the header
  const pages = [
    { to: '/events/', label: 'Events' },
    showRoadConditionsLink && { to: '/segments/', label: 'Road conditions' },
    showChainUpsLink && { to: '/chainups/', label: 'Chain-ups' },
    showAvalancheLink && { to: '/avalanche/', label: 'Avalanche' },
  ].filter(Boolean);

  // The sign-in page has its own logo and no header
  const isSignInPage = pathname === '/' && authContext.loginStateKnown && !authContext.username;

  // Debug mode is for superusers, as is the Admin menu, but anyone who has it on can turn it off.
  // It can be switched on any page, and adds debugging tools to the maps
  const showDebug = !!authContext.username
    && (debuggingIsOn || (SHOW_DEBUG_CONTROL && !!authContext.is_superuser));

  /* Rendering */
  // Main component
  return (
    <>
      { !isSignInPage && <header className={`env-${ENVIRONMENT}`}>
        <NavLink to="/" className="logo">
          <Logo />
          <EnvBadge />
        </NavLink>

        {authContext.username &&
          <MainNavigation links={pages} />
        }

        <div className="header-actions">
          {/* Report bug: commented out until what it opens has a wireframe */}
          {/* {authContext.username && <ReportBugButton />} */}

          <AdminNavigation
            showUsers={showUsersLink}
            showMapSettings={showChainUpsLink && authContext.enable_map_setup}
            showDebug={showDebug}
            debuggingIsOn={debuggingIsOn}
            setDebuggingIsOn={(isOn) => {
              localStorage.setItem('debugging', isOn);
              setDebuggingIsOn(isOn);
            }}
          />

          <UserNavigation authContext={authContext} />
        </div>
      </header> }

      <main ref={mainRef}>
        <DebuggingContext value={debuggingIsOn}>
          <AuthContext.Provider value={{authContext, setAuthContext}}>
            <AlertContext value={{alertContext, setAlertContext, hint, setHint, heldAlert, setHeldAlert}}>
              <Outlet />

              <Alert showHint />
            </AlertContext>
          </AuthContext.Provider>
        </DebuggingContext>
      </main>
    </>
  );
}