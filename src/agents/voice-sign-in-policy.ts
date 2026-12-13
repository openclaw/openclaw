import { listProfilesForProvider } from "./auth-profiles/profile-list.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveProviderModelAuthPolicy } from "./model-auth-policy.js";
import { profileTypeToAuthMode } from "./model-auth-provider-config.js";

export function signInNeedsApiKeyForVoice(store: AuthProfileStore, provider: string): boolean {
  return listProfilesForProvider(store, provider).some((profileId) => {
    const credential = store.profiles[profileId];
    if (!credential || credential.type === "api_key") {
      return false;
    }
    const policy = resolveProviderModelAuthPolicy({
      provider,
      mode: profileTypeToAuthMode(credential.type),
      authFlow: credential.type === "oauth" ? credential.authFlow : undefined,
      capability: "audio-transcription",
    });
    return !policy.compatible && policy.authRequirement === "api-key";
  });
}
