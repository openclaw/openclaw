import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveMergedModelProviderConfig } from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveDefaultAgentDir } from "./agent-scope.js";
import {
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
  resolveAuthProfileOrder,
} from "./auth-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveProviderEnvAuthEvidence } from "./model-auth-env.js";

export type ObservedProviderAuthResolution = {
  provider: string;
  source: string;
  profileId?: string;
};

type ObservedAuthResolutionSlot = {
  latest?: ObservedProviderAuthResolution;
};

// Shared across bundled plugin chunks so resolveApiKeyForProviderCore and
// callers like media-generation see the same secret-free resolution observer.
const observedProviderAuthResolution = resolveGlobalSingleton(
  Symbol.for("openclaw.observedProviderAuthResolution"),
  () => new AsyncLocalStorage<ObservedAuthResolutionSlot>(),
);

/**
 * Runs a single provider attempt under a secret-free observer that records
 * the auth source/profileId actually resolved by `resolveApiKeyForProviderCore`.
 */
export async function withObservedProviderAuthResolution<T>(
  fn: () => Promise<T>,
  onError: (
    error: unknown,
    observed: ObservedProviderAuthResolution | undefined,
  ) => Promise<unknown>,
): Promise<T> {
  const slot: ObservedAuthResolutionSlot = {};
  return await observedProviderAuthResolution.run(slot, async () => {
    try {
      return await fn();
    } catch (error) {
      throw await onError(error, slot.latest);
    }
  });
}

/** Records only secret-free credential provenance (`provider`, `source`, `profileId`). */
export function recordObservedProviderAuthResolution(
  resolution: ObservedProviderAuthResolution,
): void {
  const slot = observedProviderAuthResolution.getStore();
  if (!slot) {
    return;
  }
  const provider = normalizeProviderId(resolution.provider);
  const source = resolution.source.trim();
  if (!provider || !source) {
    return;
  }
  const profileId =
    resolution.profileId?.trim() ||
    (source.startsWith("profile:") ? source.slice("profile:".length).trim() : undefined) ||
    undefined;
  slot.latest = { provider, source, ...(profileId ? { profileId } : {}) };
}

function mergeConfigEnvVars(
  env: NodeJS.ProcessEnv,
  cfg: OpenClawConfig | undefined,
): NodeJS.ProcessEnv {
  const vars = cfg?.env?.vars;
  if (!vars || typeof vars !== "object") {
    return env;
  }
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const [key, value] of Object.entries(vars)) {
    if (typeof value === "string" && value.trim() && !merged[key]?.trim()) {
      merged[key] = value;
    }
  }
  return merged;
}

function formatProfileAuthProvenance(params: {
  provider: string;
  profileId: string;
  env: NodeJS.ProcessEnv;
  envEvidence: { source: string } | null;
}): string {
  if (params.envEvidence) {
    const updateCmd = formatCliCommand(
      `openclaw models auth paste-api-key --provider ${params.provider} --profile-id ${params.profileId}`,
      params.env,
    );
    return `auth source: profile ${params.profileId}; note: ${params.envEvidence.source} is set but shadowed by this saved profile — update it with \`${updateCmd}\``;
  }
  return `auth source: profile ${params.profileId}`;
}

/**
 * Describes which credential source was selected for a provider after a 401/403
 * failure, and notes when an environment variable is shadowed by a saved auth
 * profile. Secret-free: never reads or exposes credential values.
 *
 * When `observedAuth` is provided from the auth owner (`resolveApiKeyForProviderCore`),
 * it is authoritative over read-only store reconstruction.
 */
export async function describeProviderAuthFailureProvenance(params: {
  provider: string;
  cfg?: OpenClawConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
  env?: NodeJS.ProcessEnv;
  observedAuth?: ObservedProviderAuthResolution;
}): Promise<string | undefined> {
  const provider = normalizeProviderId(params.provider);
  if (!provider) {
    return undefined;
  }
  const transportAuthOverride = resolveMergedModelProviderConfig(params.cfg, provider)?.request
    ?.auth;
  if (
    transportAuthOverride &&
    (transportAuthOverride.mode === "authorization-bearer" ||
      transportAuthOverride.mode === "header")
  ) {
    return `auth source: models.providers.${provider}.request.auth`;
  }
  const env = mergeConfigEnvVars(params.env ?? process.env, params.cfg);
  const envEvidence = resolveProviderEnvAuthEvidence(provider, env, { config: params.cfg });

  if (params.observedAuth && normalizeProviderId(params.observedAuth.provider) === provider) {
    if (params.observedAuth.profileId) {
      return formatProfileAuthProvenance({
        provider,
        profileId: params.observedAuth.profileId,
        env,
        envEvidence,
      });
    }
    return `auth source: ${params.observedAuth.source}`;
  }

  let store = params.authStore;
  if (!store) {
    const agentDir =
      params.agentDir?.trim() || (params.cfg ? resolveDefaultAgentDir(params.cfg) : undefined);
    try {
      store = await ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
    } catch {
      store = undefined;
    }
  }
  const activeProfileId = store
    ? resolveAuthProfileOrder({
        cfg: params.cfg,
        store,
        provider,
        readinessMode: "read-only",
      })[0]
    : undefined;

  if (activeProfileId) {
    return formatProfileAuthProvenance({
      provider,
      profileId: activeProfileId,
      env,
      envEvidence,
    });
  }
  if (envEvidence) {
    return `auth source: ${envEvidence.source}`;
  }
  return undefined;
}
