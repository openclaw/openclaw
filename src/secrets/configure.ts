import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { log, confirm, select, text, type CANCEL_SYMBOL } from "@clack/prompts";
import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  normalizeStringifiedOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeCsvOrLooseStringList } from "@openclaw/normalization-core/string-normalization";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { listAgentIds, resolveAgentDir, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { AUTH_STORE_VERSION } from "../agents/auth-profiles/constants.js";
import { loadPersistedAuthProfileStore } from "../agents/auth-profiles/persisted.js";
import { readPersistedSharedAuthProfileStoreRaw } from "../agents/auth-profiles/sqlite.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { resolveMergedModelProviderEntry } from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  coerceSecretRef,
  isValidEnvSecretRefId,
  type ManualExecSecretProviderConfig,
  type SecretProviderConfig,
  type SecretRef,
  type SecretRefSource,
} from "../config/types.secrets.js";
import { isSafeExecutableValue } from "../infra/exec-safety.js";
import { loadPluginManifestRegistryCore } from "../plugins/manifest-registry.js";
<<<<<<< 366ed34ef872ac233fa8515b41f9e7d21253ed3e
import { normalizeAgentIdSelectorStrict } from "../routing/session-key.js";
=======
import { normalizeAgentId } from "../routing/session-key.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";
>>>>>>> 3352849f7666eb1bbe54edc03d97c47ce2eee5ec
import { runSecretsApply } from "./apply.js";
import { iterateAuthProfileCredentials } from "./auth-profiles-scan.js";
import { createSecretsConfigIO } from "./config-io.js";
import {
  buildConfigureCandidatesForScope,
  buildSecretsConfigurePlan,
  collectConfigureProviderChanges,
  hasConfigurePlanChanges,
  type ConfigureCandidate,
} from "./configure-plan.js";
import { getSkippedExecRefStaticError } from "./exec-resolution-policy.js";
import { assertAuthProfileProviderMatches } from "./plan.js";
import { getProviderEnvVarsCore } from "./provider-env-vars.js";
import { listSecretProviderIntegrationPresets } from "./provider-integrations.js";
import {
  formatExecSecretRefIdValidationMessage,
  isValidExecSecretRefId,
  isValidSecretProviderAlias,
  resolveDefaultSecretProviderAlias,
} from "./ref-contract.js";
import { resolveSecretRefValue } from "./resolve.js";
import { assertExpectedResolvedSecretValue } from "./secret-value.js";
import { isNonEmptyString, isRecord } from "./shared.js";

const WINDOWS_ABS_PATH_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH_PATTERN = /^\\\\[^\\]+\\[^\\]+/;

function isAbsolutePathValue(value: string): boolean {
  return (
    path.isAbsolute(value) ||
    WINDOWS_ABS_PATH_PATTERN.test(value) ||
    WINDOWS_UNC_PATH_PATTERN.test(value)
  );
}

function parseOptionalPositiveInt(value: string, max: number): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = parseStrictPositiveInteger(trimmed);
  if (parsed === undefined || parsed > max) {
    return undefined;
  }
  return parsed;
}

function setSecretProvider(
  config: OpenClawConfig,
  providerAlias: string,
  providerConfig: SecretProviderConfig,
): void {
  config.secrets ??= {};
  config.secrets.providers ??= {};
  config.secrets.providers[providerAlias] = providerConfig;
}

function removeSecretProvider(config: OpenClawConfig, providerAlias: string): boolean {
  if (!config.secrets?.providers) {
    return false;
  }
  const providers = config.secrets.providers;
  if (!Object.hasOwn(providers, providerAlias)) {
    return false;
  }
  delete providers[providerAlias];
  if (Object.keys(providers).length === 0) {
    delete config.secrets.providers;
  }

  if (config.secrets.defaults) {
    const defaults = config.secrets.defaults;
    const sources = ["env", "file", "exec", "store"] as const;
    for (const source of sources) {
      if (defaults[source] === providerAlias) {
        delete defaults[source];
      }
    }
    if (sources.every((source) => defaults[source] === undefined)) {
      delete config.secrets.defaults;
    }
  }
  return true;
}

function providerHint(provider: SecretProviderConfig): string {
  if (provider.source === "env") {
    return provider.allowlist?.length ? `env (${provider.allowlist.length} allowlisted)` : "env";
  }
  if (provider.source === "file") {
    return `file (${provider.mode ?? "json"})`;
  }
  if (provider.source === "store") {
    return "store";
  }
  if ("pluginIntegration" in provider) {
    const { pluginId, integrationId } = provider.pluginIntegration;
    return `exec plugin (${pluginId}:${integrationId})`;
  }
  return `exec (${provider.jsonOnly === false ? "json+text" : "json"})`;
}

function toSourceChoices(config: OpenClawConfig): Array<{ value: SecretRefSource; label: string }> {
  return (["env", "store", "file", "exec"] as const)
    .filter(
      (source) =>
        source === "env" ||
        source === "store" ||
        Object.values(config.secrets?.providers ?? {}).some(
          (provider) => provider.source === source,
        ),
    )
    .map((value) => ({ value, label: value }));
}

function assertNoCancel<T>(value: T | typeof CANCEL_SYMBOL): T {
  if (typeof value === "symbol") {
    throw new Error("Secrets configure cancelled.");
  }
  return value;
}

async function promptRequiredText(params: {
  message: string;
  initialValue?: string;
  validate?: (value: string) => string | undefined;
}): Promise<string> {
  const enteredValue = assertNoCancel(
    await text({
      ...params,
      validate: (value) => {
        const trimmed = value?.trim() ?? "";
        return trimmed ? params.validate?.(trimmed) : "Required";
      },
    }),
  );
  return enteredValue.trim();
}

const AUTH_PROFILE_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/;

function validateEnvNameCsv(value: string): string | undefined {
  const invalid = normalizeCsvOrLooseStringList(value).find(
    (entry) => !isValidEnvSecretRefId(entry),
  );
  return invalid === undefined ? undefined : terminalText`Invalid env name: ${invalid}`;
}

async function promptEnvNameCsv(params: {
  message: string;
  initialValue: string;
}): Promise<string[]> {
  const raw = assertNoCancel(
    await text({
      message: params.message,
      initialValue: params.initialValue,
      validate: (value) => validateEnvNameCsv(value ?? ""),
    }),
  );
  return normalizeCsvOrLooseStringList(raw);
}

const PROVIDER_LIMITS = {
  timeoutMs: { label: "Timeout ms", max: 120000 },
  noOutputTimeoutMs: { label: "No-output timeout ms", max: 120000 },
  maxBytes: { label: "Max bytes", max: 20 * 1024 * 1024 },
  maxOutputBytes: { label: "Max output bytes", max: 20 * 1024 * 1024 },
};

async function promptOptionalPositiveInt(
  key: keyof typeof PROVIDER_LIMITS,
  base?: Partial<Record<keyof typeof PROVIDER_LIMITS, number>>,
): Promise<number | undefined> {
  const { label, max } = PROVIDER_LIMITS[key];
  const initialValue = base?.[key];
  const raw = assertNoCancel(
    await text({
      message: `${label} (blank for default)`,
      initialValue: initialValue === undefined ? "" : String(initialValue),
      validate: (value) => {
        const trimmed = normalizeStringifiedOptionalString(value) ?? "";
        if (!trimmed) {
          return undefined;
        }
        const parsed = parseOptionalPositiveInt(trimmed, max);
        if (parsed === undefined) {
          return `Must be an integer between 1 and ${max}`;
        }
        return undefined;
      },
    }),
  );
  return parseOptionalPositiveInt(raw, max);
}

function configureCandidateKey(
  candidate: Pick<ConfigureCandidate, "configFile" | "path" | "agentId">,
): string {
  if (candidate.configFile === "auth-profile-store") {
    return `auth-profiles:${normalizeOptionalString(candidate.agentId) ?? ""}:${candidate.path}`;
  }
  return `openclaw:${candidate.path}`;
}

function resolveSuggestedEnvSecretId(candidate: ConfigureCandidate): string | undefined {
  const hintedProvider =
    normalizeOptionalLowercaseString(candidate.authProfileProvider) ??
    normalizeOptionalLowercaseString(candidate.providerId);
  if (!hintedProvider) {
    return undefined;
  }
  return getProviderEnvVarsCore(hintedProvider)[0];
}

function resolveConfigureAgentId(config: OpenClawConfig, explicitAgentId?: string): string {
  const knownAgentIds = new Set(listAgentIds(config));
  if (!explicitAgentId) {
    return resolveDefaultAgentId(config);
  }
  const normalized = normalizeAgentIdSelectorStrict(explicitAgentId);
  if (normalized.ok && knownAgentIds.has(normalized.value)) {
    return normalized.value;
  }
  const known = [...knownAgentIds].toSorted().join(", ");
  throw new Error(
    `Unknown agent id "${explicitAgentId}". Known agents: ${known || "none configured"}.`,
  );
}

function countSharedAuthProfilePlaintext(env: NodeJS.ProcessEnv): number {
  const shared = readPersistedSharedAuthProfileStoreRaw(env);
  if (!isRecord(shared) || !isRecord(shared.profiles)) {
    return 0;
  }
  let plaintext = 0;
  for (const entry of iterateAuthProfileCredentials(shared.profiles)) {
    if (entry.kind !== "api_key" && entry.kind !== "token") {
      continue;
    }
    if (coerceSecretRef(entry.value)) {
      continue;
    }
    if (isNonEmptyString(entry.value)) {
      plaintext += 1;
    }
  }
  return plaintext;
}

async function promptNewAuthProfileCandidate(
  agentId: string,
  store: AuthProfileStore,
): Promise<ConfigureCandidate> {
  const profileId = await promptRequiredText({
    message: "Auth profile id",
    validate: (value) =>
      AUTH_PROFILE_ID_PATTERN.test(value) ? undefined : 'Use letters/numbers/":"/"_"/"-" only.',
  });

  const credentialType = assertNoCancel(
    await select({
      message: "Auth profile credential type",
      options: [
        { value: "api_key", label: "api_key (key/keyRef)" },
        { value: "token", label: "token (token/tokenRef)" },
      ],
    }),
  );

  const provider = await promptRequiredText({ message: "Provider id" });
  const storedProvider = normalizeOptionalString(store.profiles[profileId]?.provider);
  assertAuthProfileProviderMatches(profileId, storedProvider, provider);

  const field = credentialType === "token" ? "token" : "key";
  return {
    type: credentialType === "token" ? "auth-profiles.token.token" : "auth-profiles.api_key.key",
    path: `profiles.${profileId}.${field}`,
    pathSegments: ["profiles", profileId, field],
    label: `profiles.${profileId}.${field} (auth profile, agent ${agentId})`,
    configFile: "auth-profile-store",
    agentId,
    authProfileProvider: storedProvider ?? provider,
    expectedResolvedValue: "string",
  };
}

async function promptProviderAlias(params: { existingAliases: Set<string> }): Promise<string> {
  return await promptRequiredText({
    message: "Provider alias",
    initialValue: "default",
    validate: (value) => {
      if (!isValidSecretProviderAlias(value)) {
        return "Must match /^[a-z][a-z0-9_-]{0,63}$/";
      }
      return params.existingAliases.has(value) ? "Alias already exists" : undefined;
    },
  });
}

async function promptProviderSource(initial?: SecretRefSource): Promise<SecretRefSource> {
  return assertNoCancel(
    await select<SecretRefSource>({
      message: "Provider source",
      options: [
        { value: "env", label: "env" },
        { value: "file", label: "file" },
        { value: "exec", label: "exec" },
        { value: "store", label: "store" },
      ],
      initialValue: initial,
    }),
  );
}

async function promptEnvProvider(
  base?: Extract<SecretProviderConfig, { source: "env" }>,
): Promise<Extract<SecretProviderConfig, { source: "env" }>> {
  const allowlist = await promptEnvNameCsv({
    message: "Env allowlist (comma-separated, blank for unrestricted)",
    initialValue: base?.allowlist?.join(",") ?? "",
  });
  return {
    source: "env",
    ...(allowlist.length > 0 ? { allowlist } : {}),
  };
}

async function promptFileProvider(
  base?: Extract<SecretProviderConfig, { source: "file" }>,
): Promise<Extract<SecretProviderConfig, { source: "file" }>> {
  const filePath = await promptRequiredText({
    message: "File path (absolute)",
    initialValue: base?.path ?? "",
    validate: (value) => (isAbsolutePathValue(value) ? undefined : "Must be an absolute path"),
  });

  const mode = assertNoCancel(
    await select({
      message: "File mode",
      options: [
        { value: "json", label: "json" },
        { value: "singleValue", label: "singleValue" },
      ],
      initialValue: base?.mode ?? "json",
    }),
  );

  const timeoutMs = await promptOptionalPositiveInt("timeoutMs", base);
  const maxBytes = await promptOptionalPositiveInt("maxBytes", base);
  return {
    source: "file",
    path: filePath,
    mode,
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(maxBytes ? { maxBytes } : {}),
  };
}

async function parseArgsInput(rawValue: string): Promise<string[] | undefined> {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = JSON.parse(trimmed) as unknown;
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === "string")) {
    throw new Error("args must be a JSON array of strings");
  }
  return parsed;
}

async function promptExecProvider(
  base?: ManualExecSecretProviderConfig,
): Promise<ManualExecSecretProviderConfig> {
  const command = await promptRequiredText({
    message: "Command path (absolute)",
    initialValue: base?.command ?? "",
    validate: (value) => {
      if (!isAbsolutePathValue(value)) {
        return "Must be an absolute path";
      }
      return isSafeExecutableValue(value) ? undefined : "Command value is not allowed";
    },
  });

  const argsRaw = assertNoCancel(
    await text({
      message: "Args JSON array (blank for none)",
      initialValue: JSON.stringify(base?.args ?? []),
      validate: (value) => {
        const trimmed = normalizeStringifiedOptionalString(value) ?? "";
        if (!trimmed) {
          return undefined;
        }
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === "string")) {
            return "Must be a JSON array of strings";
          }
          return undefined;
        } catch {
          return "Must be valid JSON";
        }
      },
    }),
  );

  const timeoutMs = await promptOptionalPositiveInt("timeoutMs", base);

  const noOutputTimeoutMs = await promptOptionalPositiveInt("noOutputTimeoutMs", base);

  const maxOutputBytes = await promptOptionalPositiveInt("maxOutputBytes", base);

  const jsonOnly = assertNoCancel(
    await confirm({
      message: "Require JSON-only response?",
      initialValue: base?.jsonOnly ?? true,
    }),
  );

  const passEnv = await promptEnvNameCsv({
    message: "Pass-through env vars (comma-separated, blank for none)",
    initialValue: base?.passEnv?.join(",") ?? "",
  });

  const trustedDirsRaw = assertNoCancel(
    await text({
      message: "Trusted dirs (comma-separated absolute paths, blank for none)",
      initialValue: base?.trustedDirs?.join(",") ?? "",
      validate: (value) => {
        const entries = normalizeCsvOrLooseStringList(value ?? "");
        for (const entry of entries) {
          if (!isAbsolutePathValue(entry)) {
            return terminalText`Trusted dir must be absolute: ${entry}`;
          }
        }
        return undefined;
      },
    }),
  );

  const args = await parseArgsInput(argsRaw);
  const trustedDirs = normalizeCsvOrLooseStringList(trustedDirsRaw);

  return {
    source: "exec",
    command,
    ...(args && args.length > 0 ? { args } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(noOutputTimeoutMs ? { noOutputTimeoutMs } : {}),
    ...(maxOutputBytes ? { maxOutputBytes } : {}),
    jsonOnly,
    ...(passEnv.length > 0 ? { passEnv } : {}),
    ...(trustedDirs.length > 0 ? { trustedDirs } : {}),
    ...(base?.env ? { env: base.env } : {}),
  };
}

async function promptProviderConfig(
  source: SecretRefSource,
  current?: SecretProviderConfig,
): Promise<SecretProviderConfig> {
  if (source === "env") {
    return await promptEnvProvider(current?.source === "env" ? current : undefined);
  }
  if (source === "file") {
    return await promptFileProvider(current?.source === "file" ? current : undefined);
  }
  if (source === "store") {
    return { source: "store" };
  }
  return await promptExecProvider(
    current?.source === "exec" && "command" in current ? current : undefined,
  );
}

async function configureProvidersInteractive(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const manifestRegistry = loadPluginManifestRegistryCore({ config, env });
  const presets = listSecretProviderIntegrationPresets({ manifestRegistry, config, env });
  while (true) {
    const providers = config.secrets?.providers ?? {};
    const providerEntries = Object.entries(providers).toSorted(([left], [right]) =>
      left.localeCompare(right),
    );
    const presetEntries = presets.filter((preset) => {
      const current = providers[preset.providerAlias];
      return !current || !isDeepStrictEqual(current, preset.providerConfig);
    });

    const actionOptions: Array<{ value: string; label: string; hint?: string }> = [
      {
        value: "add",
        label: "Add provider",
        hint: "Define a new env/file/exec/store provider",
      },
    ];
    if (presetEntries.length > 0) {
      actionOptions.push({
        value: "preset",
        label: "Use plugin preset",
        hint: "Configure a provider declared by an installed plugin",
      });
    }
    if (providerEntries.length > 0) {
      actionOptions.push({
        value: "edit",
        label: "Edit provider",
        hint: "Update an existing provider",
      });
      actionOptions.push({
        value: "remove",
        label: "Remove provider",
        hint: "Delete a provider alias",
      });
    }
    actionOptions.push({
      value: "continue",
      label: "Continue",
      hint: "Move to credential mapping",
    });

    const action = assertNoCancel(
      await select({
        message:
          providerEntries.length > 0
            ? "Configure secret providers"
            : "Configure secret providers (env/store refs are built in; add file/exec providers as needed)",
        options: actionOptions,
      }),
    );

    if (action === "continue") {
      return;
    }

    if (action === "add") {
      const source = await promptProviderSource();
      const alias = await promptProviderAlias({
        existingAliases: new Set(providerEntries.map(([providerAlias]) => providerAlias)),
      });
      const providerConfig = await promptProviderConfig(source);
      setSecretProvider(config, alias, providerConfig);
      continue;
    }

    if (action === "preset") {
      const preset = assertNoCancel(
        await select({
          message: "Select plugin preset",
          options: presetEntries.map((entry) => ({
            value: entry,
            label: terminalText`${entry.displayName}`,
            hint: terminalText`${entry.providerAlias} | ${entry.pluginId}:${entry.id} | exec plugin`,
          })),
        }),
      );
      const current = providers[preset.providerAlias];
      if (current) {
        const shouldReplace = assertNoCancel(
          await confirm({
            message: terminalText`Replace provider "${preset.providerAlias}" with the ${preset.displayName} preset?`,
            initialValue: false,
          }),
        );
        if (!shouldReplace) {
          continue;
        }
      }
      setSecretProvider(config, preset.providerAlias, preset.providerConfig);
      continue;
    }

    if (action === "edit" || action === "remove") {
      const { alias, provider: current } = assertNoCancel(
        await select({
          message: action === "edit" ? "Select provider to edit" : "Select provider to remove",
          options: providerEntries.map(([providerAlias, providerConfig]) => ({
            value: { alias: providerAlias, provider: providerConfig },
            label: terminalText`${providerAlias}`,
            hint: terminalText`${providerHint(providerConfig)}`,
          })),
        }),
      );
      if (action === "edit") {
        const source = await promptProviderSource(current.source);
        const nextProviderConfig = await promptProviderConfig(source, current);
        if (!isDeepStrictEqual(current, nextProviderConfig)) {
          setSecretProvider(config, alias, nextProviderConfig);
        }
        continue;
      }
      const shouldRemove = assertNoCancel(
        await confirm({
          message: terminalText`Remove provider "${alias}"?`,
          initialValue: false,
        }),
      );
      if (shouldRemove) {
        removeSecretProvider(config, alias);
      }
    }
  }
}

export async function runSecretsConfigureInteractive(
  params: {
    providersOnly?: boolean;
    skipProviderSetup?: boolean;
    agentId?: string;
    allowExecInPreflight?: boolean;
  } = {},
) {
  if (!process.stdin.isTTY) {
    throw new Error("secrets configure requires an interactive TTY.");
  }
  if (params.providersOnly && params.skipProviderSetup) {
    throw new Error("Cannot combine --providers-only with --skip-provider-setup.");
  }

  const env = process.env;
  const allowExecInPreflight = Boolean(params.allowExecInPreflight);
  const io = createSecretsConfigIO({ env });
  const { snapshot } = await io.readConfigFileSnapshotForWrite();
  if (!snapshot.valid) {
    throw new Error("Cannot run interactive secrets configure because config is invalid.");
  }

  const stagedConfig = structuredClone(snapshot.config);
  if (!params.skipProviderSetup) {
    await configureProvidersInteractive(stagedConfig, env);
  }

  const providerChanges = collectConfigureProviderChanges({
    original: snapshot.config,
    next: stagedConfig,
  });

  const selectedByPath = new Map<string, ConfigureCandidate & { ref: SecretRef }>();
  if (!params.providersOnly) {
    const configureAgentId = resolveConfigureAgentId(snapshot.config, params.agentId);
    const agentDir = resolveAgentDir(snapshot.config, configureAgentId);
    const authStore = loadPersistedAuthProfileStore(agentDir) ?? {
      version: AUTH_STORE_VERSION,
      profiles: {},
    };
    const candidates = buildConfigureCandidatesForScope({
      config: stagedConfig,
      authoredOpenClawConfig: snapshot.resolved,
      authProfiles: {
        agentId: configureAgentId,
        store: authStore,
      },
    });
    const sharedPlaintextCount = countSharedAuthProfilePlaintext(env);
    if (sharedPlaintextCount > 0) {
      log.warn(
        `Shared auth-profile store has ${sharedPlaintextCount} plaintext credential(s). ` +
          "`secrets configure` edits the selected agent's local store only and cannot migrate shared credentials. " +
          "Run `openclaw secrets audit` to review them; a shared-store SecretRef migration path is tracked separately.",
        { output: process.stderr },
      );
    }
    if (candidates.length === 0) {
      throw new Error("No configurable secret-bearing fields found for this agent scope.");
    }

    const sourceChoices = toSourceChoices(stagedConfig);
    const hasDerivedCandidates = candidates.some((candidate) => candidate.isDerived === true);
    let showDerivedCandidates = false;

    while (true) {
      const visibleCandidates = showDerivedCandidates
        ? candidates
        : candidates.filter((candidate) => candidate.isDerived !== true);
      const options: Array<{
        value: ConfigureCandidate | "__create_auth_profile__" | "__toggle_derived__" | "__done__";
        label: string;
        hint: string;
      }> = visibleCandidates.map((candidate) => ({
        value: candidate,
        label: terminalText`${candidate.label}`,
        hint: [
          candidate.configFile === "auth-profile-store" ? "auth profile store" : "openclaw.json",
          candidate.isDerived === true ? "derived" : undefined,
        ]
          .filter(Boolean)
          .join(" | "),
      }));
      options.push({
        value: "__create_auth_profile__",
        label: "Create auth profile mapping",
        hint: terminalText`Add a new auth-profiles target for agent ${configureAgentId}`,
      });
      if (hasDerivedCandidates) {
        options.push({
          value: "__toggle_derived__",
          label: showDerivedCandidates ? "Hide derived targets" : "Show derived targets",
          hint: showDerivedCandidates
            ? "Show only fields authored directly in config"
            : "Include normalized/derived aliases",
        });
      }
      if (selectedByPath.size > 0) {
        options.unshift({
          value: "__done__",
          label: "Done",
          hint: "Finish and run preflight",
        });
      }

      const candidate = assertNoCancel(
        await select({
          message: "Select credential field",
          options,
        }),
      );

      if (candidate === "__done__") {
        break;
      }
      if (candidate === "__create_auth_profile__") {
        const createdCandidate = await promptNewAuthProfileCandidate(configureAgentId, authStore);
        const key = configureCandidateKey(createdCandidate);
        const existing = candidates.find((entry) => configureCandidateKey(entry) === key);
        if (existing) {
          existing.authProfileProvider = createdCandidate.authProfileProvider;
        } else {
          candidates.push(createdCandidate);
        }
        continue;
      }
      if (candidate === "__toggle_derived__") {
        showDerivedCandidates = !showDerivedCandidates;
        continue;
      }

      const candidateKey = configureCandidateKey(candidate);
      const priorSelection = selectedByPath.get(candidateKey);
      const existingRef = priorSelection?.ref ?? candidate.existingRef;
      const sourceInitialValue =
        existingRef && sourceChoices.some((entry) => entry.value === existingRef.source)
          ? existingRef.source
          : undefined;

      const provider = candidate.authProfileProvider;
      const entry =
        provider && candidate.type === "auth-profiles.api_key.key"
          ? resolveMergedModelProviderEntry(snapshot.resolved, provider)
          : undefined;
      const optionsForSource: Array<{ value: SecretRefSource | SecretRef; label: string }> = [
        ...sourceChoices,
      ];
      if (
        entry &&
        (entry.providerConfig.auth === undefined || entry.providerConfig.auth === "api-key")
      ) {
        const modelPath = formatConcreteConfigPath([
          "models",
          "providers",
          entry.providerKey,
          "apiKey",
        ]);
        const pending = selectedByPath.get(
          configureCandidateKey({ configFile: "openclaw.json", path: modelPath }),
        );
        const ref =
          pending?.ref ??
          coerceSecretRef(entry.providerConfig.apiKey, stagedConfig.secrets?.defaults);
        if (ref) {
          optionsForSource.push({ value: ref, label: terminalText`Reuse ${modelPath} reference` });
        }
      }
      const choice = assertNoCancel(
        await select<SecretRefSource | SecretRef>({
          message: "Secret source",
          options: optionsForSource,
          initialValue: sourceInitialValue,
        }),
      );
      const reused = typeof choice === "string" ? undefined : choice;
      const source = typeof choice === "string" ? choice : choice.source;

      const defaultAlias = resolveDefaultSecretProviderAlias(stagedConfig, source, {
        preferFirstProviderForSource: true,
      });
      const providerInitialValue =
        existingRef?.source === source ? existingRef.provider : defaultAlias;
      const providerAlias =
        reused?.provider ??
        (await promptRequiredText({
          message: "Provider alias",
          initialValue: providerInitialValue,
          validate: (value) =>
            isValidSecretProviderAlias(value) ? undefined : "Must match /^[a-z][a-z0-9_-]{0,63}$/",
        }));
      const suggestedIdFromExistingRef =
        existingRef?.source === source ? existingRef.id : undefined;
      let suggestedId = suggestedIdFromExistingRef;
      if (!suggestedId && (source === "env" || source === "store")) {
        suggestedId = resolveSuggestedEnvSecretId(candidate);
      }
      if (!suggestedId && source === "file") {
        const configuredProvider = stagedConfig.secrets?.providers?.[providerAlias];
        if (configuredProvider?.source === "file" && configuredProvider.mode === "singleValue") {
          suggestedId = "value";
        }
      }
      const id =
        reused?.id ??
        (await promptRequiredText({
          message: "Secret id",
          initialValue: suggestedId,
          validate: (value) => {
            if ((source === "env" || source === "store") && !isValidEnvSecretRefId(value)) {
              return `${source} ids must match /^[A-Z][A-Z0-9_]{0,127}$/`;
            }
            return source === "exec" && !isValidExecSecretRefId(value)
              ? formatExecSecretRefIdValidationMessage()
              : undefined;
          },
        }));
      const ref: SecretRef = {
        source,
        provider: providerAlias,
        id,
      };
      if (ref.source === "exec" && !allowExecInPreflight) {
        const staticError = getSkippedExecRefStaticError({
          ref,
          config: stagedConfig,
        });
        if (staticError) {
          throw new Error(staticError);
        }
      } else {
        const resolved = await resolveSecretRefValue(ref, {
          config: stagedConfig,
          env,
        });
        assertExpectedResolvedSecretValue({
          value: resolved,
          expected: candidate.expectedResolvedValue,
          errorMessage:
            candidate.expectedResolvedValue === "string"
              ? `Ref ${ref.source}:${ref.provider}:${ref.id} did not resolve to a non-empty string.`
              : `Ref ${ref.source}:${ref.provider}:${ref.id} did not resolve to a supported value type.`,
        });
      }

      const next = {
        ...candidate,
        ref,
      };
      selectedByPath.set(candidateKey, next);

      const addMore = assertNoCancel(
        await confirm({
          message: "Configure another credential?",
          initialValue: true,
        }),
      );
      if (!addMore) {
        break;
      }
    }
  }

  if (!hasConfigurePlanChanges({ selectedTargets: selectedByPath, providerChanges })) {
    throw new Error("No secrets changes were selected.");
  }

  const plan = buildSecretsConfigurePlan({
    selectedTargets: selectedByPath,
    providerChanges,
  });

  const preflight = await runSecretsApply({
    plan,
    env,
    write: false,
    allowExec: allowExecInPreflight,
  });

  return { plan, preflight };
}
