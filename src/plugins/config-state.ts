import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
/** Normalizes plugin config and resolves effective enablement, slots, and activation sources. */
import type { OpenClawConfig, ReadonlyOpenClawConfig } from "../config/types.openclaw.js";
import {
  freezeJsonSnapshot,
  isDeeplyFrozenPlainData,
  isPlainData,
} from "../shared/immutable-data.js";
import {
  resolveMemorySlotDecisionShared,
  resolvePluginActivationStateShared,
  type PluginActivationConfigSourceLike,
  type PluginActivationStateLike,
} from "./config-activation-shared.js";
import {
  normalizePluginsConfigWithResolverCore,
  type NormalizedPluginsConfig as SharedNormalizedPluginsConfig,
} from "./config-normalization-shared.js";
import type { InstalledPluginIndexRecord } from "./installed-plugin-index-types.js";
import { resolvePluginRegistrationConfigKey } from "./loader-registration-config.js";
import { isNativeSessionCatalogOptOutOnly } from "./native-session-catalog-config.js";
import type { PluginOrigin } from "./plugin-origin.types.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";
import { defaultSlotIdForKey } from "./slots.js";

export type PluginActivationState = PluginActivationStateLike;

export type PluginActivationConfigSource = PluginActivationConfigSourceLike;

export type NormalizedPluginsConfig = SharedNormalizedPluginsConfig;

const BUILT_IN_PLUGIN_ALIAS_LOOKUP = new Map<string, string>([
  ["google-gemini-cli", "google"],
  ["minimax-portal", "minimax"],
  ["minimax-portal-auth", "minimax"],
]);
const RETIRED_PLUGIN_IDS = new Set([
  "google-antigravity-auth",
  "google-gemini-cli-auth",
  "webhooks",
]);

/** Normalizes user/config plugin ids into the canonical lowercase key form. */
export function normalizePluginId(id: string): string {
  const normalized = normalizePluginPolicyId(id);
  return BUILT_IN_PLUGIN_ALIAS_LOOKUP.get(normalized) ?? normalized;
}

export function isRetiredPluginId(id: string): boolean {
  return RETIRED_PLUGIN_IDS.has(normalizePluginId(id));
}

/** Identifies the credential-free marker that records an explicit plugin disable decision. */
export function isExplicitPluginDisableMarker(value: unknown): boolean {
  return isRecord(value) && value.enabled === false && Object.keys(value).length === 1;
}

/** Whether this authored entry configures a tool declared by the owning manifest. */
export function hasPluginOwnedToolConfig(
  pluginId: string,
  entry: { config?: unknown } | undefined,
  configSchema: unknown,
): boolean {
  const pluginConfig = entry?.config;
  if (isNativeSessionCatalogOptOutOnly(pluginId, entry) || !isRecord(pluginConfig)) {
    return false;
  }
  const properties = isRecord(configSchema) ? configSchema.properties : undefined;
  return (
    isRecord(properties) &&
    Object.keys(properties).some(
      (key) =>
        key !== "webSearch" &&
        key !== "webFetch" &&
        Object.getOwnPropertyDescriptor(pluginConfig, key)?.value !== undefined,
    )
  );
}

/** Builds caller-owned policy without exposing the host's prepared objects. */
const normalizePluginPolicy = (
  config?: ReadonlyOpenClawConfig["plugins"],
): NormalizedPluginsConfig => normalizePluginsConfigWithResolverCore(config, normalizePluginId);

export const createNormalizedPluginsConfig: (
  config?: OpenClawConfig["plugins"],
) => NormalizedPluginsConfig = normalizePluginPolicy;

export const normalizePluginsConfig = (
  input?: ReadonlyOpenClawConfig["plugins"],
): NormalizedPluginsConfig => resolvePluginsConfigSnapshot(input).value;

/** Reads a plugin's object-shaped `plugins.entries[id].config` block from resolved config. */
export function resolvePluginConfigObject(
  config: OpenClawConfig | undefined,
  pluginId: string,
): Record<string, unknown> | undefined {
  const plugins = normalizePluginsConfig(config?.plugins);
  const pluginConfig = plugins.entries[pluginId]?.config;
  return asOptionalRecord(pluginConfig);
}

/** Reuse a pure parser's owned JSON result for one published or immutable config revision. */
export function createPluginConfigParser<T>(
  pluginId: string,
  parse: (value: unknown) => T,
): (value: unknown) => T {
  const parsed = new WeakMap<object, { revision: object | undefined; value: T }>();
  return (value) => {
    if (!value || typeof value !== "object") {
      return parse(value);
    }
    const current = runtimeConfigPublication.current;
    const revision =
      current && resolvePluginConfigObject(current.config, pluginId) === value
        ? current.revision
        : undefined;
    if (!revision && !isDeeplyFrozenPlainData(value)) {
      return parse(value);
    }
    const cached = parsed.get(value);
    if (cached && cached.revision === revision) {
      return cached.value;
    }
    const result = freezeJsonSnapshot(parse(value));
    parsed.set(value, { revision, value: result });
    return result;
  };
}

/** Plugin callbacks may retain their own immutable data, never a writable host payload. */
export function snapshotPluginConfigBlock(
  value: unknown,
): Readonly<Record<string, unknown>> | undefined {
  const raw = asOptionalRecord(value);
  if (!raw || isDeeplyFrozenPlainData(raw)) {
    return raw;
  }
  if (!isPlainData(raw)) {
    throw new TypeError("Plugin config entries must contain plain data");
  }
  return freezeJsonSnapshot(structuredClone(raw));
}

type PluginsConfigSnapshot = {
  value: NormalizedPluginsConfig;
  registrationKeys?: WeakMap<NormalizedPluginsConfig, string>;
};

function resolvePluginsConfigSnapshot(
  input?: ReadonlyOpenClawConfig["plugins"],
): PluginsConfigSnapshot {
  if (preparedRuntimePluginsConfig && preparedRuntimePluginsConfig.source === input) {
    return preparedRuntimePluginsConfig;
  }
  const config = input ?? EMPTY_PLUGINS_CONFIG;
  if (!isDeeplyFrozenPlainData(config)) {
    return { value: normalizePluginPolicy(config) };
  }
  // Captured configs are frozen and cannot change in place, so they share one frozen policy.
  let value = frozenPluginsConfigs.get(config);
  if (!value) {
    value = { value: createSharedNormalizedPluginsConfig(config) };
    frozenPluginsConfigs.set(config, value);
  }
  return value;
}

/** Registration facts belong to the prepared runtime/source policy pair, across load scopes. */
export function resolvePreparedPluginRegistrationConfigKey(params: {
  runtimeConfig: OpenClawConfig["plugins"];
  sourceConfig: OpenClawConfig["plugins"];
}): string {
  const runtime = resolvePluginsConfigSnapshot(params.runtimeConfig);
  const source =
    params.sourceConfig === params.runtimeConfig
      ? runtime
      : resolvePluginsConfigSnapshot(params.sourceConfig);
  const keys = (runtime.registrationKeys ??= new WeakMap());
  let key = keys.get(source.value);
  if (key === undefined) {
    key = resolvePluginRegistrationConfigKey({
      runtimeEntries: runtime.value.entries,
      sourceEntries: source.value.entries,
    });
    keys.set(source.value, key);
  }
  return key;
}

export type ContextEngineOwnerMetadata = {
  id: string;
  contextEngineIds?: readonly string[];
};

type ContextEngineOwnerRecord =
  | ContextEngineOwnerMetadata
  | Pick<InstalledPluginIndexRecord, "pluginId" | "contextEngineIds">;

function contextEngineOwnerPluginId(record: ContextEngineOwnerRecord): string {
  return "id" in record ? record.id : record.pluginId;
}

let preparedRuntimePluginsConfig:
  | (PluginsConfigSnapshot & { source: OpenClawConfig["plugins"] })
  | undefined;
const EMPTY_PLUGINS_CONFIG = Object.freeze({});
const frozenPluginsConfigs = new WeakMap<
  NonNullable<ReadonlyOpenClawConfig["plugins"]>,
  PluginsConfigSnapshot
>();

function createSharedNormalizedPluginsConfig(
  config: ReadonlyOpenClawConfig["plugins"],
): NormalizedPluginsConfig {
  const value = normalizePluginPolicy(config);
  for (const entry of Object.values(value.entries)) {
    // Normalization owns these fixed-depth policy fields; plugin payloads retain their owner.
    Object.freeze(entry.hooks?.timeouts);
    Object.freeze(entry.hooks);
    Object.freeze(entry.subagent?.allowedModels);
    Object.freeze(entry.subagent);
    Object.freeze(entry.llm?.allowedModels);
    Object.freeze(entry.llm?.allowedCompletionModels);
    Object.freeze(entry.llm);
    Object.freeze(entry);
  }
  Object.freeze(value.entries);
  for (const field of [value.allow, value.deny, value.loadPaths, value.slots]) {
    Object.freeze(field);
  }
  return Object.freeze(value);
}

/** Runtime config publication owns replacement, including same-object refreshes and teardown. */
export function prepareRuntimePluginsConfig(config: OpenClawConfig | null): void {
  preparedRuntimePluginsConfig = config
    ? { source: config.plugins, value: createSharedNormalizedPluginsConfig(config.plugins) }
    : undefined;
}

/** Resolves the enabled plugin selected to own the context-engine slot. */
export function resolveSelectedContextEnginePluginId(
  config: OpenClawConfig | undefined,
  records: readonly ContextEngineOwnerMetadata[],
): string | undefined {
  const plugins = normalizePluginsConfig(config?.plugins);
  return resolveSelectedContextEnginePluginIdFromConfig(
    plugins,
    plugins.slots.contextEngine,
    records,
  );
}

function isContextEngineOwnerEligible(
  plugins: NormalizedPluginsConfig,
  pluginId: string,
  normalizedEngineId: string,
): boolean {
  if (
    !plugins.enabled ||
    !pluginId ||
    plugins.deny.includes(pluginId) ||
    plugins.entries[pluginId]?.enabled === false
  ) {
    return false;
  }
  // Equal-ID slots retain their explicit-selection exception to the allowlist.
  return (
    pluginId === normalizedEngineId ||
    ((plugins.entries[pluginId]?.enabled === true || plugins.allow.includes(pluginId)) &&
      (plugins.allow.length === 0 || plugins.allow.includes(pluginId)))
  );
}

/** Declared owners participate in selection and collision checks only when policy permits them. */
export function resolveEligibleContextEngineDeclaredOwners(
  plugins: NormalizedPluginsConfig,
  engineId: string | null | undefined,
  records: readonly ContextEngineOwnerRecord[],
  normalizeId: (id: string) => string = normalizePluginId,
): { hasDeclarations: boolean; pluginIds: string[] } {
  const declared = records.filter(
    (record) => engineId && record.contextEngineIds?.includes(engineId),
  );
  const normalizedEngineId = engineId ? normalizePluginPolicyId(normalizeId(engineId)) : undefined;
  return {
    hasDeclarations: declared.length > 0,
    pluginIds: normalizedEngineId
      ? [...new Set(declared.map(contextEngineOwnerPluginId))].filter((pluginId) =>
          isContextEngineOwnerEligible(
            plugins,
            normalizePluginPolicyId(normalizeId(pluginId)),
            normalizedEngineId,
          ),
        )
      : [],
  };
}

/** All independently eligible claimants must be known before any runtime module imports. */
export function resolveEligibleContextEngineOwnerIds(
  plugins: NormalizedPluginsConfig,
  engineId: string | null | undefined,
  records: readonly ContextEngineOwnerRecord[],
  normalizeId: (id: string) => string = normalizePluginId,
): string[] {
  if (!plugins.enabled || !engineId || engineId === defaultSlotIdForKey("contextEngine")) {
    return [];
  }
  const declared = resolveEligibleContextEngineDeclaredOwners(
    plugins,
    engineId,
    records,
    normalizeId,
  );
  const legacyId = normalizePluginPolicyId(normalizeId(engineId));
  const legacy = records
    .filter(
      (record) =>
        normalizePluginPolicyId(normalizeId(contextEngineOwnerPluginId(record))) === legacyId &&
        record.contextEngineIds === undefined,
    )
    .map(contextEngineOwnerPluginId);
  const legacyIndependentlyApproved =
    !declared.hasDeclarations ||
    plugins.entries[legacyId]?.enabled === true ||
    plugins.allow.includes(legacyId);
  return [
    ...new Set([
      ...declared.pluginIds,
      ...(legacy.length > 0 &&
      legacyIndependentlyApproved &&
      isContextEngineOwnerEligible(plugins, legacyId, legacyId)
        ? legacy
        : []),
    ]),
  ];
}

export function resolveSelectedContextEnginePluginIdFromConfig(
  plugins: NormalizedPluginsConfig,
  engineId: string | null | undefined,
  records: readonly ContextEngineOwnerRecord[],
  normalizeId: (id: string) => string = normalizePluginId,
): string | undefined {
  if (!plugins.enabled || !engineId || engineId === defaultSlotIdForKey("contextEngine")) {
    return undefined;
  }
  const owners = resolveEligibleContextEngineOwnerIds(plugins, engineId, records, normalizeId);
  return owners.length === 1 ? owners[0] : undefined;
}

/** Carries prepared ownership without changing the registered engine selector. */
export function withContextEngineOwner(
  plugins: NormalizedPluginsConfig,
  records: readonly ContextEngineOwnerRecord[],
  normalizeId: (id: string) => string = normalizePluginId,
): NormalizedPluginsConfig {
  const selectedOwner = resolveSelectedContextEnginePluginIdFromConfig(
    plugins,
    plugins.slots.contextEngine,
    records,
    normalizeId,
  );
  return {
    ...plugins,
    contextEngineOwnerId: selectedOwner
      ? normalizePluginPolicyId(normalizeId(selectedOwner))
      : null,
  };
}

/** Canonicalizes one plugin entry and its policy-list ids before a targeted mutation. */
export function normalizePluginTargetConfig(
  config: OpenClawConfig,
  pluginId: string,
): OpenClawConfig {
  const normalizedId = normalizePluginId(pluginId);
  const normalized = normalizePluginsConfig(config.plugins);
  const rawEntries = config.plugins?.entries ?? {};
  const hasTargetEntry = Object.keys(rawEntries).some(
    (entryId) => normalizePluginId(entryId) === normalizedId,
  );
  const entries = Object.fromEntries(
    Object.entries(rawEntries).filter(([entryId]) => normalizePluginId(entryId) !== normalizedId),
  );
  if (hasTargetEntry) {
    const { config: pluginConfig, ...entry } = normalized.entries[normalizedId] ?? {};
    entries[normalizedId] = {
      // Auth/setup compares this authored candidate after it is persisted as JSON.
      // Absent optional runtime fields must not become non-round-trippable own keys.
      ...Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)),
      ...(isRecord(pluginConfig) ? { config: pluginConfig } : {}),
    };
  }
  return {
    ...config,
    plugins: {
      ...config.plugins,
      ...(Array.isArray(config.plugins?.allow) ? { allow: normalized.allow } : {}),
      ...(Array.isArray(config.plugins?.deny) ? { deny: normalized.deny } : {}),
      entries,
    },
  };
}

export function createPluginActivationSource(params: {
  config?: OpenClawConfig;
  plugins?: NormalizedPluginsConfig;
}): PluginActivationConfigSource {
  return {
    plugins: params.plugins ?? normalizePluginsConfig(params.config?.plugins),
    rootConfig: params.config,
  };
}

const hasExplicitMemorySlot = (plugins?: OpenClawConfig["plugins"]) =>
  Boolean(plugins?.slots && Object.hasOwn(plugins.slots, "memory"));

const hasExplicitMemoryEntry = (plugins?: OpenClawConfig["plugins"]) =>
  Boolean(plugins?.entries && Object.hasOwn(plugins.entries, defaultSlotIdForKey("memory")));

export function hasExplicitPluginConfig(plugins?: OpenClawConfig["plugins"]): boolean {
  if (!plugins) {
    return false;
  }
  return (
    typeof plugins.enabled === "boolean" ||
    (Array.isArray(plugins.allow) && plugins.allow.length > 0) ||
    (Array.isArray(plugins.deny) && plugins.deny.length > 0) ||
    (Array.isArray(plugins.load?.paths) && plugins.load.paths.length > 0) ||
    Boolean(plugins.slots && Object.keys(plugins.slots).length > 0) ||
    Boolean(plugins.entries && Object.keys(plugins.entries).length > 0)
  );
}

export function applyTestPluginDefaults(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): OpenClawConfig {
  if (!env.VITEST) {
    return cfg;
  }
  const plugins = cfg.plugins;
  const explicitConfig = hasExplicitPluginConfig(plugins);
  if (explicitConfig && (hasExplicitMemorySlot(plugins) || hasExplicitMemoryEntry(plugins))) {
    return cfg;
  }
  return {
    ...cfg,
    plugins: {
      ...plugins,
      ...(!explicitConfig ? { enabled: false } : {}),
      slots: {
        ...plugins?.slots,
        memory: "none",
      },
    },
  };
}

export function isTestDefaultMemorySlotDisabled(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    Boolean(env.VITEST) &&
    !hasExplicitMemorySlot(cfg.plugins) &&
    !hasExplicitMemoryEntry(cfg.plugins)
  );
}

export function resolveEffectivePluginActivationState(params: {
  id: string;
  origin: PluginOrigin;
  /** Omit when the runtime config already owns prepared plugin policy. */
  config?: NormalizedPluginsConfig;
  rootConfig?: ReadonlyOpenClawConfig;
  enabledByDefault?: boolean;
  activationSource?: PluginActivationConfigSource;
  autoEnabledReason?: string;
  channelIds?: readonly string[];
}): PluginActivationState {
  return resolvePluginActivationStateShared({
    ...params,
    config: params.config ?? normalizePluginsConfig(params.rootConfig?.plugins),
    allowBundledChannelExplicitBypassesAllowlist: true,
  });
}

function toEnableStateResult(state: PluginActivationState): { enabled: boolean; reason?: string } {
  return state.enabled ? { enabled: true } : { enabled: false, reason: state.reason };
}

export const resolveEnableState = (
  id: string,
  origin: PluginOrigin,
  config: NormalizedPluginsConfig,
  enabledByDefault?: boolean,
): { enabled: boolean; reason?: string } =>
  toEnableStateResult(
    resolveEffectivePluginActivationState({ id, origin, config, enabledByDefault }),
  );

export const resolveEffectiveEnableState = (
  params: Omit<
    Parameters<typeof resolveEffectivePluginActivationState>[0],
    "autoEnabledReason" | "rootConfig"
  > & { rootConfig?: OpenClawConfig },
): { enabled: boolean; reason?: string } =>
  toEnableStateResult(resolveEffectivePluginActivationState(params));

export function resolveMemorySlotDecision(params: {
  id: string;
  kind?: string | string[];
  slot: string | null | undefined;
  selectedId: string | null;
}): { enabled: boolean; reason?: string; selected?: boolean } {
  return resolveMemorySlotDecisionShared(params);
}
