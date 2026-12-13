export const GATEWAY_OWNER_PROFILE_ID = "gateway-owner";
export const USER_PROFILE_ID_MAX_LENGTH = 128;

export const USER_PREFS_ENTRY_LIMIT = 32;
export const USER_PREFS_PROFILE_KEY_LIMIT = 128;
export const USER_PREFS_VALUE_BYTES = 4 * 1024;
export const GIT_COAUTHOR_PREFERENCE_KEY = "git.coauthor.enabled";
export const PR_ATTRIBUTION_PREFERENCE_KEY = "github.prAttribution.enabled";
export const PR_ATTRIBUTION_FOOTER = "🦞 Made with [OpenClaw](https://openclaw.ai)";

export function isGitCoauthorCreditEnabled(value: unknown): boolean {
  return value === undefined || value === true;
}
