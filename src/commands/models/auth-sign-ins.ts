import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { logConfigUpdated } from "../../config/logging.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { applyAuthProfileConfig } from "../../plugins/provider-auth-helpers.js";
import type { RuntimeEnv } from "../../runtime.js";
import { updateConfig } from "./shared.js";

type SavedSignIn = {
  profileId: string;
  credential: {
    provider: string;
    type: "api_key" | "oauth" | "token";
    email?: string;
    displayName?: string;
    metadata?: { nativeRuntime?: string };
  };
};

/** Automatic selection reads configured profiles before stored-only ones (auth-profiles/order.ts). */
function isShadowedByConfiguredProfiles(config: OpenClawConfig, signIn: SavedSignIn): boolean {
  if (
    signIn.credential.type === "api_key" &&
    signIn.credential.metadata?.nativeRuntime === signIn.credential.provider
  ) {
    return false;
  }
  const configured = config.auth?.profiles ?? {};
  if (configured[signIn.profileId]) {
    return false;
  }
  // Match providers the way selection does, through auth aliases.
  const authProvider = (provider: string) =>
    resolveProviderIdForAuth(provider, { config, storedCredential: true });
  const provider = authProvider(signIn.credential.provider);
  return Object.values(configured).some((profile) => authProvider(profile.provider) === provider);
}

export function hasShadowedSignIn(config: OpenClawConfig, signIns: readonly SavedSignIn[]) {
  return signIns.some((signIn) => isShadowedByConfiguredProfiles(config, signIn));
}

/**
 * Lists each saved sign-in that configured profiles would shadow, so it stays selectable.
 * Only `auth.profiles` changes: the auth order stays the user's.
 */
export function listShadowedSignIns(
  config: OpenClawConfig,
  signIns: readonly SavedSignIn[],
): OpenClawConfig {
  return signIns.reduce(
    (next, signIn) =>
      isShadowedByConfiguredProfiles(next, signIn)
        ? applyAuthProfileConfig(next, {
            profileId: signIn.profileId,
            provider: signIn.credential.provider,
            mode: signIn.credential.type,
            ...(signIn.credential.email ? { email: signIn.credential.email } : {}),
            ...(signIn.credential.displayName
              ? { displayName: signIn.credential.displayName }
              : {}),
          })
        : next,
    config,
  );
}

/** A credential import saves only the credential; list it the same way as a sign-in. */
export async function listImportedSignIn(
  config: OpenClawConfig,
  imported: {
    profileId: string;
    provider: string;
    mode: SavedSignIn["credential"]["type"];
    configUpdated: boolean;
  },
  params: { assertCurrent?: () => void; runtime: RuntimeEnv },
): Promise<void> {
  const signIns = [
    {
      profileId: imported.profileId,
      credential: { provider: imported.provider, type: imported.mode },
    },
  ];
  const shadowed = hasShadowedSignIn(config, signIns);
  if (shadowed) {
    await updateConfig((cfg) => listShadowedSignIns(cfg, signIns), undefined, params.assertCurrent);
  }
  if (shadowed || imported.configUpdated) {
    logConfigUpdated(params.runtime);
  }
}
