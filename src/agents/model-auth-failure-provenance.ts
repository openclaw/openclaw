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

/**
 * Describes which credential source was selected for a provider after a 401/403
 * failure, and notes when an environment variable is shadowed by a saved auth
 * profile. Secret-free: never reads or exposes credential values.
 */
export async function describeProviderAuthFailureProvenance(params: {
  provider: string;
  cfg?: OpenClawConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
  env?: NodeJS.ProcessEnv;
}): Promise<string | undefined> {
  const provider = normalizeProviderId(params.provider);
  if (!provider) {
    return undefined;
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
  const env = mergeConfigEnvVars(params.env ?? process.env, params.cfg);
  const envEvidence = resolveProviderEnvAuthEvidence(provider, env, { config: params.cfg });

  if (activeProfileId) {
    if (envEvidence) {
      const updateCmd = formatCliCommand(
        `openclaw models auth paste-api-key --provider ${provider} --profile-id ${activeProfileId}`,
        env,
      );
      return `auth source: profile ${activeProfileId}; note: ${envEvidence.source} is set but shadowed by this saved profile — update it with \`${updateCmd}\``;
    }
    return `auth source: profile ${activeProfileId}`;
  }
  if (envEvidence) {
    return `auth source: ${envEvidence.source}`;
  }
  return undefined;
}
