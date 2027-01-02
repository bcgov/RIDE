// Internal imports
import { ENVIRONMENT } from '../../env.js';

// Styling
import './EnvBadge.scss';

// Names the environment on the logo, except in production. The parent places it
export default function EnvBadge() {
  /* Setup */
  const isLocal = /^(.+\.)?localhost$|^127\.0\.0\.1$/.test(globalThis.location.hostname);
  const name = isLocal ? 'local' : ENVIRONMENT;

  /* Rendering */
  if (!['local', 'dev', 'test', 'uat'].includes(name)) { return null; }

  // Main Component
  return <span className="env-badge">{name}</span>;
}
