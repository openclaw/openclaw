import { normalizeProviderIdForAuth } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isShellEnvAppliedKey } from "../infra/shell-env.js";
import { resolvePluginSetupProviderCore } from "../plugins/setup-registry.js";
import { resolveLocalProviderAuthEvidence } from "../secrets/provider-auth-evidence.js";
import type {
  ProviderAuthEvidence,
  ProviderEnvVarLookupParams,
} from "../secrets/provider-env-vars.js";
import { normalizeOptionalSecretInput } from "../utils/normalize-secret-input.js";
import { resolveProviderEnvAuthLookupMaps } from "./model-auth-env-vars.js";
import { GCP_VERTEX_CREDENTIALS_MARKER } from "./model-auth-markers.js";

export type EnvApiKeyResult = {
  apiKey: string;
  source: string;
};

type ProviderEnvAuthEvidence = {
  mode: "api-key" | "aws-sdk" | "oauth";
  source: string;
};

type ProviderDirectAuthPlanningEvidence =
  | ({ kind: "environment" } & ProviderEnvAuthEvidence)
  | {
      kind: "setup-provider";
      mode: "api-key";
      source: "setup provider";
    };

export type EnvApiKeyLookupOptions = {
  config?: OpenClawConfig;
  workspaceDir?: string;
  aliasMap?: Readonly<Record<string, string>>;
  candidateMap?: Readonly<Record<string, readonly string[]>>;
  authEvidenceMap?: Readonly<Record<string, readonly ProviderAuthEvidence[]>>;
  setupProviderFallbackRefs?: readonly string[];
  skipSetupProviderFallback?: boolean;
};

function prepareEnvAuthLookupMaps(
  env: NodeJS.ProcessEnv,
  options: EnvApiKeyLookupOptions & Pick<ProviderEnvVarLookupParams, "metadataSnapshot">,
  includeSetupProviderFallback = false,
) {
  const lookupMaps =
    !options.aliasMap ||
    !options.candidateMap ||
    !options.authEvidenceMap ||
    (includeSetupProviderFallback && !options.setupProviderFallbackRefs)
      ? resolveProviderEnvAuthLookupMaps({
          config: options.config,
          workspaceDir: options.workspaceDir,
          env,
          ...(includeSetupProviderFallback ? { metadataSnapshot: options.metadataSnapshot } : {}),
        })
      : undefined;
  return {
    aliasMap: options.aliasMap ?? lookupMaps?.aliasMap ?? {},
    candidateMap: options.candidateMap ?? lookupMaps?.envCandidateMap ?? {},
    authEvidenceMap: options.authEvidenceMap ?? lookupMaps?.authEvidenceMap ?? {},
    lookupMaps,
  };
}

function resolveProviderEnvOrLocalMatch(
  provider: string,
  env: NodeJS.ProcessEnv,
  options: EnvApiKeyLookupOptions,
) {
  const providerId = normalizeProviderIdForAuth(provider);
  const { aliasMap, candidateMap, authEvidenceMap } = prepareEnvAuthLookupMaps(env, options);
  const normalized = aliasMap[providerId] ?? providerId;
  const candidates = Object.hasOwn(candidateMap, normalized) ? candidateMap[normalized] : undefined;
  for (const envVar of candidates ?? []) {
    const apiKey = normalizeOptionalSecretInput(env[envVar]);
    if (apiKey) {
      const source = isShellEnvAppliedKey(envVar) ? `shell env: ${envVar}` : `env: ${envVar}`;
      return { normalized, candidates, envVar, apiKey, source };
    }
  }
  const evidence = Object.hasOwn(authEvidenceMap, normalized)
    ? authEvidenceMap[normalized]
    : undefined;
  const local = resolveLocalProviderAuthEvidence(evidence, env);
  return {
    normalized,
    candidates,
    apiKey: local?.credentialMarker,
    source: local?.source,
  };
}

export function resolveProviderEnvAuthEvidence(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
  options: EnvApiKeyLookupOptions = {},
): ProviderEnvAuthEvidence | null {
  const { normalized, envVar, source } = resolveProviderEnvOrLocalMatch(provider, env, options);
  if (!source) {
    return null;
  }
  const mode =
    normalized === "amazon-bedrock" && (!envVar || envVar.startsWith("AWS_"))
      ? "aws-sdk"
      : envVar?.includes("OAUTH_TOKEN")
        ? "oauth"
        : "api-key";
  return { mode, source };
}

export function resolveProviderDirectAuthPlanningEvidence(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
  options: EnvApiKeyLookupOptions & Pick<ProviderEnvVarLookupParams, "metadataSnapshot"> = {},
): ProviderDirectAuthPlanningEvidence | null {
  const { aliasMap, candidateMap, authEvidenceMap, lookupMaps } = prepareEnvAuthLookupMaps(
    env,
    options,
    true,
  );
  const concrete = resolveProviderEnvAuthEvidence(provider, env, {
    aliasMap,
    candidateMap,
    authEvidenceMap,
  });
  if (concrete) {
    return { kind: "environment", ...concrete };
  }

  const providerId = normalizeProviderIdForAuth(provider);
  const normalized = aliasMap[providerId] ?? providerId;
  const setupProviderFallbackRefs =
    options.setupProviderFallbackRefs ?? lookupMaps?.setupProviderFallbackRefs ?? [];
  return setupProviderFallbackRefs.some((ref) => normalizeProviderIdForAuth(ref) === normalized)
    ? { kind: "setup-provider", mode: "api-key", source: "setup provider" }
    : null;
}

export function resolveEnvApiKey(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
  options: EnvApiKeyLookupOptions = {},
): EnvApiKeyResult | null {
  const { normalized, candidates, apiKey, source } = resolveProviderEnvOrLocalMatch(
    provider,
    env,
    options,
  );
  if (apiKey && source) {
    return { apiKey, source };
  }
  if (candidates !== undefined || options.skipSetupProviderFallback === true) {
    return null;
  }

  const setupProvider = resolvePluginSetupProviderCore({
    provider: normalized,
    config: options.config,
    workspaceDir: options.workspaceDir,
    env,
  });
  const resolved = setupProvider?.resolveConfigApiKey?.({ provider: normalized, env });
  if (resolved?.trim()) {
    return {
      apiKey: resolved,
      source: resolved === GCP_VERTEX_CREDENTIALS_MARKER ? "gcloud adc" : "env",
    };
  }

  return null;
}
