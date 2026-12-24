import { FailoverError } from "../failover/error.js";
import { resolveProviderDisplayName } from "../provider-display-name.js";

export class NoUsableProviderAuthSourceError extends Error {}

export function describeSignInAccount(profileId: string, provider: string): string {
  return profileId.startsWith(provider + ":") && /^[a-z0-9-]+:[a-z0-9_-]{1,32}$/iu.test(profileId)
    ? profileId
    : `your ${resolveProviderDisplayName(provider)} account`;
}

export function createSelectedAuthProfileUnavailableError(params: {
  profileId: string;
  provider: string;
  modelId?: string;
  authMode?: string;
}): FailoverError {
  const { profileId, provider, modelId, authMode } = params;
  const message = authMode
    ? `Sign in to ${describeSignInAccount(profileId, provider)} again, or choose another account.`
    : `Selected auth profile "${profileId}" is unavailable.`;
  return new FailoverError(message, {
    reason: "auth",
    code: "selected_auth_profile_unavailable",
    provider,
    model: modelId,
    profileId,
    authMode,
  });
}
