import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { expectDefined } from "@openclaw/normalization-core";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import {
  sanitizeTerminalText,
  terminalText,
} from "../../../packages/terminal-core/src/safe-text.js";
import {
  resolveAgentNativeModelPrimary,
  resolveAgentWorkspaceDir,
  resolveAmbientOwnerAgentId,
  tryResolveAmbientOwnerAgentId,
} from "../../agents/agent-scope-config.js";
import { listAgentIds, resolveAgentDir, resolveSoleAgentId } from "../../agents/agent-scope.js";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { resolveConfiguredPrimaryModelRef } from "../../agents/model-selection-shared.js";
import {
  buildModelAliasIndex,
  inferUniqueProviderFromConfiguredModels,
  legacyModelKey,
  modelKey,
  resolveModelRefFromString,
  type ModelRef,
} from "../../agents/model-selection.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { throwExpectedCliError } from "../../cli/expected-cli-error.js";
import {
  type OpenClawConfig,
  type ConfigFileSnapshot,
  readConfigFileSnapshot,
  transformConfigFile,
} from "../../config/config.js";
import { restoreEnvVarRefs } from "../../config/env-preserve.js";
import { resolveConfigIncludes } from "../../config/includes.js";
import type { ConfigWriteOptions } from "../../config/io.js";
import { formatConfigIssueLines } from "../../config/issue-format.js";
import {
  mergeAgentModelEntryForConfig,
  normalizeAgentModelRefForConfig,
  toAgentModelListLike,
} from "../../config/model-input.js";
import { resolveIncludeRoots } from "../../config/paths.js";
import { copyRuntimeConfigWriteApplication } from "../../config/runtime-write-application.js";
import type { AgentModelEntryConfig } from "../../config/types.agent-defaults.js";
import { withPluginMetadataSnapshotScope } from "../../plugins/current-plugin-metadata-snapshot.js";
import { loadManifestMetadataSnapshot } from "../../plugins/manifest-contract-eligibility.js";
import { normalizeAgentIdSelectorStrict } from "../../routing/session-key.js";
import { inspectModelReference } from "./model-reference-validation.js";
import { createModelCatalogProviderAliasCanonicalizer } from "./provider-aliases.js";

export { formatTokenK } from "./list.format.js";

export function ensureFlagCompatibility(opts: { json?: boolean; plain?: boolean }): void {
  if (opts.json && opts.plain) {
    throwExpectedCliError("Choose either --json or --plain, not both.");
  }
}

export const formatMs = (value?: number | null) => {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "-";
  }
  if (value < 1000) {
    return `${Math.round(value)}ms`;
  }
  return `${Math.round(value / 100) / 10}s`;
};

export async function loadValidConfigSnapshotOrThrow(): Promise<ConfigFileSnapshot> {
  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.valid) {
    const issues = formatConfigIssueLines(snapshot.issues, "-").join("\n");
    throw new Error(`Invalid config at ${snapshot.path}\n${issues}`);
  }
  return snapshot;
}

type UpdateConfigContext = {
  runtimeConfig: OpenClawConfig;
  providerRegistryAvailable?: boolean;
  canonicalModelKeys?: ReadonlyMap<string, string | undefined>;
  restoreSourceEntry: (
    from: string,
    to: string,
    entry: AgentModelEntryConfig,
  ) => AgentModelEntryConfig;
};

type ModelEntryMergeOptions = Partial<
  Pick<UpdateConfigContext, "canonicalModelKeys" | "restoreSourceEntry">
>;

export async function updateConfig(
  mutator: (
    cfg: OpenClawConfig,
    context: UpdateConfigContext,
  ) => OpenClawConfig | Promise<OpenClawConfig>,
  selectModelRefs?: (
    cfg: OpenClawConfig,
    context: UpdateConfigContext,
  ) => readonly (ModelRef | undefined)[],
  beforeCommit?: () => void,
  writeOptions?: ConfigWriteOptions,
): Promise<OpenClawConfig> {
  const explicitSetPaths: string[][] = [];
  const result = await transformConfigFile({
    base: "source",
    writeOptions: copyRuntimeConfigWriteApplication(writeOptions, {
      ...writeOptions,
      explicitSetPaths,
      beforeCommit,
    }),
    transform: async (currentConfig, { snapshot }, { envSnapshotForRestore }) => {
      if (!snapshot.valid) {
        const issues = formatConfigIssueLines(snapshot.issues, "-").join("\n");
        throw new Error(`Invalid config at ${snapshot.path}\n${issues}`);
      }
      const sourceConfig = structuredClone(currentConfig);
      let authoredModels: Record<string, unknown> | undefined;
      const context: UpdateConfigContext = {
        runtimeConfig: snapshot.runtimeConfig,
        restoreSourceEntry: (from, to, entry) => {
          explicitSetPaths.push(["agents", "defaults", "models", to]);
          if (!authoredModels) {
            const authored = asNonArrayRecord(
              resolveConfigIncludes(snapshot.parsed, snapshot.path, undefined, {
                allowedRoots: resolveIncludeRoots(envSnapshotForRestore),
              }),
            );
            const defaults = asNonArrayRecord(asNonArrayRecord(authored.agents).defaults);
            authoredModels = asNonArrayRecord(defaults.models);
          }
          const restored = restoreEnvVarRefs(entry, authoredModels[from], envSnapshotForRestore);
          // SAFETY: Only string leaves change; the validated entry shape remains intact.
          return restored as AgentModelEntryConfig;
        },
      };
      const mutate = (providerRegistryAvailable?: boolean) => {
        context.providerRegistryAvailable = providerRegistryAvailable;
        if (selectModelRefs) {
          const cfg = context.runtimeConfig;
          const canonicalizer = createModelCatalogProviderAliasCanonicalizer({ cfg });
          context.canonicalModelKeys = new Map(
            Object.keys(sourceConfig.agents?.defaults?.models ?? {}).map((key) => {
              const resolved = resolveModelRefFromString({
                cfg,
                raw: key,
                defaultProvider: DEFAULT_PROVIDER,
              });
              const ref = resolved && canonicalizer.ref(resolved.ref);
              return [key, ref ? modelKey(ref.provider, ref.model) : undefined];
            }),
          );
        }
        return mutator(sourceConfig, context);
      };
      const nextConfig = selectModelRefs
        ? await (
            await import("./model-selection.runtime.js")
          ).withModelCommandProviderRuntime(
            {
              runtimeConfig: context.runtimeConfig,
              selectModelRefs: () => selectModelRefs(sourceConfig, context),
            },
            mutate,
          )
        : await mutate();
      return { nextConfig, result: nextConfig };
    },
  });
  return expectDefined(result.result, "model config mutation result");
}

function resolveModelInput(params: { raw: string; cfg: OpenClawConfig }) {
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg,
    defaultProvider: DEFAULT_PROVIDER,
  });
  const resolved = resolveModelRefFromString({
    cfg: params.cfg,
    raw: params.raw,
    defaultProvider: DEFAULT_PROVIDER,
    aliasIndex,
  });
  if (!resolved || resolved.alias || params.raw.includes("/")) {
    return resolved;
  }
  const provider = inferUniqueProviderFromConfiguredModels({
    cfg: params.cfg,
    model: params.raw.trim(),
  });
  return provider
    ? resolveModelRefFromString({
        cfg: params.cfg,
        raw: params.raw,
        defaultProvider: provider,
      })
    : resolved;
}

export function resolveModelTarget(params: { raw: string; cfg: OpenClawConfig }): ModelRef {
  const resolved = resolveModelInput(params);
  if (!resolved) {
    throw new Error(`Invalid model reference: ${params.raw}`);
  }
  return createModelCatalogProviderAliasCanonicalizer({ cfg: params.cfg }).ref(resolved.ref);
}

function resolveAuthoredModelAliasTarget(params: {
  raw: string;
  cfg: OpenClawConfig;
}): ModelRef | undefined {
  const resolved = resolveModelInput(params);
  return resolved?.alias ? resolved.ref : undefined;
}

export function resolveModelRefsFromEntries(params: {
  cfg: OpenClawConfig;
  entries: readonly string[];
}): Array<ModelRef | undefined> {
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg,
    defaultProvider: DEFAULT_PROVIDER,
  });
  const canonicalizer = createModelCatalogProviderAliasCanonicalizer({ cfg: params.cfg });
  return params.entries.map((entry) => {
    const resolved = resolveModelRefFromString({
      cfg: params.cfg,
      raw: entry,
      defaultProvider: DEFAULT_PROVIDER,
      aliasIndex,
    });
    return resolved ? canonicalizer.ref(resolved.ref) : undefined;
  });
}

function resolveKnownAgentId(cfg: OpenClawConfig, rawAgentId: string): string {
  const normalized = normalizeAgentIdSelectorStrict(rawAgentId);
  if (!normalized.ok || !listAgentIds(cfg).includes(normalized.value)) {
    throwExpectedCliError(
      `Unknown agent id "${sanitizeTerminalText(rawAgentId)}". Use "${formatCliCommand("openclaw agents list")}" to see configured agents.`,
    );
  }
  return normalized.value;
}

type ModelsTargetMode = { kind: "read"; agentDirOverride?: string } | { kind: "mutation" };

export function resolveModelsTargetAgent(
  cfg: OpenClawConfig,
  rawAgentId: string | undefined,
  mode: ModelsTargetMode,
) {
  const requested = rawAgentId?.trim();
  if (rawAgentId !== undefined && !requested) {
    throwExpectedCliError("--agent must not be blank");
  }
  const requestedAgentId = requested ? resolveKnownAgentId(cfg, requested) : undefined;
  const resolvedAgentId =
    mode.kind === "read"
      ? resolveAmbientOwnerAgentId(cfg, requestedAgentId, {
          surface: "model inspection",
          hint: "Pass --agent <id> or set agents.defaults.systemAgent.agentId.",
        })
      : (requestedAgentId ??
        resolveSoleAgentId(cfg, { surface: "the model command", hint: "Pass --agent <id>." }));
  const agentId =
    requestedAgentId !== undefined && resolvedAgentId === requestedAgentId
      ? requestedAgentId
      : resolveKnownAgentId(cfg, resolvedAgentId);
  const agentDirOverride = mode.kind === "read" ? mode.agentDirOverride : undefined;
  const agentDir = resolveAgentDir(cfg, agentId);
  return { agentId, agentDir: agentDirOverride ?? agentDir };
}

export function formatAgentModelOverride(
  cfg: OpenClawConfig,
  scopedAgentId?: string,
): string | undefined {
  const agentId = scopedAgentId ?? tryResolveAmbientOwnerAgentId(cfg);
  if (!agentId) {
    return undefined;
  }
  const primary = resolveAgentNativeModelPrimary(cfg, agentId);
  if (!primary) {
    return undefined;
  }
  const format = () => {
    const resolved = resolveConfiguredPrimaryModelRef(
      { cfg, agentId, defaultProvider: DEFAULT_PROVIDER, allowPluginNormalization: false },
      primary,
    );
    const detail = resolved
      ? `uses ${buildModelCatalogRef(resolved.provider, resolved.model)}`
      : `has an unresolved primary "${primary}"`;
    return terminalText`${agentId} ${detail} (agents.entries.${agentId}.model)`;
  };
  if (scopedAgentId) {
    return format();
  }
  const context = {
    config: cfg,
    workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
    env: process.env,
  };
  return withPluginMetadataSnapshotScope(loadManifestMetadataSnapshot(context), format, context);
}

type PrimaryFallbackConfig = NonNullable<ReturnType<typeof toAgentModelListLike>>;

export function upsertCanonicalModelConfigEntry(
  models: Record<string, AgentModelEntryConfig>,
  params: ModelRef,
  options: ModelEntryMergeOptions = {},
) {
  const key = modelKey(params.provider, params.model);
  const { canonicalModelKeys } = options;
  const sourceKeys = canonicalModelKeys
    ? Object.keys(models).filter((sourceKey) => canonicalModelKeys.get(sourceKey) === key)
    : [legacyModelKey(params.provider, key)];
  const legacyKeys = new Set(
    sourceKeys.filter(
      (legacyKey): legacyKey is string =>
        typeof legacyKey === "string" && legacyKey.length > 0 && legacyKey !== key,
    ),
  );
  let legacyEntry: AgentModelEntryConfig | undefined;
  for (const legacyKey of legacyKeys) {
    const entry = models[legacyKey];
    if (!entry) {
      continue;
    }
    legacyEntry = mergeAgentModelEntryForConfig(
      legacyEntry,
      options.restoreSourceEntry ? options.restoreSourceEntry(legacyKey, key, entry) : entry,
    );
  }

  models[key] = mergeAgentModelEntryForConfig(legacyEntry, models[key] ?? {});
  for (const legacyKey of legacyKeys) {
    delete models[legacyKey];
  }
  return key;
}

export function mergePrimaryFallbackConfig(
  existing: PrimaryFallbackConfig | undefined,
  patch: PrimaryFallbackConfig,
): PrimaryFallbackConfig {
  const next: PrimaryFallbackConfig = { ...existing };
  if (patch.primary !== undefined) {
    next.primary = normalizeAgentModelRefForConfig(patch.primary);
  }
  const fallbacks = patch.fallbacks ?? next.fallbacks;
  if (fallbacks !== undefined) {
    next.fallbacks = fallbacks.map(normalizeAgentModelRefForConfig);
  }
  return next;
}

export function applyDefaultModelPrimaryUpdate(params: {
  cfg: OpenClawConfig;
  resolveCfg?: OpenClawConfig;
  modelRaw: string;
  field: "model" | "imageModel";
  resolvedTarget?: ModelRef;
  modelEntryMerge?: ModelEntryMergeOptions;
}): OpenClawConfig {
  const resolved = params.resolvedTarget ?? resolveDefaultModelPrimaryTarget(params);
  const nextModels = { ...params.cfg.agents?.defaults?.models };
  const key = upsertCanonicalModelConfigEntry(nextModels, resolved, params.modelEntryMerge);

  const defaults = params.cfg.agents?.defaults ?? {};
  const existing = toAgentModelListLike(defaults[params.field]);

  return {
    ...params.cfg,
    agents: {
      ...params.cfg.agents,
      defaults: {
        ...defaults,
        [params.field]: mergePrimaryFallbackConfig(existing, { primary: key }),
        models: nextModels,
      },
    },
  };
}

function resolveDefaultModelPrimaryTarget(params: {
  cfg: OpenClawConfig;
  resolveCfg?: OpenClawConfig;
  modelRaw: string;
}): ModelRef {
  return params.resolveCfg && params.resolveCfg !== params.cfg
    ? (resolveAuthoredModelAliasTarget({ raw: params.modelRaw, cfg: params.cfg }) ??
        resolveModelTarget({ raw: params.modelRaw, cfg: params.resolveCfg }))
    : resolveModelTarget({ raw: params.modelRaw, cfg: params.cfg });
}

export function requireKnownModelProvider(
  cfg: OpenClawConfig,
  ref: ModelRef,
  providerRegistryAvailable?: boolean,
): ReturnType<typeof inspectModelReference> & { warning?: string } {
  const inspection = inspectModelReference({ cfg, ref, providerRegistryAvailable });
  if (inspection.status === "unknown-provider") {
    throw new Error(
      `Unknown model provider "${inspection.provider}". Install a plugin that declares it or configure it under models.providers before selecting "${inspection.ref}". Config was not changed.`,
    );
  }
  return {
    ...inspection,
    warning:
      inspection.status === "unverified-provider"
        ? `Warning: Provider "${inspection.provider}" could not be verified because the plugin registry is unavailable or has no loaded providers. The selection was saved; verify it after restoring the plugin registry.`
        : undefined,
  };
}

export async function updateDefaultModelPrimaryConfig(params: {
  modelRaw: string;
  field: "model" | "imageModel";
}): Promise<{ updated: OpenClawConfig; warning?: string; uncatalogued?: ModelRef }> {
  let warning: string | undefined;
  let uncatalogued: ModelRef | undefined;
  const updated = await updateConfig(
    (cfg, context) => {
      const resolvedTarget = resolveDefaultModelPrimaryTarget({
        cfg,
        resolveCfg: context.runtimeConfig,
        modelRaw: params.modelRaw,
      });
      const inspection = requireKnownModelProvider(
        context.runtimeConfig,
        resolvedTarget,
        context.providerRegistryAvailable,
      );
      warning = inspection.warning;
      uncatalogued = inspection.status === "uncatalogued-provider" ? resolvedTarget : undefined;
      if (inspection.status === "unknown-model") {
        warning = `Warning: Model "${inspection.ref}" is not in the local model catalog for provider "${inspection.provider}". The provider is installed or configured, so the selection was saved; verify the model ID if it is not a newly released or self-hosted model.`;
      } else if (inspection.status === "uncatalogued-provider") {
        warning = `Note: Provider "${inspection.provider}" has no local model catalog, so "${inspection.ref}" could not be checked offline. The selection was saved.`;
      }
      return applyDefaultModelPrimaryUpdate({
        cfg,
        resolveCfg: context.runtimeConfig,
        modelEntryMerge: context,
        modelRaw: params.modelRaw,
        field: params.field,
        resolvedTarget,
      });
    },
    (cfg, context) => [
      resolveDefaultModelPrimaryTarget({
        cfg,
        resolveCfg: context.runtimeConfig,
        modelRaw: params.modelRaw,
      }),
    ],
  );
  return { updated, ...(warning ? { warning } : {}), ...(uncatalogued ? { uncatalogued } : {}) };
}

export { modelKey };
export { DEFAULT_PROVIDER };
