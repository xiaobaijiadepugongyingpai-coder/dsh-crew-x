// @ts-check
// Shared hub_profile validation used by config-store, hub-launcher, MCP server, and Web UI client.

export const HUB_PROFILE_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
export const HUB_PROFILE_ERROR = 'hub_profile must be 1..64 characters matching [A-Za-z0-9_][A-Za-z0-9._-]* and must not contain ".."';

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidHubProfile(value) {
  return typeof value === 'string' && HUB_PROFILE_RE.test(value) && !value.includes('..');
}
