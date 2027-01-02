import {
  hasSensitiveUrlHintTag,
  isSensitiveUrlConfigPath,
  redactSensitiveUrlLikeString,
} from "@openclaw/net-policy/redact-sensitive-url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { CHANNEL_IDS } from "../channels/ids.js";
import { getAtPath, parseConfigSetPath, parseConfigSetValue } from "../cli/config-cli-path.js";
import { isKernelOwnedChannelConfigKey } from "../config/channel-config-keys.js";
import {
  collectChannelSchemaMetadataCore,
  collectPluginSchemaMetadataCore,
} from "../config/channel-config-metadata.js";
import { resolveChannelSchemaSelection } from "../config/channel-schema-selection.js";
import { isEgressProxyHostListPath, isExactEgressProxyHost } from "../config/egress-proxy-hosts.js";
import { renderEnvTemplateToken, scanEnvTemplateTokens } from "../config/env-substitution.js";
import { isSensitiveArgvFlag, redactSensitiveArgv } from "../config/redact-argv.js";
import { REDACTED_SENTINEL, redactConfigObject } from "../config/redact-snapshot.js";
import {
  getRuntimeConfigSnapshot,
  getRuntimeConfigSourceSnapshot,
} from "../config/runtime-snapshot.js";
import {
  buildConfigSchemaCore,
  classifyConfigSchemaPathSegment,
  isConfigSchemaPureRecordPath,
  isConfigSchemaStructuredValueMismatch,
  type ConfigSchemaResponse,
} from "../config/schema.js";
import { resolveLookupChildSchema } from "../config/schema.lookup.js";
import { asSchemaObject, findWildcardHintMatch } from "../config/schema.shared.js";
import { isSensitiveConfigPath } from "../config/sensitive-paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  coerceSecretRef,
  hasLegacySecretRefExtraFields,
  parseEnvTemplateSecretRef,
} from "../config/types.secrets.js";
import { ChannelsSchema } from "../config/zod-schema.channels-config.js";
import { escapeApprovalReviewJson } from "../infra/exec-approval-text-sanitize.js";
import { LruCache } from "../infra/lru-cache.js";
import { normalizePluginId } from "../plugins/config-state.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { createPluginManifestIdNormalizer } from "../plugins/plugin-manifest-id-normalizer.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { normalizePluginPolicyId } from "../plugins/plugin-policy-id.js";
import {
  isValidSecretRef,
  SINGLE_VALUE_FILE_REF_ID,
  type SecretRef,
} from "../secrets/ref-contract.js";
import { createConfigSecretTargetPathMatcher } from "../secrets/target-registry-query.js";
import type { ConfigUiHint, ConfigUiHints } from "../shared/config-ui-hints-types.js";
import {
  parseConcreteConfigPathWithProvenance,
  type ConcreteConfigPathSegment,
} from "../shared/dot-path.js";
import { isValidHttpHeaderName } from "../shared/gateway-edge-auth-headers.js";
import { mapNestedStrings } from "../shared/map-nested-strings.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import type { SystemAgentOperation } from "./operation-types.js";

type SystemAgentConfigRedactionSource = {
  config?: OpenClawConfig;
  valid?: boolean;
};

type SystemAgentConfigRedactionMetadata = {
  schema: ConfigSchemaResponse;
  uiHints: ConfigUiHints;
  sensitiveHintPaths: readonly (readonly string[])[];
  wildcardHintPaths: readonly (readonly string[])[];
  argvPaths: readonly {
    path: readonly string[];
    normalization?: "trim-drop-empty";
  }[];
  isSecretTargetPath: (path: readonly ConcreteConfigPathSegment[]) => boolean;
  resolvePluginId: (id: string) => string;
  pluginIds: ReadonlySet<string>;
  channelIds: ReadonlySet<string>;
};

const SENSITIVE_CONFIG_CONTAINER_KEYS = new Set(["env", "headers"]);
const CORE_ARGV_PATHS = (
  [
    ["mcp", "servers", "*", "args"],
    ["nodeHost", "mcp", "servers", "*", "args"],
    ["security", "installPolicy", "exec", "args"],
    ["models", "providers", "*", "localService", "args"],
    ["tools", "media", "models", "*", "args"],
    ["tools", "links", "models", "*", "args"],
  ] as const
).map((path) => ({ path }));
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
    argvPaths: CORE_ARGV_PATHS,
    isSecretTargetPath: createConfigSecretTargetPathMatcher(),
    resolvePluginId: normalizePluginId,
    pluginIds: new Set(),
    channelIds: new Set(CHANNEL_IDS),
  };
  return baseConfigRedactionMetadata;
}

type RedactionSchemaFacts = Omit<SystemAgentConfigRedactionMetadata, "isSecretTargetPath">;

const metadataConfigRedaction = new WeakMap<
  PluginMetadataSnapshot,
  {
    byConfig: WeakMap<object, SystemAgentConfigRedactionMetadata>;
    bySelection: LruCache<RedactionSchemaFacts>;
  }
>();

function buildRedactionSchemaFacts(
  snapshot: PluginMetadataSnapshot,
  selection: ReadonlySet<string> | undefined,
): RedactionSchemaFacts {
  const plugins = collectPluginSchemaMetadataCore(snapshot.manifestRegistry);
  const channels = collectChannelSchemaMetadataCore(snapshot.manifestRegistry, selection);
  const schema = buildConfigSchemaCore({ plugins, channels });
  const uiHints = schema.uiHints;
  const resolveManifestPluginId = createPluginManifestIdNormalizer(snapshot.manifestRegistry);
  return {
    schema,
    uiHints,
    sensitiveHintPaths: collectUiHintPaths(
      uiHints,
      (hint) => hint.sensitive === true || hasSensitiveUrlHintTag(hint),
    ),
    wildcardHintPaths: collectUiHintPaths(uiHints, (_hint, parts) => parts.includes("*")),
    argvPaths: [
      ...CORE_ARGV_PATHS,
      ...plugins.flatMap((plugin) =>
        (plugin.configArgvPaths ?? []).map((entry) => ({
          path: ["plugins", "entries", plugin.id.trim(), "config"].concat(
            (typeof entry === "string" ? entry : entry.path).split("."),
          ),
          normalization: typeof entry === "string" ? undefined : entry.normalization,
        })),
      ),
    ],
    resolvePluginId: (id: string) => resolveManifestPluginId(normalizePluginId(id)),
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
}

function resolveMetadataConfigRedaction(
  snapshot: PluginMetadataSnapshot,
  config?: OpenClawConfig,
): SystemAgentConfigRedactionMetadata {
  let cache = metadataConfigRedaction.get(snapshot);
  if (!cache) {
    cache = { byConfig: new WeakMap(), bySelection: new LruCache(2) };
    metadataConfigRedaction.set(snapshot, cache);
  }
  const cached = cache.byConfig.get(config ?? snapshot);
  if (cached) {
    return cached;
  }
  const selection = config && resolveChannelSchemaSelection(snapshot.manifestRegistry, config);
  const key = JSON.stringify([...(selection ?? [])]);
  let facts = cache.bySelection.get(key);
  if (!facts) {
    facts = buildRedactionSchemaFacts(snapshot, selection);
    cache.bySelection.set(key, facts);
  }
  const metadata = {
    ...facts,
    isSecretTargetPath: createConfigSecretTargetPathMatcher({
      config,
      manifestRegistry: snapshot.manifestRegistry,
    }),
  };
  cache.byConfig.set(config ?? snapshot, metadata);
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

function resolveConfigMetadataPath(
  path: readonly string[],
  metadata: SystemAgentConfigRedactionMetadata,
): readonly string[];
function resolveConfigMetadataPath(
  path: readonly ConcreteConfigPathSegment[],
  metadata: SystemAgentConfigRedactionMetadata,
): readonly ConcreteConfigPathSegment[];
function resolveConfigMetadataPath(
  path: readonly ConcreteConfigPathSegment[],
  metadata: SystemAgentConfigRedactionMetadata,
): readonly ConcreteConfigPathSegment[] {
  const pluginId = path[2];
  if (
    path[0] !== "plugins" ||
    path[1] !== "entries" ||
    typeof pluginId !== "string" ||
    !pluginId ||
    path[3] !== "config"
  ) {
    return path;
  }
  const ownerId = metadata.resolvePluginId(pluginId);
  return ownerId === pluginId ? path : [path[0], path[1], ownerId, ...path.slice(3)];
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
    return !metadata.pluginIds.has(normalizePluginPolicyId(metadata.resolvePluginId(pluginId)));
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

function contextualArgsConfigPathKind(
  authoredPath: readonly string[],
  metadata: SystemAgentConfigRedactionMetadata,
): "array" | "entry" | undefined {
  const path = resolveConfigMetadataPath(authoredPath, metadata);
  for (const { path: pattern } of metadata.argvPaths) {
    if (matchesHintPath(pattern, path.slice(0, pattern.length))) {
      return path.length === pattern.length ? "array" : "entry";
    }
  }
  return undefined;
}

function configArgvTemplateFlagKind(arg: string): "inline" | "separate" | undefined {
  let offset = 0;
  let literal = "";
  let prefix: string | undefined;
  for (const token of scanEnvTemplateTokens(arg)) {
    const rendered = renderEnvTemplateToken(token);
    const authored = token.kind === "escaped" ? `$${rendered}` : rendered;
    const start = arg.indexOf(authored, offset);
    literal += arg.slice(offset, start);
    if (token.kind === "escaped") {
      literal += rendered;
    } else {
      prefix ??= literal;
    }
    offset = start + authored.length;
  }
  literal += arg.slice(offset);
  if (
    prefix === undefined ||
    prefix.includes("=") ||
    !(prefix === "" || prefix === "-" || prefix.startsWith("--"))
  ) {
    return undefined;
  }
  return literal.includes("=") ? "inline" : "separate";
}

function redactConfigArgv(
  argv: readonly string[],
  path: readonly string[],
  metadata: SystemAgentConfigRedactionMetadata,
): string[] {
  const trimDropEmpty = metadata.argvPaths.some(
    (entry) => entry.normalization === "trim-drop-empty" && matchesHintPath(entry.path, path),
  );
  const redacted = redactSensitiveArgv(argv, "<redacted>");
  const redactNextValue = (index: number) => {
    for (let next = index + 1; next < argv.length; next += 1) {
      redacted[next] = "<redacted>";
      if (!trimDropEmpty || argv[next]?.trim()) {
        break;
      }
    }
  };
  for (const [index, arg] of argv.entries()) {
    const normalized = trimDropEmpty ? arg.trim() : arg;
    if (isSensitiveArgvFlag(normalized)) {
      if (normalized.includes("=")) {
        if (redacted[index] !== "<redacted>") {
          redacted[index] = `${arg.slice(0, arg.indexOf("=") + 1)}<redacted>`;
        }
      } else {
        redactNextValue(index);
      }
      continue;
    }
    const kind = configArgvTemplateFlagKind(normalized);
    if (kind) {
      redacted[index] = "<redacted>";
      if (kind === "separate") {
        redactNextValue(index);
      }
    }
  }
  return redacted;
}

function isReviewableConfigSecretRef(ref: SecretRef): boolean {
  return (
    isValidSecretRef(ref) &&
    (ref.source === "env" ||
      ref.source === "store" ||
      (ref.source === "file" && ref.id === SINGLE_VALUE_FILE_REF_ID))
  );
}

function configObjectSecretRef(value: unknown): SecretRef | null {
  return isRecord(value) ? coerceSecretRef(value) : null;
}

function isEgressProxyHostList(value: unknown): boolean {
  return Array.isArray(value) && value.every(isExactEgressProxyHost);
}

function hasSensitiveConfigValue(
  authoredPath: readonly string[],
  value: unknown,
  metadata: SystemAgentConfigRedactionMetadata,
  contextualArgvEntry = false,
): boolean {
  const path = resolveConfigMetadataPath(authoredPath, metadata);
  if (isEgressProxyHostListPath(path.join("."))) {
    return !isEgressProxyHostList(value);
  }
  const argvPath = contextualArgsConfigPathKind(path, metadata);
  if (argvPath === "entry" && !contextualArgvEntry) {
    return true;
  }
  if (argvPath === "array") {
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
      return true;
    }
    if (redactConfigArgv(value, path, metadata).some((entry, index) => entry !== value[index])) {
      return true;
    }
  }
  const secretRef = isConfigRecordDestination(path, metadata) ? null : configObjectSecretRef(value);
  if (
    secretRef &&
    (!isReviewableConfigSecretRef(secretRef) || hasLegacySecretRefExtraFields(value))
  ) {
    return true;
  }
  if (
    isUnknownDynamicOwnerPath(path, metadata) ||
    hasSensitiveConfigPathEmbedding(path, metadata)
  ) {
    return true;
  }
  if (isConfigSchemaStructuredValueMismatch(metadata.schema, path, value)) {
    return true;
  }
  const sensitivity = classifyConfigPath(path, metadata);
  if (
    sensitivity === "always" ||
    (sensitivity === "url" &&
      (typeof value !== "string" || redactSensitiveUrlLikeString(value) !== value))
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((entry, index) =>
      hasSensitiveConfigValue([...path, String(index)], entry, metadata, argvPath === "array"),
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

function configReviewHintPath(
  path: readonly string[],
  metadata: SystemAgentConfigRedactionMetadata,
): string {
  const result: string[] = [];
  for (const [index, segment] of path.entries()) {
    const kind = classifyConfigSchemaPathSegment(metadata.schema, path.slice(0, index), segment);
    const pureRecord = isConfigSchemaPureRecordPath(metadata.schema, result);
    const namedOwner =
      isSchemaDynamicSegment(path, index, metadata) &&
      metadata.wildcardHintPaths.some(
        (hint) =>
          hint[index] === "*" &&
          hint.slice(index + 1).some((part) => part !== "*") &&
          hint.slice(0, index).every((part, at) => part === "*" || part === path[at]),
      );
    result.push(
      !isSensitiveConfigContainerKey(path, index) &&
        (kind === "array-index" || (kind === "record-key" && pureRecord) || namedOwner)
        ? "*"
        : segment,
    );
  }
  return result.join(".");
}

function isConfigRecordDestination(
  parts: readonly string[],
  metadata: SystemAgentConfigRedactionMetadata,
): boolean {
  return isConfigSchemaPureRecordPath(metadata.schema, parts);
}

function describeConfigStringReferences(value: string, allowShorthand = false): string | undefined {
  if ((allowShorthand || value.startsWith("${")) && parseEnvTemplateSecretRef(value)) {
    return value;
  }
  const references = scanEnvTemplateTokens(value)
    .filter((token) => token.kind === "substitution")
    .map((token) =>
      renderEnvTemplateToken({
        ...token,
        ...(token.defaultValue === undefined ? {} : { defaultValue: "<redacted>" }),
      }),
    );
  return references.length > 0
    ? `<redacted; environment references: ${references.join(", ")}>`
    : undefined;
}

const CONFIG_SECRET_REF_FIELDS = ["source", "provider", "id"];

function parseConfigReviewPath(
  path: string,
  metadata: SystemAgentConfigRedactionMetadata,
): ConcreteConfigPathSegment[] {
  const { tokens, quotedNumericSegments } = parseConcreteConfigPathWithProvenance(path);
  const parts = tokens.map(String);
  const source = getRuntimeConfigSourceSnapshot() ?? getRuntimeConfigSnapshot();
  return tokens.map((token, index) => {
    const parentPath = parts.slice(0, index);
    const parent = getAtPath(source, parentPath).value;
    const segment = String(token);
    if (Array.isArray(parent)) {
      return parseConfigPathArrayIndex(segment) ?? token;
    }
    if (isRecord(parent)) {
      return segment;
    }
    const kind = classifyConfigSchemaPathSegment(
      metadata.schema,
      resolveConfigMetadataPath(parentPath, metadata),
      segment,
    );
    if (kind === "array-index" && !quotedNumericSegments.has(index)) {
      return parseConfigPathArrayIndex(segment) ?? token;
    }
    return kind === "record-key" || kind === "property" ? segment : token;
  });
}

export function isSystemAgentConfigTextTarget(path: string, value: string): boolean {
  const metadata = resolveSystemAgentConfigRedactionMetadata();
  let tokens: readonly ConcreteConfigPathSegment[];
  try {
    tokens = resolveConfigMetadataPath(parseConfigReviewPath(path, metadata), metadata);
  } catch {
    return false;
  }
  if (metadata.isSecretTargetPath(tokens)) {
    return false;
  }
  const parts = tokens.map(String);
  let schema = asSchemaObject(metadata.schema.schema);
  for (const part of parts) {
    schema = schema && resolveLookupChildSchema(schema, part);
  }
  const type = schema?.type;
  if (type === undefined) {
    return !isConfigSchemaStructuredValueMismatch(metadata.schema, parts, value);
  }
  return type === "string" || (Array.isArray(type) && type.includes("string"));
}

function isPartialConfigSecretRefPath(
  tokens: readonly ConcreteConfigPathSegment[],
  metadata: SystemAgentConfigRedactionMetadata,
): boolean {
  return (
    CONFIG_SECRET_REF_FIELDS.includes(String(tokens.at(-1) ?? "")) &&
    metadata.isSecretTargetPath(tokens.slice(0, -1))
  );
}

export function formatSystemAgentConfigReviewPath(path: string): string {
  return escapeApprovalReviewJson(path) === path && !/[\\\n]/.test(path)
    ? path
    : escapeApprovalReviewJson(JSON.stringify(path));
}

type ConfigApprovalRetry = "arguments" | "reference" | "provider";

const LOCAL_REFERENCE_HELP =
  "For a private file or exec reference, an administrator on the Gateway host can use openclaw config set locally with --ref-source, --ref-provider, and --ref-id. See https://docs.openclaw.ai/cli/config#config-set-modes.";

export function formatSystemAgentConfigApprovalRefusal(
  operation: SystemAgentOperation,
  retry?: ConfigApprovalRetry,
): string {
  switch (retry) {
    case "provider":
      return `No change was made. Ordinary approvals can’t safely display this secret provider or reference. For model sign-in, send \`configure model provider <id>\` or use a credential already in the Gateway’s secret store. Keep API keys out of chat. Configure new resolvers on the Gateway host. ${LOCAL_REFERENCE_HELP}`;
    case "arguments":
      return "No change was made. Retry with config set and the complete updated args list so the command and its credential arguments can be reviewed together.";
    case "reference":
      return `No change was made. Retry with config set-ref and the complete SecretRef source, provider, and id so its target can be reviewed. ${LOCAL_REFERENCE_HELP}`;
    default:
      return operation.kind === "config-unset"
        ? "This configuration change includes details that ordinary approvals can’t safely display. No change was made. An admin with access to the computer running OpenClaw can inspect the configuration and use openclaw config unset locally."
        : "This configuration change includes details that ordinary approvals can’t safely display. No change was made. An admin with access to the computer running OpenClaw can inspect the configuration and use openclaw config set locally. For a SecretRef, use --ref-source, --ref-provider, and --ref-id. See https://docs.openclaw.ai/cli/config#config-set-modes.";
  }
}

export function describeSystemAgentConfigApproval(
  operation: SystemAgentOperation,
): { description: string } | { unavailable: true; retry?: ConfigApprovalRetry } | undefined {
  if (operation.kind !== "config-unset") {
    return describeConfigApproval(operation);
  }
  try {
    return describeConfigApproval(operation);
  } catch {
    return { unavailable: true };
  }
}

function describeConfigApproval(
  operation: SystemAgentOperation,
): ReturnType<typeof describeSystemAgentConfigApproval> {
  if (
    operation.kind !== "config-set" &&
    operation.kind !== "config-set-ref" &&
    operation.kind !== "config-unset"
  ) {
    return undefined;
  }
  const metadata = resolveSystemAgentConfigRedactionMetadata();
  let unavailable = false;
  let argumentsRequired = false;
  const project = (
    tokens: ConcreteConfigPathSegment[],
    value: unknown,
    inheritedSensitive = false,
  ): unknown => {
    const metadataTokens = resolveConfigMetadataPath(tokens, metadata);
    const parts = metadataTokens.map(String);
    if (hasSensitiveConfigPathData(parts, metadata)) {
      unavailable = true;
      return "<redacted>";
    }
    if (isEgressProxyHostListPath(parts.join("."))) {
      if (isEgressProxyHostList(value)) {
        return value;
      }
      unavailable = true;
      return "<redacted>";
    }
    const hint = resolveConfigUiHint(
      parts,
      metadata.uiHints,
      true,
      (entry) => entry.sensitive !== undefined,
    );
    const canonicalPath = configReviewHintPath(parts, metadata);
    const sensitive =
      inheritedSensitive || hint?.sensitive === true || isSensitiveConfigPath(canonicalPath);
    if (contextualArgsConfigPathKind(parts, metadata) === "array") {
      if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
        if (parts[0] === "plugins" && parts[1] === "entries") {
          argumentsRequired = true;
        }
        return "<redacted>";
      }
      if (classifyConfigPath(parts, metadata) === "url") {
        return "<redacted>";
      }
      return redactConfigArgv(value, parts, metadata).map((entry, index) => {
        const original = value[index];
        const references =
          original !== undefined && original !== entry
            ? describeConfigStringReferences(original)
            : undefined;
        return project(
          [...tokens, index],
          references ? entry.replace("<redacted>", references) : entry,
          sensitive,
        );
      });
    }
    if (isConfigSchemaStructuredValueMismatch(metadata.schema, parts, value)) {
      return "<redacted>";
    }
    const recordDestination = isConfigRecordDestination(parts, metadata);
    const candidateRef = recordDestination ? null : configObjectSecretRef(value);
    const secretRef =
      candidateRef && metadata.isSecretTargetPath(metadataTokens) ? candidateRef : null;
    if (secretRef) {
      if (!isReviewableConfigSecretRef(secretRef) || hasLegacySecretRefExtraFields(value)) {
        unavailable = true;
        return "<redacted>";
      }
      if (
        !CONFIG_SECRET_REF_FIELDS.some(
          (field) => resolveConfigUiHint([...parts, field], metadata.uiHints)?.sensitive === true,
        )
      ) {
        return value;
      }
    }
    if (
      !recordDestination &&
      typeof value === "string" &&
      (value.startsWith("${") ||
        (value.trimStart().startsWith("$") && metadata.isSecretTargetPath(metadataTokens))) &&
      parseEnvTemplateSecretRef(value)
    ) {
      return value;
    }
    if (classifyConfigPath(parts, metadata) === "url" && typeof value !== "string") {
      return "<redacted>";
    }
    if (Array.isArray(value)) {
      return value.map((entry, index) => project([...tokens, index], entry, sensitive));
    }
    if (isRecord(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
          key,
          project([...tokens, key], entry, sensitive),
        ]),
      );
    }
    if (sensitive) {
      return typeof value === "string"
        ? (describeConfigStringReferences(
            value,
            value.trimStart().startsWith("$") && metadata.isSecretTargetPath(metadataTokens),
          ) ?? "<redacted>")
        : "<redacted>";
    }
    if (
      typeof value === "string" &&
      (hasSensitiveUrlHintTag(resolveConfigUiHint(parts, metadata.uiHints)) ||
        isSensitiveUrlConfigPath(canonicalPath))
    ) {
      const redacted = redactSensitiveUrlLikeString(value);
      const references = redacted !== value ? describeConfigStringReferences(value) : undefined;
      return references ? `${redacted} ${references}` : redacted;
    }
    return value;
  };
  let tokens: ConcreteConfigPathSegment[];
  try {
    tokens = parseConfigReviewPath(operation.path, metadata);
  } catch {
    return { unavailable: true };
  }
  const metadataTokens = resolveConfigMetadataPath(tokens, metadata);
  const parts = metadataTokens.map(String);
  if (contextualArgsConfigPathKind(parts, metadata) === "entry") {
    return { unavailable: true, retry: "arguments" };
  }
  if (isPartialConfigSecretRefPath(metadataTokens, metadata)) {
    return { unavailable: true, retry: "reference" };
  }
  const hiddenTarget = () =>
    operation.kind !== "config-unset" &&
    parts[1] === "providers" &&
    (parts[0] === "secrets" ||
      (parts[0] === "models" && (parts.length === 3 || parts[3] === "apiKey")))
      ? ({ unavailable: true, retry: "provider" } as const)
      : ({ unavailable: true } as const);
  if (hasSensitiveConfigPathData(parts, metadata)) {
    return hiddenTarget();
  }
  let projected: unknown;
  if (operation.kind === "config-set-ref") {
    const ref: SecretRef = {
      source: operation.secret === undefined ? operation.source : "store",
      provider: operation.provider ?? "default",
      id: operation.id,
    };
    if (!isReviewableConfigSecretRef(ref)) {
      return hiddenTarget();
    }
    projected = project(tokens, ref);
  } else if (operation.kind === "config-set") {
    projected = project(tokens, parseConfigSetValue(operation.value, false));
  }
  const currentCommandPath = [...tokens.slice(0, -1), "command"];
  const currentCommand =
    contextualArgsConfigPathKind(parts, metadata) === "array"
      ? getAtPath(
          getRuntimeConfigSourceSnapshot() ?? getRuntimeConfigSnapshot(),
          currentCommandPath.map(String),
        ).value
      : undefined;
  const commandContext =
    typeof currentCommand === "string"
      ? `\nCurrent command: ${escapeApprovalReviewJson(JSON.stringify(project(currentCommandPath, currentCommand)))}`
      : "";
  if (unavailable) {
    return hiddenTarget();
  }
  if (argumentsRequired) {
    return { unavailable: true, retry: "arguments" };
  }
  if (operation.kind === "config-unset") {
    return {
      description: `remove config ${formatSystemAgentConfigReviewPath(operation.path)}${commandContext}`,
    };
  }
  if (operation.kind === "config-set-ref" && operation.secret !== undefined) {
    const provider = operation.provider
      ? `store provider ${JSON.stringify(operation.provider)}`
      : "the existing or default store provider";
    return {
      description: escapeApprovalReviewJson(
        `save the provided secret as a new entry based on ${JSON.stringify(operation.id)} using ${provider}, then set config ${formatSystemAgentConfigReviewPath(operation.path)} to the new SecretRef`,
      ),
    };
  }
  return {
    description: `set config ${formatSystemAgentConfigReviewPath(operation.path)} to ${escapeApprovalReviewJson(JSON.stringify(projected))}${commandContext}`,
  };
}

function classifyConfigPath(
  path: readonly string[],
  metadata: SystemAgentConfigRedactionMetadata,
): "always" | "url" | undefined {
  const { uiHints } = metadata;
  const canonicalPath = configReviewHintPath(path, metadata);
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
  if (
    segment === undefined ||
    (!hintsOnly &&
      classifyConfigSchemaPathSegment(metadata.schema, parsedPath.slice(0, index), segment) ===
        "property")
  ) {
    return false;
  }
  const parentPath = hintsOnly
    ? parsedPath.slice(0, index).join(".")
    : configReviewHintPath(parsedPath.slice(0, index), metadata);
  for (let end = 1; end < segment.length; end += 1) {
    const prefixPath = [...parsedPath.slice(0, index), segment.slice(0, end)];
    const canonicalPath = parentPath
      ? `${parentPath}.${segment.slice(0, end)}`
      : segment.slice(0, end);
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

function isCoreConfigContainerKey(path: readonly string[], index: number, key: string): boolean {
  return (
    path[index - 1] === key &&
    classifyConfigSchemaPathSegment(
      getBaseConfigRedactionMetadata().schema,
      path.slice(0, index - 1),
      key,
    ) === "property"
  );
}

function isHeaderConfigContainerKey(path: readonly string[], index: number): boolean {
  return (
    isCoreConfigContainerKey(path, index, "headers") ||
    (index === 3 && path[0] === "gateway" && path[1] === "remote" && path[2] === "edgeAuth")
  );
}

function isSensitiveConfigContainerKey(path: readonly string[], index: number): boolean {
  return (
    SENSITIVE_CONFIG_CONTAINER_KEYS.has(path[index - 1] ?? "") ||
    isHeaderConfigContainerKey(path, index)
  );
}

function hasSensitiveContainerAssignment(
  path: readonly string[],
  index: number,
  metadata: SystemAgentConfigRedactionMetadata,
): boolean {
  const environmentKey =
    isCoreConfigContainerKey(path, index, "env") ||
    (index === 2 && path[0] === "env" && path[1] === "vars");
  const sensitiveContainerKey = isSensitiveConfigContainerKey(path, index);
  const ownerSensitiveContainer =
    sensitiveContainerKey &&
    resolveConfigUiHint(
      path.slice(0, index),
      metadata.uiHints,
      true,
      (hint) => hint.sensitive !== undefined,
    )?.sensitive === true;
  const headerKey =
    isHeaderConfigContainerKey(path, index) ||
    (path[index - 1] === "headers" && ownerSensitiveContainer);
  return (
    ((environmentKey || headerKey) && /[=\s]|:\s/.test(path[index] ?? "")) ||
    (headerKey && !isValidHttpHeaderName(path[index] ?? "")) ||
    (path[index]?.includes("=") === true && ownerSensitiveContainer)
  );
}

function hasSensitiveConfigPathData(
  parsedPath: readonly string[],
  metadata: SystemAgentConfigRedactionMetadata,
): boolean {
  if (isEgressProxyHostListPath(parsedPath.join("."))) {
    return false;
  }
  return (
    isUnknownDynamicOwnerPath(parsedPath, metadata) ||
    parsedPath.some(
      (segment, index) =>
        hasSensitiveContainerAssignment(parsedPath, index, metadata) ||
        (!isDynamicOwnerIdSegment(parsedPath, index) &&
          !isSchemaDynamicSegment(parsedPath, index, metadata) &&
          (segment.includes("=") ||
            (!isSensitiveConfigContainerKey(parsedPath, index) &&
              hasSensitiveSegmentPrefix(parsedPath, index, metadata)))) ||
        (index > 0 &&
          !isSensitiveConfigContainerKey(parsedPath, index) &&
          !(
            contextualArgsConfigPathKind(parsedPath.slice(0, index), metadata) === "array" &&
            parseConfigPathArrayIndex(segment) !== undefined
          ) &&
          classifyConfigPath(parsedPath.slice(0, index), metadata) !== undefined),
    )
  );
}

export function redactSystemAgentConfigPath(path: string): string {
  try {
    const metadata = resolveSystemAgentConfigRedactionMetadata();
    return hasSensitiveConfigPathData(
      resolveConfigMetadataPath(parseConfigSetPath(path), metadata),
      metadata,
    )
      ? "<redacted path>"
      : path;
  } catch {
    return "<redacted path>";
  }
}

function hasSensitiveConfigPathEmbedding(
  parsedPath: readonly string[],
  metadata: SystemAgentConfigRedactionMetadata,
): boolean {
  const unknownOwner = isUnknownDynamicOwnerPath(parsedPath, metadata);
  return parsedPath.some((segment, index) => {
    if (unknownOwner && segment.includes("=")) {
      return true;
    }
    if (hasSensitiveContainerAssignment(parsedPath, index, metadata)) {
      return true;
    }
    if (
      isDynamicOwnerIdSegment(parsedPath, index) ||
      isSensitiveConfigContainerKey(parsedPath, index) ||
      isSchemaDynamicSegment(parsedPath, index, metadata)
    ) {
      return false;
    }
    return segment.includes("=") || hasSensitiveSegmentPrefix(parsedPath, index, metadata);
  });
}

export function isSystemAgentSensitiveConfigPathEmbedding(path: string): boolean {
  let parsedPath: string[];
  try {
    parsedPath = parseConfigSetPath(path);
  } catch {
    return true;
  }
  const metadata = resolveSystemAgentConfigRedactionMetadata();
  return hasSensitiveConfigPathEmbedding(resolveConfigMetadataPath(parsedPath, metadata), metadata);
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
