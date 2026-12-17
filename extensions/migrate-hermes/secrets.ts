import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "openclaw/plugin-sdk/agent-runtime";
import { AuthStorage } from "openclaw/plugin-sdk/agent-sessions";
import {
  markMigrationItemConflict,
  markMigrationItemError,
  markMigrationItemSkipped,
} from "openclaw/plugin-sdk/migration";
import {
  readMigrationJsonObject,
  sanitizeMigrationName as sanitizeName,
  type PlannedMigrationTargets,
} from "openclaw/plugin-sdk/migration-runtime";
import type { MigrationItem, MigrationProviderContext } from "openclaw/plugin-sdk/plugin-entry";
import { updateAuthProfileStoreWithLock } from "openclaw/plugin-sdk/provider-auth";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  applyAuthProfileConfigWithConflictCheck,
  hasAuthProfileConfigConflict,
  hasCurrentAuthProfileConfigConflict,
  type HermesAuthProfileConfig,
} from "./auth-config.js";
import { collectHermesProviderSecretBindings } from "./config-providers.js";
import { parseEnv, readUtf8Text } from "./helpers.js";
import {
  createHermesSecretItem,
  HERMES_REASON_AUTH_PROFILE_EXISTS,
  HERMES_REASON_AUTH_PROFILE_WRITE_FAILED,
  HERMES_REASON_MISSING_SECRET_METADATA,
  HERMES_REASON_SECRET_NO_LONGER_PRESENT,
  readHermesSecretDetails,
} from "./items.js";
import { normalizeHermesProviderId } from "./model.js";
import type { HermesSource } from "./source.js";

type SecretCredentialMode = "api_key" | "token";

const readJsonObject = (filePath: string | undefined) =>
  readMigrationJsonObject(filePath, { strictRead: true });

type SecretMapping = {
  envVar: string;
  provider: string;
  profileId: string;
  mode?: SecretCredentialMode;
};

const SECRET_MAPPINGS: readonly SecretMapping[] = [
  ...(
    [
      ["OPENAI_API_KEY", "openai"],
      ["ANTHROPIC_API_KEY", "anthropic"],
      ["OPENROUTER_API_KEY", "openrouter"],
      ["GOOGLE_API_KEY", "google"],
      ["GEMINI_API_KEY", "google"],
      ["GROQ_API_KEY", "groq"],
      ["XAI_API_KEY", "xai"],
      ["MISTRAL_API_KEY", "mistral"],
      ["DEEPSEEK_API_KEY", "deepseek"],
      ["ZAI_API_KEY", "zai"],
      ["Z_AI_API_KEY", "zai"],
      ["GLM_API_KEY", "zai"],
      ["KIMI_API_KEY", "kimi"],
      ["KIMICODE_API_KEY", "kimi"],
      ["KIMI_CODING_API_KEY", "kimi"],
      ["MOONSHOT_API_KEY", "moonshot"],
      ["KIMI_CN_API_KEY", "moonshot"],
      ["MINIMAX_API_KEY", "minimax"],
      ["MINIMAX_CN_API_KEY", "minimax"],
      ["MINIMAX_CODING_API_KEY", "minimax"],
      ["DASHSCOPE_API_KEY", "qwen"],
      ["QWEN_API_KEY", "qwen"],
      ["MODELSTUDIO_API_KEY", "qwen"],
      ["KILOCODE_API_KEY", "kilocode"],
      ["AI_GATEWAY_API_KEY", "vercel-ai-gateway"],
      ["HF_TOKEN", "huggingface"],
      ["HUGGINGFACE_HUB_TOKEN", "huggingface"],
      ["TOGETHER_API_KEY", "together"],
      ["FIREWORKS_API_KEY", "fireworks"],
      ["DEEPINFRA_API_KEY", "deepinfra"],
      ["CEREBRAS_API_KEY", "cerebras"],
      ["NVIDIA_API_KEY", "nvidia"],
      ["VENICE_API_KEY", "venice"],
      ["XIAOMI_API_KEY", "xiaomi"],
      ["ALIBABA_API_KEY", "qwen"],
      ["ALIBABA_CODING_PLAN_API_KEY", "qwen"],
      ["ARCEEAI_API_KEY", "arcee"],
      ["CHUTES_API_KEY", "chutes"],
      ["CLOUDFLARE_AI_GATEWAY_API_KEY", "cloudflare-ai-gateway"],
      ["QIANFAN_API_KEY", "qianfan"],
      ["OPENCODE_API_KEY", "opencode"],
      ["OPENCODE_API_KEY", "opencode-go"],
      ["OPENCODE_ZEN_API_KEY", "opencode"],
      ["OPENCODE_ZEN_API_KEY", "opencode-go"],
      ["OPENCODE_GO_API_KEY", "opencode-go"],
    ] as const
  ).map(([envVar, provider]) => ({
    envVar,
    provider,
    profileId: `${provider}:hermes-import`,
  })),
  {
    envVar: "COPILOT_GITHUB_TOKEN",
    provider: "github-copilot",
    profileId: "github-copilot:github",
    mode: "token",
  },
];

type SecretCandidate = {
  id: string;
  source?: string;
  envVar?: string;
  provider: string;
  profileId: string;
  mode: SecretCredentialMode;
  sourceKind?: "hermes-auth-json" | "hermes-env" | "opencode-auth-json";
  sourceProvider?: string;
  sourceCredentialId?: string;
  secretField?: string;
};

function secretAuthProfileConfig(details: {
  provider: string;
  profileId: string;
  mode?: SecretCredentialMode;
}): HermesAuthProfileConfig {
  return {
    profileId: details.profileId,
    provider: details.provider,
    mode: details.mode ?? "api_key",
    displayName: "Hermes import",
  };
}

async function buildOpenCodeSecretCandidates(
  authPath: string | undefined,
): Promise<SecretCandidate[]> {
  if (!authPath) {
    return [];
  }
  const auth = await readJsonObject(authPath);
  const candidates: SecretCandidate[] = [];
  for (const [provider, secretField, mode, profileId] of [
    ["opencode", "key", "api_key", "opencode:hermes-import"],
    ["opencode-go", "key", "api_key", "opencode-go:hermes-import"],
    ["github-copilot", "refresh", "token", "github-copilot:github"],
  ] as const) {
    const entry = auth[provider];
    if (!isRecord(entry) || !normalizeOptionalString(entry[secretField])) {
      continue;
    }
    if (provider === "github-copilot" && normalizeOptionalString(entry.enterpriseUrl)) {
      continue;
    }
    candidates.push({
      id: `secret:${provider}:opencode-auth-json`,
      source: authPath,
      provider,
      profileId,
      mode,
      sourceKind: "opencode-auth-json",
      sourceProvider: provider,
      secretField,
    });
  }
  return candidates;
}

async function buildHermesPoolSecretCandidates(
  authPath: string | undefined,
  globalAuthPath: string | undefined,
): Promise<SecretCandidate[]> {
  if (!authPath && !globalAuthPath) {
    return [];
  }
  const auth = await readJsonObject(authPath);
  const globalAuth = await readJsonObject(globalAuthPath);
  const pool = isRecord(auth.credential_pool) ? auth.credential_pool : {};
  const globalPool = isRecord(globalAuth.credential_pool) ? globalAuth.credential_pool : {};
  const candidates: SecretCandidate[] = [];
  const sourceProviders = new Set([...Object.keys(pool), ...Object.keys(globalPool)]);
  for (const sourceProvider of [...sourceProviders].toSorted()) {
    const profileEntries = Array.isArray(pool[sourceProvider]) ? pool[sourceProvider] : [];
    const globalEntries = Array.isArray(globalPool[sourceProvider])
      ? globalPool[sourceProvider]
      : [];
    const rawEntries = profileEntries.length > 0 ? profileEntries : globalEntries;
    const sourcePath = profileEntries.length > 0 ? authPath : globalAuthPath;
    if (sourceProvider === "openai-codex" || !sourcePath) {
      continue;
    }
    for (const rawEntry of rawEntries) {
      if (!isRecord(rawEntry)) {
        continue;
      }
      const sourceCredentialId = normalizeOptionalString(rawEntry.id);
      const authType = normalizeOptionalString(rawEntry.auth_type);
      const source = normalizeOptionalString(rawEntry.source);
      if (
        !sourceCredentialId ||
        authType !== "api_key" ||
        source !== "manual" ||
        !normalizeOptionalString(rawEntry.access_token)
      ) {
        continue;
      }
      const provider = normalizeHermesProviderId(sourceProvider);
      const profileSuffix = sanitizeName(sourceCredentialId);
      if (!provider || !profileSuffix) {
        continue;
      }
      candidates.push({
        id: `secret:${provider}:hermes-auth-json:${profileSuffix}`,
        source: sourcePath,
        provider,
        profileId: `${provider}:hermes-${profileSuffix}`,
        mode: "api_key",
        sourceKind: "hermes-auth-json",
        sourceProvider,
        sourceCredentialId,
        secretField: "access_token",
      });
    }
  }
  return candidates;
}

export async function buildSecretItems(params: {
  config: Record<string, unknown>;
  ctx: MigrationProviderContext;
  source: HermesSource;
  targets: PlannedMigrationTargets;
}): Promise<MigrationItem[]> {
  const env = parseEnv(await readUtf8Text(params.source.envPath));
  const configuredBindings = collectHermesProviderSecretBindings(params.config, env);
  const claimedEnvVars = new Set(configuredBindings.map((binding) => binding.envVar));
  const mappings: SecretMapping[] = [
    ...configuredBindings.map((binding) =>
      Object.assign({}, binding, { profileId: `${binding.provider}:hermes-import` }),
    ),
    ...SECRET_MAPPINGS.filter((mapping) => !claimedEnvVars.has(mapping.envVar)),
  ];
  const envCandidates: SecretCandidate[] = mappings.flatMap((mapping) => {
    const value = env[mapping.envVar]?.trim();
    if (!value) {
      return [];
    }
    const provider =
      !claimedEnvVars.has(mapping.envVar) &&
      (mapping.envVar === "KIMI_API_KEY" || mapping.envVar === "KIMI_CODING_API_KEY")
        ? value.startsWith("sk-kimi-")
          ? "kimi"
          : "moonshot"
        : mapping.provider;
    return [
      {
        id: `secret:${provider}`,
        source: params.source.envPath,
        envVar: mapping.envVar,
        provider,
        profileId: provider === mapping.provider ? mapping.profileId : `${provider}:hermes-import`,
        mode: mapping.mode ?? "api_key",
      },
    ];
  });
  const candidates = [
    ...envCandidates,
    ...(await buildHermesPoolSecretCandidates(
      params.source.authPath,
      params.source.globalAuthPath,
    )),
    ...(await buildOpenCodeSecretCandidates(params.source.opencodeAuthPath)),
  ];
  if (candidates.length === 0) {
    return [];
  }
  const [store, authStorePath] = await Promise.all([
    loadAuthProfileStoreWithoutExternalProfilesAsync(params.targets.agentDir),
    AuthStorage.resolvePathForDisplayAsync(params.targets.agentDir),
  ]);
  const seenProfiles = new Set<string>();
  const items: MigrationItem[] = [];
  for (const candidate of candidates) {
    if (seenProfiles.has(candidate.profileId)) {
      continue;
    }
    seenProfiles.add(candidate.profileId);
    const existsAlready = Boolean(store.profiles[candidate.profileId]);
    const configConflict = hasAuthProfileConfigConflict(
      params.ctx.config,
      secretAuthProfileConfig(candidate),
      Boolean(params.ctx.overwrite),
    );
    items.push(
      createHermesSecretItem({
        id: candidate.id,
        source: candidate.source,
        target: `${authStorePath}#${candidate.profileId}`,
        includeSecrets: params.ctx.includeSecrets,
        existsAlready: (existsAlready && !params.ctx.overwrite) || configConflict,
        details: {
          ...(candidate.envVar ? { envVar: candidate.envVar } : {}),
          provider: candidate.provider,
          profileId: candidate.profileId,
          ...(candidate.mode === "token" ? { mode: candidate.mode } : {}),
          ...(candidate.sourceKind ? { sourceKind: candidate.sourceKind } : {}),
          ...(candidate.sourceProvider ? { sourceProvider: candidate.sourceProvider } : {}),
          ...(candidate.sourceCredentialId
            ? { sourceCredentialId: candidate.sourceCredentialId }
            : {}),
          ...(candidate.secretField ? { secretField: candidate.secretField } : {}),
        },
      }),
    );
  }
  return items;
}

export async function applySecretItem(
  ctx: MigrationProviderContext,
  item: MigrationItem,
  targets: PlannedMigrationTargets,
): Promise<MigrationItem> {
  if (item.status !== "planned") {
    return item;
  }
  const details = readHermesSecretDetails(item);
  const source = item.source;
  if (!details || !source) {
    return markMigrationItemError(item, HERMES_REASON_MISSING_SECRET_METADATA);
  }
  const readSecretCandidateValue = async (): Promise<string | undefined> => {
    if (details.sourceKind === "opencode-auth-json") {
      const auth = await readJsonObject(source);
      const sourceProvider = details.sourceProvider;
      const secretField = details.secretField;
      if (!sourceProvider || !secretField) {
        return undefined;
      }
      const provider = isRecord(auth[sourceProvider]) ? auth[sourceProvider] : {};
      return normalizeOptionalString(provider[secretField]);
    }
    if (details.sourceKind === "hermes-auth-json") {
      const auth = await readJsonObject(source);
      const pool = isRecord(auth.credential_pool) ? auth.credential_pool : {};
      const entries = details.sourceProvider ? pool[details.sourceProvider] : undefined;
      if (!Array.isArray(entries) || !details.sourceCredentialId) {
        return undefined;
      }
      const entry = entries.find(
        (candidate) => isRecord(candidate) && candidate.id === details.sourceCredentialId,
      );
      return isRecord(entry) ? normalizeOptionalString(entry.access_token) : undefined;
    }
    if (!details.envVar) {
      return undefined;
    }
    const env = parseEnv(await readUtf8Text(source));
    return env[details.envVar]?.trim() || undefined;
  };
  const key = await readSecretCandidateValue();
  if (!key) {
    return markMigrationItemSkipped(item, HERMES_REASON_SECRET_NO_LONGER_PRESENT);
  }
  const configProfile = secretAuthProfileConfig(details);
  if (hasCurrentAuthProfileConfigConflict(ctx, configProfile)) {
    return markMigrationItemConflict(item, HERMES_REASON_AUTH_PROFILE_EXISTS);
  }
  let conflicted = false;
  let wrote = false;
  const store = await updateAuthProfileStoreWithLock({
    agentDir: targets.agentDir,
    stateDir: ctx.stateDir,
    updater: (freshStore) => {
      if (!ctx.overwrite && freshStore.profiles[details.profileId]) {
        conflicted = true;
        return false;
      }
      freshStore.profiles[details.profileId] =
        details.mode === "token"
          ? {
              type: "token",
              provider: details.provider,
              token: key,
              displayName: "Hermes import",
            }
          : {
              type: "api_key",
              provider: details.provider,
              key,
              displayName: "Hermes import",
            };
      wrote = true;
      return true;
    },
  });
  if (conflicted) {
    return markMigrationItemConflict(item, HERMES_REASON_AUTH_PROFILE_EXISTS);
  }
  if (!store?.profiles[details.profileId]) {
    return markMigrationItemError(item, HERMES_REASON_AUTH_PROFILE_WRITE_FAILED);
  }
  if (!wrote && !ctx.overwrite) {
    return markMigrationItemConflict(item, HERMES_REASON_AUTH_PROFILE_EXISTS);
  }
  const configResult = await applyAuthProfileConfigWithConflictCheck({
    ctx,
    profile: configProfile,
  });
  if (configResult === "conflict") {
    return markMigrationItemConflict(item, HERMES_REASON_AUTH_PROFILE_EXISTS);
  }
  return {
    ...item,
    status: "migrated",
    details: {
      ...item.details,
      configUpdated: configResult === "configured",
    },
  };
}
