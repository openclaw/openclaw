import { FailoverError } from "../failover/error.js";

export class AuthProfileNotConfiguredError extends Error {
  constructor(profileId: string, provider: string) {
    super(`Auth profile "${profileId}" is not configured for ${provider}.`);
  }
}

/** Keeps missing explicit credentials actionable across model and auth preparation. */
export function createSelectedAuthProfileUnavailableError(params: {
  profileId: string;
  provider: string;
  modelId: string;
  cause?: AuthProfileNotConfiguredError;
}): FailoverError {
  return new FailoverError(`Selected auth profile "${params.profileId}" is unavailable.`, {
    cause: params.cause,
    reason: "auth",
    code: "selected_auth_profile_unavailable",
    provider: params.provider,
    model: params.modelId,
    profileId: params.profileId,
  });
}
