import { FailoverError } from "../failover/error.js";

export class NoUsableProviderAuthSourceError extends Error {}

export function createSignInRequiredError(profileId: string, provider: string, model?: string) {
  const userMessage = `Sign in to ${profileId} again, or choose another account.`;
  return new FailoverError(userMessage, {
    reason: "auth",
    provider,
    model,
    profileId,
    userMessage,
  });
}

export function createSelectedAuthProfileUnavailableError(params: {
  profileId: string;
  provider: string;
  modelId: string;
}): FailoverError {
  return new FailoverError(`Selected auth profile "${params.profileId}" is unavailable.`, {
    reason: "auth",
    code: "selected_auth_profile_unavailable",
    provider: params.provider,
    model: params.modelId,
    profileId: params.profileId,
  });
}
