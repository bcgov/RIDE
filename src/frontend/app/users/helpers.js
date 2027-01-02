const PROVIDER_NAMES = { idir: 'IDIR', bceid: 'BCeID' };

export function getUserDisplayName(user) {
  return `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.email || user.username;
}

// Username of the IDIR or BCeID; a local account has only its own
export function getUserId(user) {
  return user.social_username || user.username;
}

// 'IDIR', 'BCeID', or undefined for a local account
export function getProviderName(user) {
  return PROVIDER_NAMES[user.social_provider];
}
