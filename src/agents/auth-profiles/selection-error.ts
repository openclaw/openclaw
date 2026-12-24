import { FailoverError } from "../failover/error.js";

export class NoUsableProviderAuthSourceError extends Error {}

export function createSelectedAuthProfileUnavailableError(params: {
  profileId: string;
  provider: string;
  modelId?: string;
  authMode?: string;
}): FailoverError {
  const { profileId, provider, modelId, authMode } = params;
  const message = authMode
    ? `Sign in to ${profileId} again, or choose another account.`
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
