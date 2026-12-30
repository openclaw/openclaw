import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveDefaultAgentDir } from "./agent-scope.js";
import {
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
  resolveAuthProfileOrder,
} from "./auth-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveProviderEnvAuthEvidence } from "./model-auth-env.js";
import type { ObservedProviderAuthResolution } from "./model-auth-failure-provenance-context.js";

export {
  recordObservedProviderAuthResolution,
  withObservedProviderAuthResolution,
  type ObservedProviderAuthResolution,
} from "./model-auth-failure-provenance-context.js";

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
