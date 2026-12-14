import {
  hasSensitiveUrlHintTag,
  isSensitiveUrlConfigPath,
  redactSensitiveUrlLikeString,
} from "@openclaw/net-policy/redact-sensitive-url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { CHANNEL_IDS } from "../channels/ids.js";
import { parseConfigSetPath, parseConfigSetValue } from "../cli/config-cli-path.js";
import { isKernelOwnedChannelConfigKey } from "../config/channel-config-keys.js";
import {
  collectChannelSchemaMetadataCore,
  collectPluginSchemaMetadataCore,
} from "../config/channel-config-metadata.js";
import { resolveChannelSchemaSelection } from "../config/channel-schema-selection.js";
import { REDACTED_SENTINEL, redactConfigObject } from "../config/redact-snapshot.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  buildConfigSchemaCore,
  classifyConfigSchemaPathSegment,
  type ConfigSchemaResponse,
} from "../config/schema.js";
import { findWildcardHintMatch } from "../config/schema.shared.js";
import { isSensitiveConfigPath } from "../config/sensitive-paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ChannelsSchema } from "../config/zod-schema.channels-config.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { normalizePluginPolicyId } from "../plugins/plugin-policy-id.js";
import type { ConfigUiHint, ConfigUiHints } from "../shared/config-ui-hints-types.js";
import { mapNestedStrings } from "../shared/map-nested-strings.js";

type SystemAgentConfigRedactionSource = {
  config?: OpenClawConfig;
  valid?: boolean;
};

type SystemAgentConfigRedactionMetadata = {
  schema: ConfigSchemaResponse;
  uiHints: ConfigUiHints;
  sensitiveHintPaths: readonly (readonly string[])[];
  wildcardHintPaths: readonly (readonly string[])[];
  pluginIds: ReadonlySet<string>;
  channelIds: ReadonlySet<string>;
};

const SENSITIVE_CONFIG_CONTAINER_KEYS = new Set(["env", "headers"]);
function collectUiHintPaths(
  uiHints: ConfigUiHints,
  accept: (hint: ConfigUiHint, parts: readonly string[]) => boolean,
): readonly (readonly string[])[] {
  return Object.entries(uiHints).flatMap(([path, hint]) => {
    if (!path) {
      return [];
    }
    const parts = splitConfigHintPath(path);
    return accept(hint, parts) ? [parts] : [];
  });
}

let baseConfigRedactionMetadata: SystemAgentConfigRedactionMetadata | undefined;
let invalidConfigRedactionMetadata: SystemAgentConfigRedactionMetadata | undefined;

function getBaseConfigRedactionMetadata(): SystemAgentConfigRedactionMetadata {
  if (baseConfigRedactionMetadata) {
    return baseConfigRedactionMetadata;
  }
  const schema = buildConfigSchemaCore();
  baseConfigRedactionMetadata = {
    schema,
    uiHints: schema.uiHints,
    sensitiveHintPaths: collectUiHintPaths(
      schema.uiHints,
      (hint) => hint.sensitive === true || hasSensitiveUrlHintTag(hint),
    ),
    wildcardHintPaths: collectUiHintPaths(schema.uiHints, (_hint, parts) => parts.includes("*")),
    pluginIds: new Set(),
    channelIds: new Set(CHANNEL_IDS),
  };
  return baseConfigRedactionMetadata;
}
const metadataConfigRedaction = new WeakMap<
  PluginMetadataSnapshot,
  WeakMap<object, SystemAgentConfigRedactionMetadata>
>();

function resolveMetadataConfigRedaction(
  snapshot: PluginMetadataSnapshot,
  config?: OpenClawConfig,
): SystemAgentConfigRedactionMetadata {
  const byConfig =
    metadataConfigRedaction.get(snapshot) ??
    new WeakMap<object, SystemAgentConfigRedactionMetadata>();
  const cached = byConfig.get(config ?? snapshot);
  if (cached) {
    return cached;
  }
  const plugins = collectPluginSchemaMetadataCore(snapshot.manifestRegistry);
  const channels = collectChannelSchemaMetadataCore(
    snapshot.manifestRegistry,
    config ? resolveChannelSchemaSelection(snapshot.manifestRegistry, config) : undefined,
  );
  const schema = buildConfigSchemaCore({ plugins, channels });
  const uiHints = schema.uiHints;
  const metadata = {
    schema,
    uiHints,
    sensitiveHintPaths: collectUiHintPaths(
      uiHints,
      (hint) => hint.sensitive === true || hasSensitiveUrlHintTag(hint),
    ),
    wildcardHintPaths: collectUiHintPaths(uiHints, (_hint, parts) => parts.includes("*")),
    pluginIds: new Set(
      plugins
        .filter((plugin) => plugin.configSchema !== undefined)
        .map((plugin) => normalizePluginPolicyId(plugin.id)),
    ),
    channelIds: new Set([
      ...CHANNEL_IDS,
      ...channels
        .filter((channel) => channel.configSchema !== undefined)
        .map((channel) => channel.id),
    ]),
  };
  byConfig.set(config ?? snapshot, metadata);
  metadataConfigRedaction.set(snapshot, byConfig);
  return metadata;
}

function resolveSystemAgentConfigRedactionMetadata(
  source?: SystemAgentConfigRedactionSource,
): SystemAgentConfigRedactionMetadata {
  if (source?.valid === false) {
    return (invalidConfigRedactionMetadata ??= {
      ...getBaseConfigRedactionMetadata(),
      channelIds: new Set(),
    });
  }
  const config = source?.config ?? getRuntimeConfigSnapshot();
  if (!config) {
    const snapshot = getCurrentPluginMetadataSnapshot({
      env: process.env,
      allowWorkspaceScopedSnapshot: true,
      requireDefaultDiscoveryContext: true,
    });
    return snapshot ? resolveMetadataConfigRedaction(snapshot) : getBaseConfigRedactionMetadata();
  }
  const snapshot = getCurrentPluginMetadataSnapshot({
    config,
    env: process.env,
    allowWorkspaceScopedSnapshot: true,
  });
  return snapshot
    ? resolveMetadataConfigRedaction(snapshot, config)
    : getBaseConfigRedactionMetadata();
}

export function resolveSystemAgentConfigSchema(): ConfigSchemaResponse {
  return resolveSystemAgentConfigRedactionMetadata().schema;
}

function splitConfigHintPath(path: string): string[] {
  return parseConfigSetPath(path.replace(/\[\]/g, "[*]"));
}

function resolveConfigUiHint(
  path: readonly string[],
  uiHints: ConfigUiHints,
  includeAncestors = false,
  acceptHint?: (hint: ConfigUiHint) => boolean,
): ConfigUiHint | undefined {
  return findWildcardHintMatch({
    uiHints,
    path: path.join("."),
    targetParts: path,
    splitPath: splitConfigHintPath,
    includeAncestors,
    acceptHint,
  })?.hint;
}

function isUnknownDynamicOwnerPath(
  path: readonly string[],
  metadata: SystemAgentConfigRedactionMetadata,
): boolean {
  const pluginId = path[2];
  if (path[0] === "plugins" && path[1] === "entries" && pluginId && path[3] === "config") {
    return !metadata.pluginIds.has(normalizePluginPolicyId(pluginId));
  }
  const channelId = path[1];
  if (path[0] === "channels" && channelId) {
    const knownOwner =
      isKernelOwnedChannelConfigKey(channelId) || metadata.channelIds.has(channelId);
    return !knownOwner;
  }
  return false;
}

function isDynamicOwnerIdSegment(path: readonly string[], index: number): boolean {
  return (
    (path[0] === "channels" && index === 1) ||
    (path[0] === "plugins" && path[1] === "entries" && index === 2)
  );
}

function isKernelPassthroughSegment(path: readonly string[], index: number): boolean {
  return (
    (path[0] === "hooks" && path[1] === "entries" && (index === 2 || index === 3)) ||
    (path[0] === "talk" && path[1] === "providers" && (index === 2 || index === 3))
  );
}

function isSchemaDynamicSegment(
  path: readonly string[],
  index: number,
  metadata: SystemAgentConfigRedactionMetadata,
): boolean {
  if (path[0] === "channels" && path[1] === "modelByChannel" && (index === 2 || index === 3)) {
    return true;
  }
  if (isKernelPassthroughSegment(path, index)) {
    return !hasSensitiveSegmentPrefix(path, index, metadata, true);
  }
  const segment = path[index];
  if (segment === undefined) {
    return false;
  }
  const kind = classifyConfigSchemaPathSegment(metadata.schema, path.slice(0, index), segment);
  if (kind === "record-key" || kind === "array-index") {
    return !hasSensitiveSegmentPrefix(path, index, metadata, true);
  }
  if (kind === "invalid-record-key") {
    return false;
  }
  if (
    classifyConfigSchemaPathSegment(metadata.schema, path.slice(0, index), "0") === "array-index"
  ) {
    return false;
  }
  return metadata.wildcardHintPaths.some(
    (hintParts) =>
      hintParts[index] === "*" &&
      hintParts.slice(index + 1).some((part) => part !== "*") &&
      hintParts
        .slice(0, index)
        .every((part, partIndex) => part === "*" || part === path[partIndex]),
  );
}

function matchesHintPath(pattern: readonly string[], path: readonly string[]): boolean {
  return (
    pattern.length === path.length &&
    pattern.every((part, index) => part === "*" || part === path[index])
  );
}

function hasSensitiveConfigValue(
  path: string[],
  value: unknown,
  metadata: SystemAgentConfigRedactionMetadata,
): boolean {
  if (isUnknownDynamicOwnerPath(path, metadata)) {
    return true;
  }
  const sensitivity = classifyConfigPath(path, metadata);
  if (
    sensitivity === "always" ||
    (sensitivity === "url" &&
      typeof value === "string" &&
      redactSensitiveUrlLikeString(value) !== value)
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((entry, index) =>
      hasSensitiveConfigValue([...path, String(index)], entry, metadata),
    );
  }
  if (value && typeof value === "object") {
    return Object.entries(value).some(([key, entry]) =>
      hasSensitiveConfigValue([...path, key], entry, metadata),
    );
  }
  return false;
}

export function isSystemAgentSensitiveConfigValue(path: string, value: unknown): boolean {
  let parsedPath: string[];
  try {
    parsedPath = parseConfigSetPath(path);
  } catch {
    return true;
  }
  const parsedValue = typeof value === "string" ? parseConfigSetValue(value, false) : value;
  return hasSensitiveConfigValue(
    parsedPath,
    parsedValue,
    resolveSystemAgentConfigRedactionMetadata(),
  );
}

function classifyConfigPath(
  path: string[],
  metadata: SystemAgentConfigRedactionMetadata,
): "always" | "url" | undefined {
  const { uiHints } = metadata;
  const canonicalPath = path.join(".");
  const sensitiveHint = resolveConfigUiHint(
    path,
    uiHints,
    true,
    (candidate) => candidate.sensitive !== undefined,
  );
  if (sensitiveHint?.sensitive === true || isSensitiveConfigPath(canonicalPath)) {
    return "always";
  }
  const hint = resolveConfigUiHint(path, uiHints);
  return hasSensitiveUrlHintTag(hint) || isSensitiveUrlConfigPath(canonicalPath)
    ? "url"
    : undefined;
}

function hasSensitiveSegmentPrefix(
  parsedPath: readonly string[],
  index: number,
  metadata: SystemAgentConfigRedactionMetadata,
  hintsOnly = false,
): boolean {
  const segment = parsedPath[index];
  if (segment === undefined) {
    return false;
  }
  for (let end = 1; end < segment.length; end += 1) {
    const prefixPath = [...parsedPath.slice(0, index), segment.slice(0, end)];
    const canonicalPath = prefixPath.join(".");
    if (
      (!hintsOnly &&
        (isSensitiveConfigPath(canonicalPath) || isSensitiveUrlConfigPath(canonicalPath))) ||
      metadata.sensitiveHintPaths.some(
        (hintPath) =>
          matchesHintPath(hintPath, prefixPath) &&
          !(hintsOnly && hintPath[index] === "*" && !segment.includes("=")),
      )
    ) {
      return true;
    }
  }
  return false;
}

function hasSensitiveContainerAssignment(path: readonly string[], index: number): boolean {
  return (
    SENSITIVE_CONFIG_CONTAINER_KEYS.has(path[index - 1] ?? "") &&
    (path[index]?.includes("=") ?? false)
  );
}

export function redactSystemAgentConfigPath(path: string): string {
  try {
    const parsedPath = parseConfigSetPath(path);
    const metadata = resolveSystemAgentConfigRedactionMetadata();
    const hasSensitivePathData = parsedPath.some(
      (segment, index) =>
        hasSensitiveContainerAssignment(parsedPath, index) ||
        (!isDynamicOwnerIdSegment(parsedPath, index) &&
          !isSchemaDynamicSegment(parsedPath, index, metadata) &&
          (segment.includes("=") ||
            (!SENSITIVE_CONFIG_CONTAINER_KEYS.has(parsedPath[index - 1] ?? "") &&
              hasSensitiveSegmentPrefix(parsedPath, index, metadata)))) ||
        (index > 0 &&
          !SENSITIVE_CONFIG_CONTAINER_KEYS.has(parsedPath[index - 1] ?? "") &&
          classifyConfigPath(parsedPath.slice(0, index), metadata) !== undefined),
    );
    return isUnknownDynamicOwnerPath(parsedPath, metadata) || hasSensitivePathData
      ? "<redacted path>"
      : path;
  } catch {
    return "<redacted path>";
  }
}

export function isSystemAgentSensitiveConfigPathEmbedding(path: string): boolean {
  let parsedPath: string[];
  try {
    parsedPath = parseConfigSetPath(path);
  } catch {
    return true;
  }
  const metadata = resolveSystemAgentConfigRedactionMetadata();
  const unknownOwner = isUnknownDynamicOwnerPath(parsedPath, metadata);
  return parsedPath.some((segment, index) => {
    if (unknownOwner && segment.includes("=")) {
      return true;
    }
    if (hasSensitiveContainerAssignment(parsedPath, index)) {
      return true;
    }
    if (
      isDynamicOwnerIdSegment(parsedPath, index) ||
      SENSITIVE_CONFIG_CONTAINER_KEYS.has(parsedPath[index - 1] ?? "") ||
      isSchemaDynamicSegment(parsedPath, index, metadata)
    ) {
      return false;
    }
    return segment.includes("=") || hasSensitiveSegmentPrefix(parsedPath, index, metadata);
  });
}

function redactUnknownDynamicOwners(
  value: unknown,
  metadata: SystemAgentConfigRedactionMetadata,
  invalidConfig: boolean,
): unknown {
  if (!isRecord(value)) {
    return value;
  }
  let result = value;
  const plugins = isRecord(value.plugins) ? value.plugins : undefined;
  if (invalidConfig && Object.hasOwn(value, "plugins") && !plugins) {
    result = { ...result, plugins: REDACTED_SENTINEL };
  }
  const entries = plugins && isRecord(plugins.entries) ? plugins.entries : undefined;
  if (invalidConfig && plugins && Object.hasOwn(plugins, "entries") && !entries) {
    result = { ...result, plugins: { ...plugins, entries: REDACTED_SENTINEL } };
  }
  if (entries) {
    let redactedEntries: Record<string, unknown> | undefined;
    for (const [pluginId, entry] of Object.entries(entries)) {
      if (!isRecord(entry) || !Object.hasOwn(entry, "config")) {
        if (invalidConfig) {
          redactedEntries ??= { ...entries };
          redactedEntries[pluginId] = REDACTED_SENTINEL;
        }
        continue;
      }
      if (metadata.pluginIds.has(normalizePluginPolicyId(pluginId))) {
        continue;
      }
      redactedEntries ??= { ...entries };
      redactedEntries[pluginId] = { ...entry, config: REDACTED_SENTINEL };
    }
    if (redactedEntries) {
      result = {
        ...result,
        plugins: { ...plugins, entries: redactedEntries },
      };
    }
  }

  const channels = isRecord(value.channels) ? value.channels : undefined;
  if (invalidConfig && Object.hasOwn(value, "channels") && !channels) {
    result = { ...result, channels: REDACTED_SENTINEL };
  }
  if (channels) {
    let redactedChannels: Record<string, unknown> | undefined;
    for (const [channelId, channelConfig] of Object.entries(channels)) {
      if (isKernelOwnedChannelConfigKey(channelId)) {
        if (invalidConfig) {
          redactedChannels ??= { ...channels };
          redactedChannels[channelId] = redactInvalidKernelChannelConfig(channelId, channelConfig);
        }
        continue;
      }
      if (metadata.channelIds.has(channelId)) {
        continue;
      }
      redactedChannels ??= { ...channels };
      redactedChannels[channelId] = REDACTED_SENTINEL;
    }
    if (redactedChannels) {
      result = { ...result, channels: redactedChannels };
    }
  }
  return result;
}

function redactInvalidKernelChannelConfig(key: string, value: unknown): unknown {
  if (key === "modelByChannel") {
    return ChannelsSchema.safeParse({ modelByChannel: value }).success ? value : REDACTED_SENTINEL;
  }
  if (key !== "defaults" || !isRecord(value)) {
    return REDACTED_SENTINEL;
  }
  return Object.fromEntries(
    Object.entries(value).map(([field, entry]) => [
      field,
      ChannelsSchema.safeParse({ defaults: { [field]: entry } }).success
        ? entry
        : REDACTED_SENTINEL,
    ]),
  );
}

export function redactSystemAgentConfig(
  value: unknown,
  source?: SystemAgentConfigRedactionSource,
): unknown {
  const metadata = resolveSystemAgentConfigRedactionMetadata(source);
  return mapNestedStrings(
    redactConfigObject(
      redactUnknownDynamicOwners(value, metadata, source?.valid === false),
      metadata.uiHints,
    ),
    (text) => (text === REDACTED_SENTINEL ? "<redacted>" : text),
  );
}
