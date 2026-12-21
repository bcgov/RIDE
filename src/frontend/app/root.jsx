import { useEffect, useState } from 'react';
import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
} from "react-router";

import store from './store';
globalThis.store = store;
import { Provider } from 'react-redux';

import { refreshDms } from './slices';
import { installErrorReporting, reportError } from './shared/errorReporting.js';
import { installCallReporting } from './shared/externalCalls.js';

import "./tailwind.css";
import "./app.scss";

export function Layout({ children }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export function HydrateFallback() {
  return <p>Loading RIDE...</p>;
}

// only do client side
// DBC22-8073: RIDE's own lists load in layout.jsx once the session allows them
if (typeof window !== 'undefined') {
  installErrorReporting();  // first, to catch errors from the start
  installCallReporting();
  store.dispatch(refreshDms());
}

export default function App() {
  return (
    <Provider store={store}>
      <Outlet />
    </Provider>
  )
}

export function ErrorBoundary({ error }) {
  // a 404 or other route response isn't a fault in the code
  useEffect(() => {
    if (!isRouteErrorResponse(error)) {
      reportError('boundary', error);
    }
  }, [error]);

  let message = "Oops!";
  let details = "An unexpected error occurred.";
  let stack;

  if (isRouteErrorResponse(error)) {
    message = error.status === 404 ? "404" : "Error";
    details =
      error.status === 404
        ? "The requested page could not be found."
        : error.statusText || details;
  } else if (import.meta.env.DEV && error && error instanceof Error) {
    details = error.message;
    stack = error.stack;
  }

  return (
    <main className="pt-16 p-4 container mx-auto">
      <h1>{message}</h1>
      <p>{details}</p>
      {stack && (
        <pre className="w-full p-4 overflow-x-auto">
          <code>{stack}</code>
        </pre>
      )}
    </main>
  );
}
