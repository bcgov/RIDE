// React
import { useContext, useEffect, useRef, useState } from 'react';

// Navigation
import { useNavigate, useSearchParams } from 'react-router';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faXmark } from '@fortawesome/pro-regular-svg-icons';
import { faOctagonExclamation } from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import { ALLOW_LOCAL_ACCOUNTS, API_HOST, DEBUG } from '../env.js';
import { AuthContext } from '../contexts';
import Button from '../components/shared/Button';
import EnvBadge from '../components/shared/EnvBadge';
import Logo from '../shared/icons/Logo.jsx';
import { getCookie, takeReturnPath } from "../shared/helpers";
import { handleFormSubmit } from "../shared/handlers";

// Styling
import './home.scss';

export function meta() {
  return [
    { title: "RIDE - Route Information and Data Entry" },
  ];
}

export default function Home() {
  /* Setup */
  // Navigation
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // Refs
  const firstSignInRef = useRef();

  // States
  // The API sends disabled accounts back here with ?inactive=true
  const [showDisabled, setShowDisabled] = useState(searchParams.has('inactive'));

  /* Hooks */
  // Context
  const { authContext } = useContext(AuthContext);

  // Effects
  useEffect(() => {
    if (!searchParams.has('inactive')) { return; }

    // DBC22-7322: keep other params, e.g. ?event= links from notification emails
    searchParams.delete('inactive');
    setSearchParams(searchParams, { replace: true });
  }, []);

  useEffect(() => {
    if (!authContext) { return; }

    if (authContext.loginStateKnown && authContext.username) {
      // Redirect to the page the user was sent here from, or the events page, if logged in
      navigate(takeReturnPath() || '/events/', { replace: true });
    }
  }, [authContext]);

  /* Handlers */
  const dismissDisabled = () => {
    setShowDisabled(false);
    firstSignInRef.current?.focus();
  };

  /* Rendering */
  // Sub components
  const renderSignIn = (path, label, buttonProps) => (
    <form
      method='post'
      action={`${API_HOST}/accounts/${path}`}
      onSubmit={handleFormSubmit}>

      <input type='hidden' name='csrfmiddlewaretoken' value={getCookie('csrftoken')} />
      <input type='hidden' name='next' value={globalThis.location.href} />
      <Button type='submit' size='large' {...buttonProps}>{label}</Button>
    </form>
  );

  // Main component
  return authContext.loginStateKnown && !authContext.username && (
    <div className="homepage">
      <div className="homepage-logo">
        <Logo />
        <EnvBadge />
      </div>

      <div className="homepage-card">
        {showDisabled &&
          <div className="disabled-banner" role="alert">
            <span className="disabled-banner-icon">
              <FontAwesomeIcon icon={faOctagonExclamation} aria-hidden="true" />
            </span>

            <div className="disabled-banner-text">
              <p><b>Your account has been disabled</b></p>
              <p>Please contact <a href="mailto:ride.support@gov.bc.ca">ride.support@gov.bc.ca</a> for access.</p>
            </div>

            <button
              type="button"
              className="disabled-banner-dismiss"
              aria-label="Dismiss"
              onClick={dismissDisabled}>
              <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
            </button>
          </div>
        }

        <h1>Welcome to RIDE</h1>
        <p className="access">
          To get access, you must have a BC Government IDIR or a <a href="https://www.bceid.ca/">BCeID</a> and
          request access by contacting <a href="mailto:ride.support@gov.bc.ca">ride.support@gov.bc.ca</a>.
        </p>

        <p className="existing">Existing RIDE users can login using IDIR or BCeID.</p>
        <div className="sign-in">
          {renderSignIn('oidc/bceid/login/', 'Sign in with BCeID', { buttonRef: firstSignInRef })}
          {renderSignIn('oidc/idir/login/', 'Sign in with IDIR', { variant: 'secondary' })}
          {DEBUG && ALLOW_LOCAL_ACCOUNTS &&
            <Button
              href={`${API_HOST}/accounts/login/?next=${encodeURIComponent(globalThis.location.href)}`}
              size='large'
              variant='secondary'>
              Dev Sign-in with Django
            </Button>
          }
        </div>

        <div className="help">
          <h2>Need help?</h2>

          <h3>IDIR users</h3>
          <p>
            MFA registered users can use the <a href="https://aka.ms/sspr/">Self Service Password Reset</a>.
            <br />
            Otherwise, for further assistance, contact <a href="tel:+12503877000">250-387-7000</a> or <a href="mailto:77000@gov.bc.ca">77000@gov.bc.ca</a>.
          </p>

          <h3>BCeID users</h3>
          <p>
            If you need help with your BCeID account, please contact the <a href="https://www.bceid.ca/aboutbceid/contact_us.aspx">BCeID Help Desk</a>.
          </p>
        </div>
      </div>
    </div>
  );
}
