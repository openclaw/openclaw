import { isDeepStrictEqual } from "node:util";
import { normalizeProviderIdForAuth } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseSecretRef } from "../../config/types.secrets.js";
import { resolveOpenAICodexRecordingIdentity } from "../../plugin-sdk/provider-openai-chatgpt-auth.js";
import { secretRefKey } from "../../secrets/ref-contract.js";
import { resolveAuthProfileSecretOwnerId } from "../../secrets/runtime-auth-profile-owner.js";
import { findActiveDegradedSecretOwner } from "../../secrets/runtime-degraded-state.js";
import { swapSecretSentinelsInText } from "../../secrets/sentinel.js";
import { normalizeOptionalSecretInput } from "../../utils/normalize-secret-input.js";
import { resolveRuntimeAuthProfileAgentDir } from "./runtime-scope.js";
import {
  getRuntimeAuthProfileStoreSnapshotCore,
  readRuntimeAuthProfileCredential,
} from "./runtime-snapshots.js";
import { getSetupCredentialRuntimeProfile } from "./setup-access.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";

type SecretDefaults = NonNullable<OpenClawConfig["secrets"]>["defaults"];

function authProfileSecretRefKey(
  profile: AuthProfileCredential,
  defaults: SecretDefaults | undefined,
): string | undefined {
  const ref =
    profile.type === "api_key"
      ? (parseSecretRef(profile.keyRef, defaults) ?? parseSecretRef(profile.key, defaults))
      : profile.type === "token"
        ? (parseSecretRef(profile.tokenRef, defaults) ?? parseSecretRef(profile.token, defaults))
        : null;
  return ref ? secretRefKey(ref) : undefined;
}

export function resolvePublishedProfileCredential(
  storedProfile: AuthProfileCredential,
  profileId: string,
  agentDir: string | undefined,
  refDefaults: SecretDefaults,
) {
  const setupProfile = getSetupCredentialRuntimeProfile({
    agentDir,
    profileId,
    profile: storedProfile,
  });
  const runtimeProfile =
    setupProfile === undefined
      ? storedProfile.type === "api_key" || (agentDir && storedProfile.type === "token")
        ? readRuntimeAuthProfileCredential(agentDir, profileId)
        : getRuntimeAuthProfileStoreSnapshotCore(agentDir)?.profiles[profileId]
      : setupProfile;
  const inputRefKey = authProfileSecretRefKey(storedProfile, refDefaults);
  const runtimeRefKey = runtimeProfile
    ? authProfileSecretRefKey(runtimeProfile, refDefaults)
    : undefined;
  const published = Boolean(
    runtimeProfile &&
    (isDeepStrictEqual(runtimeProfile, storedProfile) ||
      (inputRefKey &&
        runtimeRefKey === inputRefKey &&
        runtimeProfile.type === storedProfile.type &&
        runtimeProfile.provider === storedProfile.provider)),
  );
  let cred = storedProfile;
  if (published && runtimeProfile?.type === "api_key" && storedProfile.type === "api_key") {
    const value = runtimeProfile.key;
    cred = { ...storedProfile, key: value };
  } else if (published && runtimeProfile?.type === "token" && storedProfile.type === "token") {
    const value = runtimeProfile.token;
    cred = { ...storedProfile, token: value };
  }
  const degraded =
    published && cred.type !== "oauth"
      ? findActiveDegradedSecretOwner(
          "account",
          resolveAuthProfileSecretOwnerId({ agentDir, profileId }),
        )
      : undefined;
  return {
    cred,
    runtimeProfile,
    setupProfile,
    published,
    refKey: authProfileSecretRefKey(cred, refDefaults),
    degraded,
  };
}

type RecordingProfiles = AuthProfileStore["profiles"];
const recordingProfileSources = new WeakMap<RecordingProfiles, RecordingProfiles>();

export function bindRecordingProfileScope(scoped: RecordingProfiles, source: RecordingProfiles) {
  recordingProfileSources.set(scoped, recordingProfileSources.get(source) ?? source);
}

export function releaseRecordingProfileScope(scoped: RecordingProfiles) {
  recordingProfileSources.delete(scoped);
}

export function sameRecordingApiKey(
  firstId: string,
  secondId: string,
  profiles: RecordingProfiles,
  defaults: SecretDefaults,
  agentDir?: string,
  resolvedApiKey?: string,
) {
  const first = profiles[firstId] ?? recordingProfileSources.get(profiles)?.[firstId];
  const second = profiles[secondId];
  if (
    first?.type !== "api_key" ||
    second?.type !== "api_key" ||
    normalizeProviderIdForAuth(first.provider) !== normalizeProviderIdForAuth(second.provider)
  ) {
    return false;
  }
  const left = authProfileSecretRefKey(first, defaults);
  const right = authProfileSecretRefKey(second, defaults);
  if (left && left === right) {
    return true;
  }
  const effectiveKey = (profile: typeof first, id: string, ref: string | undefined) => {
    if (!ref) {
      return normalizeOptionalSecretInput(profile.key);
    }
    const { published, degraded, cred } = resolvePublishedProfileCredential(
      profile,
      id,
      resolveRuntimeAuthProfileAgentDir(agentDir),
      defaults,
    );
    return published && !degraded && cred.type === "api_key" && !parseSecretRef(cred.key, defaults)
      ? normalizeOptionalSecretInput(cred.key)
      : undefined;
  };
  const key = effectiveKey(first, firstId, left);
  const selected = resolvedApiKey ? swapSecretSentinelsInText(resolvedApiKey) : undefined;
  if (selected?.unknown.length) {
    throw new Error("Could not verify the recording credential.");
  }
  return Boolean(
    key &&
    key === (normalizeOptionalSecretInput(selected?.text) ?? effectiveKey(second, secondId, right)),
  );
}

export function resolveRecordingAccountIdentity(params: {
  profile: AuthProfileCredential;
  profileId: string;
  config?: OpenClawConfig;
  agentDir?: string;
}) {
  const { profile, profileId, agentDir, config } = params;
  if (normalizeProviderIdForAuth(profile.provider) !== "openai") {
    return undefined;
  }
  if (profile.type !== "token") {
    return resolveOpenAICodexRecordingIdentity(profile);
  }
  const { cred, degraded, refKey, published } = resolvePublishedProfileCredential(
    profile,
    profileId,
    resolveRuntimeAuthProfileAgentDir(agentDir),
    config?.secrets?.defaults,
  );
  return degraded || (refKey && !published) ? undefined : resolveOpenAICodexRecordingIdentity(cred);
}

export function satisfiesRecordingAccount(params: {
  requirement: "chatgpt";
  profile: AuthProfileCredential;
  profileId: string;
  config?: OpenClawConfig;
  agentDir?: string;
}) {
  return params.requirement === "chatgpt" && Boolean(resolveRecordingAccountIdentity(params));
}
