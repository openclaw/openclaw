import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";

export function buildAuthProfileId(params: {
  providerId: string;
  profileName?: string | null;
  profilePrefix?: string;
}): string {
  const profilePrefix = normalizeOptionalString(params.profilePrefix) ?? params.providerId;
  const profileName = normalizeOptionalString(params.profileName) ?? "default";
  return `${profilePrefix}:${profileName}`;
}

export function resolveDefaultTokenProfileId(provider: string): string {
  return `${normalizeProviderId(provider)}:manual`;
}

const AGENT_KEY_PROFILE_PATTERN =
  /:agent-key-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;

export function isAgentKeyProfileId(profileId: string): boolean {
  return AGENT_KEY_PROFILE_PATTERN.test(profileId);
}

const OPENROUTER_NAME = "OpenRouter";

function isOpenRouterSignIn(credential?: AuthProfileCredential) {
  return (
    credential?.type === "api_key" &&
    credential.provider === "openrouter" &&
    credential.metadata?.authFlow === "oauth-pkce"
  );
}

export function readCredentialDisplayName(
  credential?: AuthProfileCredential,
  configuredName?: string,
): string | undefined {
  const configured = normalizeOptionalString(configuredName);
  const name = configured ?? normalizeOptionalString(credential?.displayName);
  if (credential?.type !== "api_key" || !isOpenRouterSignIn(credential)) {
    return name;
  }
  // Older sign-ins saved the user ID as the name. A config copy can carry a previous user's ID.
  return name === `${OPENROUTER_NAME} ${credential.metadata?.userId ?? "OAuth"}` ||
    /^OpenRouter user_[\dA-Za-z]{27}$/u.test(configured ?? "")
    ? OPENROUTER_NAME
    : name;
}

export function resolveAuthProfileDisplayName(params: {
  cfg?: OpenClawConfig;
  store?: AuthProfileStore;
  profileId: string;
}): string | undefined {
  const profiles = params.store?.profiles ?? {};
  const nameOf = (id: string) =>
    readCredentialDisplayName(profiles[id], params.cfg?.auth?.profiles?.[id]?.displayName);
  const name = nameOf(params.profileId);
  if (name !== OPENROUTER_NAME || !isOpenRouterSignIn(profiles[params.profileId])) {
    return name;
  }
  // The store sorts accounts by generated ID. Number configured accounts first, in config order.
  const ids = [
    ...new Set([...Object.keys(params.cfg?.auth?.profiles ?? {}), ...Object.keys(profiles)]),
  ];
  // Sign-in copies the plain name into the config, so a configured "OpenRouter" is numbered too.
  const unnamed = ids.filter((id) => isOpenRouterSignIn(profiles[id]) && nameOf(id) === name);
  if (unnamed.length < 2) {
    return name;
  }
  const taken = new Set(ids.map(nameOf));
  const free = Array.from({ length: ids.length * 2 }, (_, index) => `${name} ${index + 1}`).filter(
    (label) => !taken.has(label),
  );
  return free[unnamed.indexOf(params.profileId)];
}

export function resolveAuthProfileMetadata(params: {
  cfg?: OpenClawConfig;
  store?: AuthProfileStore;
  profileId: string;
}): { displayName?: string; email?: string } {
  const configured = params.cfg?.auth?.profiles?.[params.profileId];
  const stored = params.store?.profiles[params.profileId];
  return {
    displayName: resolveAuthProfileDisplayName(params),
    email: normalizeOptionalString(configured?.email) ?? normalizeOptionalString(stored?.email),
  };
}
