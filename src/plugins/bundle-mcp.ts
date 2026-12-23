import path from "node:path";
import { isStringArray, isStringRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveMcpTransportConfig } from "../agents/mcp-transport-config.js";
import {
  resolveConfiguredMcpTransport,
  resolveOpenClawMcpTransportAlias,
} from "../config/mcp-config-normalize.js";
import { applyMergePatch } from "../config/merge-patch.js";
import { getPluginInstallRecordMapEntry } from "../config/plugin-install-record-map.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { isPathInside, normalizeWindowsPathForComparison } from "../infra/path-guards.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { isRecord, resolveUserPath } from "../utils.js";
import { extractBundleServerMap, readBundleJsonObject } from "./bundle-config-shared.js";
import { BUNDLE_MANIFEST_PATHS, resolveBundleComponentPaths } from "./bundle-manifest.js";
import type {
  BundleMcpConfig,
  BundleMcpDataDirOwnership,
  BundleMcpServerConfig,
  EnabledBundleMcpConfigResult,
} from "./bundle-mcp.types.js";
import { normalizePluginsConfig, resolveEffectivePluginActivationState } from "./config-state.js";
import { getGatewayPluginMetadataSnapshot } from "./current-plugin-metadata-state.js";
import { computeDeclaredSurfaceHash } from "./declared-surface-hash.js";
import { encodePluginInstallDirName } from "./install-paths.js";
import { resolveActivePluginInstallRoots } from "./install-root-context.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "./installed-plugin-index-record-reader.js";
import type { PluginManifestRecord, PluginManifestRegistry } from "./manifest-registry.js";
import type { PluginBundleFormat } from "./manifest-types.js";
import { pluginCacheExistsSync, pluginCacheRealpathSync } from "./plugin-cache-files.js";
import { loadPluginManifestRegistryForPluginRegistry } from "./plugin-registry-contributions.js";

type BundleMcpRuntimeConfig = BundleMcpConfig & {
  prepareDataDirsByServer: Record<string, BundleMcpDataDirOwnership | null>;
};

type LoadedBundleMcpConfig = {
  config: BundleMcpRuntimeConfig;
  fallbackServers?: BundleMcpConfig["mcpServers"];
  diagnostics: string[];
};

type BundleMcpRuntimeSupport = {
  supportedServerNames: string[];
  stdioServerNames: string[];
  unsupportedServerNames: string[];
  diagnostics: string[];
};

const CLAUDE_PLUGIN_ROOT_PLACEHOLDER = "${CLAUDE_PLUGIN_ROOT}";
const AGENT_PLUGIN_ROOT_PLACEHOLDER = "${PLUGIN_ROOT}";
const AGENT_PLUGIN_DATA_PLACEHOLDER = "${PLUGIN_DATA}";
const AGENT_MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const BUNDLE_PLACEHOLDER_PATTERN = /\$\{(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT|PLUGIN_DATA)\}/g;
const AGENT_MCP_TOP_LEVEL_KEYS = new Set(["$schema", "mcpServers"]);
const AGENT_STDIO_KEYS = new Set(["type", "command", "args", "env", "cwd"]);
const AGENT_HTTP_KEYS = new Set(["type", "url", "headers"]);

function resolveBundleMcpConfigPaths(params: {
  raw: Record<string, unknown>;
  rootDir: string;
  bundleFormat: PluginBundleFormat;
}): string[] {
  if (params.bundleFormat === "agent") {
    return pluginCacheExistsSync(path.join(params.rootDir, "mcp.json")) ? ["mcp.json"] : [];
  }
  return resolveBundleComponentPaths(params.raw.mcpServers, params.rootDir, [".mcp.json"]);
}

export function extractMcpServerMap(raw: unknown): Record<string, BundleMcpServerConfig> {
  return normalizeImportedMcpServers(extractBundleServerMap(raw, ["mcpServers", "servers"]));
}

function normalizeImportedMcpServers(servers: Record<string, BundleMcpServerConfig>) {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      const type = normalizeLowercaseStringOrEmpty(server.type);
      const importedTransport = type === "stdio" ? "stdio" : resolveOpenClawMcpTransportAlias(type);
      if (!importedTransport) {
        return [
          name,
          type ? { ...server, transport: resolveConfiguredMcpTransport(server) ?? type } : server,
        ];
      }
      const { type: _type, ...canonical } = server;
      return [
        name,
        { ...canonical, transport: resolveConfiguredMcpTransport(server) ?? importedTransport },
      ];
    }),
  );
}

function isExplicitRelativePath(value: string): boolean {
  return value === "." || value === ".." || value.startsWith("./") || value.startsWith("../");
}

function expandBundleRootPlaceholders(params: {
  value: string;
  rootDir: string;
  pluginDataDir?: string;
}): string {
  return params.value.replace(BUNDLE_PLACEHOLDER_PATTERN, (placeholder) => {
    if (
      placeholder === CLAUDE_PLUGIN_ROOT_PLACEHOLDER ||
      (placeholder === AGENT_PLUGIN_ROOT_PLACEHOLDER && params.pluginDataDir)
    ) {
      return params.rootDir;
    }
    return params.pluginDataDir ?? placeholder;
  });
}

function normalizeExpandedAbsolutePath(value: string): string {
  return path.isAbsolute(value) ? path.normalize(value) : value;
}

function absolutizeBundleMcpServer(params: {
  rootDir: string;
  baseDir: string;
  server: BundleMcpServerConfig;
  pluginDataDir?: string;
}): BundleMcpServerConfig {
  const next: BundleMcpServerConfig = { ...params.server };
  const expand = (value: string) =>
    expandBundleRootPlaceholders({
      value,
      rootDir: params.rootDir,
      pluginDataDir: params.pluginDataDir,
    });
  const resolveArgument = (value: unknown) => {
    if (typeof value !== "string") {
      return value;
    }
    const expanded = expand(value);
    return isExplicitRelativePath(expanded)
      ? path.resolve(params.baseDir, expanded)
      : normalizeExpandedAbsolutePath(expanded);
  };

  if (
    typeof next.command === "string" &&
    typeof next.cwd !== "string" &&
    typeof next.workingDirectory !== "string"
  ) {
    next.cwd = params.baseDir;
  }

  if (typeof next.command === "string") {
    next.command = resolveArgument(next.command);
  }

  const cwd = next.cwd;
  if (typeof cwd === "string") {
    const expanded = expand(cwd);
    next.cwd = path.isAbsolute(expanded) ? expanded : path.resolve(params.baseDir, expanded);
  }

  const workingDirectory = next.workingDirectory;
  if (typeof workingDirectory === "string") {
    const expanded = expand(workingDirectory);
    next.workingDirectory = path.isAbsolute(expanded)
      ? path.normalize(expanded)
      : path.resolve(params.baseDir, expanded);
  }

  if (Array.isArray(next.args)) {
    next.args = next.args.map((value) =>
      params.pluginDataDir && typeof value === "string" ? expand(value) : resolveArgument(value),
    );
  }

  if (isRecord(next.env)) {
    next.env = Object.fromEntries(
      Object.entries(next.env).map(([key, value]) => [
        key,
        typeof value === "string" ? normalizeExpandedAbsolutePath(expand(value)) : value,
      ]),
    );
  }

  if (params.pluginDataDir && typeof next.command === "string") {
    next.env = {
      ...(isRecord(next.env) ? next.env : {}),
      PLUGIN_ROOT: params.rootDir,
      PLUGIN_DATA: params.pluginDataDir,
    };
  }

  return next;
}

function hasOnlyKeys(raw: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(raw).every((key) => allowed.has(key));
}

function isValidAgentCommand(command: unknown, rootDir: string): command is string {
  if (typeof command !== "string" || command.length === 0) {
    return false;
  }
  if (command.startsWith("./")) {
    return command.length > 2 && isPathInside(rootDir, path.resolve(rootDir, command));
  }
  return !/[\s/\\]/.test(command);
}

function isValidAgentCwd(cwd: unknown, rootDir: string, pluginDataDir: string): cwd is string {
  if (typeof cwd !== "string") {
    return false;
  }
  let baseDir: string;
  if (cwd.startsWith("./")) {
    baseDir = rootDir;
  } else if (
    cwd === AGENT_PLUGIN_ROOT_PLACEHOLDER ||
    cwd.startsWith(`${AGENT_PLUGIN_ROOT_PLACEHOLDER}/`)
  ) {
    baseDir = rootDir;
  } else if (
    cwd === AGENT_PLUGIN_DATA_PLACEHOLDER ||
    cwd.startsWith(`${AGENT_PLUGIN_DATA_PLACEHOLDER}/`)
  ) {
    baseDir = pluginDataDir;
  } else {
    return false;
  }
  const expanded = expandBundleRootPlaceholders({ value: cwd, rootDir, pluginDataDir });
  return isPathInside(baseDir, path.resolve(baseDir, expanded));
}

function validateAgentMcpServer(params: {
  raw: unknown;
  rootDir: string;
  pluginDataDir: string;
}): { ok: true; server: BundleMcpServerConfig } | { ok: false; error: string } {
  if (!isRecord(params.raw) || typeof params.raw.type !== "string") {
    return { ok: false, error: "configuration must be an object with a supported type" };
  }
  const type = params.raw.type;
  if (type === "stdio") {
    if (!hasOnlyKeys(params.raw, AGENT_STDIO_KEYS)) {
      return { ok: false, error: "stdio configuration contains unknown fields" };
    }
    if (!isValidAgentCommand(params.raw.command, params.rootDir)) {
      return { ok: false, error: "stdio command must be a bare name or ./-relative path" };
    }
    if (params.raw.args !== undefined && !isStringArray(params.raw.args)) {
      return { ok: false, error: "stdio args must be an array of strings" };
    }
    if (params.raw.env !== undefined && !isStringRecord(params.raw.env)) {
      return { ok: false, error: "stdio env must contain only string values" };
    }
    if (
      isRecord(params.raw.env) &&
      (Object.hasOwn(params.raw.env, "PLUGIN_ROOT") || Object.hasOwn(params.raw.env, "PLUGIN_DATA"))
    ) {
      return { ok: false, error: "stdio env must not define PLUGIN_ROOT or PLUGIN_DATA" };
    }
    if (
      params.raw.cwd !== undefined &&
      !isValidAgentCwd(params.raw.cwd, params.rootDir, params.pluginDataDir)
    ) {
      return { ok: false, error: "stdio cwd must remain within PLUGIN_ROOT or PLUGIN_DATA" };
    }
  } else if (type === "streamable-http" || type === "sse") {
    if (!hasOnlyKeys(params.raw, AGENT_HTTP_KEYS)) {
      return { ok: false, error: `${type} configuration contains unknown fields` };
    }
    if (typeof params.raw.url !== "string" || params.raw.url.length === 0) {
      return { ok: false, error: `${type} url must be a non-empty string` };
    }
    if (params.raw.headers !== undefined && !isStringRecord(params.raw.headers)) {
      return { ok: false, error: `${type} headers must contain only string values` };
    }
  } else {
    return { ok: false, error: `unsupported type: ${type}` };
  }

  const server: BundleMcpServerConfig = { ...params.raw, transport: type };
  delete server.type;
  return { ok: true, server };
}

function resolveAgentPluginDataDir(pluginId: string): string {
  return path.join(
    resolveActivePluginInstallRoots().stateDir,
    "plugin-data",
    encodePluginInstallDirName(pluginId),
  );
}

function extractAgentMcpServerMap(params: {
  raw: Record<string, unknown>;
  pluginId: string;
  rootDir: string;
}): {
  servers: Record<string, BundleMcpServerConfig>;
  diagnostics: string[];
  pluginDataDir?: string;
} {
  if (
    params.raw.$schema !== AGENT_MCP_SCHEMA ||
    !hasOnlyKeys(params.raw, AGENT_MCP_TOP_LEVEL_KEYS) ||
    !isRecord(params.raw.mcpServers)
  ) {
    return {
      servers: {},
      diagnostics: [
        `invalid mcp.json: expected only $schema=${AGENT_MCP_SCHEMA} and object mcpServers`,
      ],
    };
  }

  const pluginDataDir = resolveAgentPluginDataDir(params.pluginId);
  const servers: Record<string, BundleMcpServerConfig> = {};
  const diagnostics: string[] = [];
  for (const [serverName, raw] of Object.entries(params.raw.mcpServers)) {
    const validated = validateAgentMcpServer({ raw, rootDir: params.rootDir, pluginDataDir });
    if (!validated.ok) {
      diagnostics.push(`invalid MCP server "${serverName}" in mcp.json: ${validated.error}`);
      continue;
    }
    servers[serverName] = validated.server;
  }
  const hasStdioServer = Object.values(servers).some((server) => server.transport === "stdio");
  if (!hasStdioServer) {
    return { servers, diagnostics };
  }
  return { servers, diagnostics, pluginDataDir };
}

function loadBundleFileBackedMcpConfig(params: {
  pluginId: string;
  rootDir: string;
  relativePath: string;
  bundleFormat: PluginBundleFormat;
}): {
  config: BundleMcpRuntimeConfig;
  diagnostics: string[];
} {
  const rootDir =
    params.bundleFormat === "agent"
      ? // SAFETY: The required Agent Plugins manifest already established this canonical root.
        pluginCacheRealpathSync(params.rootDir)!
      : path.resolve(params.rootDir);
  const absolutePath = path.resolve(rootDir, params.relativePath);
  const result = readBundleJsonObject({
    rootDir,
    relativePath: params.relativePath,
    allowMissing: params.bundleFormat !== "agent",
  });
  if (!result.ok) {
    return {
      config: { mcpServers: {}, prepareDataDirsByServer: {} },
      diagnostics: [
        result.reason === "open"
          ? result.error
          : `unable to read ${params.relativePath}: ${result.error}`,
      ],
    };
  }
  const agentLoaded =
    params.bundleFormat === "agent"
      ? extractAgentMcpServerMap({
          raw: result.raw,
          pluginId: params.pluginId,
          rootDir,
        })
      : undefined;
  const servers = agentLoaded?.servers ?? extractMcpServerMap(result.raw);
  const baseDir = path.dirname(absolutePath);
  return {
    config: {
      mcpServers: Object.fromEntries(
        Object.entries(servers).map(([serverName, server]) => [
          serverName,
          absolutizeBundleMcpServer({
            rootDir,
            baseDir,
            server,
            pluginDataDir: agentLoaded?.pluginDataDir,
          }),
        ]),
      ),
      prepareDataDirsByServer: Object.fromEntries(
        Object.entries(servers).map(([serverName, server]) => [
          serverName,
          agentLoaded?.pluginDataDir && server.transport === "stdio"
            ? { pluginId: params.pluginId, dataDir: agentLoaded.pluginDataDir }
            : null,
        ]),
      ),
    },
    diagnostics: agentLoaded?.diagnostics ?? [],
  };
}

function resolveMcpConfigEnablement(
  server: BundleMcpServerConfig,
  pluginConfig: unknown,
): BundleMcpServerConfig {
  if (!Object.hasOwn(server, "enabledByConfig")) {
    return server;
  }
  const { enabledByConfig, ...transport } = server;
  let value = pluginConfig;
  if (!isStringArray(enabledByConfig) || enabledByConfig.length === 0) {
    return { ...transport, enabled: false };
  }
  for (const key of enabledByConfig) {
    value = key && isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
  }
  return { ...transport, enabled: value === true };
}

function loadRootRelativeMcpConfig(params: {
  rootDir: string;
  mcpServers: Record<string, BundleMcpServerConfig>;
  pluginConfig?: unknown;
}): { config: BundleMcpRuntimeConfig; diagnostics: string[] } {
  const rootDir = path.resolve(params.rootDir);
  const servers = normalizeImportedMcpServers(params.mcpServers);
  return {
    config: {
      mcpServers: Object.fromEntries(
        Object.entries(servers).map(([serverName, server]) => [
          serverName,
          absolutizeBundleMcpServer({
            rootDir,
            baseDir: rootDir,
            server: resolveMcpConfigEnablement(server, params.pluginConfig),
          }),
        ]),
      ),
      prepareDataDirsByServer: Object.fromEntries(
        Object.keys(servers).map((serverName) => [serverName, null]),
      ),
    },
    diagnostics: [],
  };
}

function loadBundleMcpConfig(params: {
  pluginId: string;
  rootDir: string;
  bundleFormat: PluginBundleFormat;
}): LoadedBundleMcpConfig {
  const manifestRelativePath = BUNDLE_MANIFEST_PATHS[params.bundleFormat];
  const manifestLoaded = readBundleJsonObject({
    rootDir: params.rootDir,
    relativePath: manifestRelativePath,
    allowMissing: params.bundleFormat === "claude",
  });
  if (!manifestLoaded.ok) {
    return {
      config: { mcpServers: {}, prepareDataDirsByServer: {} },
      diagnostics: [manifestLoaded.error],
    };
  }

  let merged: BundleMcpRuntimeConfig = { mcpServers: {}, prepareDataDirsByServer: {} };
  const filePaths = resolveBundleMcpConfigPaths({
    raw: manifestLoaded.raw,
    rootDir: params.rootDir,
    bundleFormat: params.bundleFormat,
  });
  const diagnostics: string[] = [];
  for (const relativePath of filePaths) {
    const loaded = loadBundleFileBackedMcpConfig({
      pluginId: params.pluginId,
      rootDir: params.rootDir,
      relativePath,
      bundleFormat: params.bundleFormat,
    });
    diagnostics.push(...loaded.diagnostics);
    merged = applyMergePatch(merged, loaded.config) as BundleMcpRuntimeConfig;
  }

  if (params.bundleFormat !== "agent") {
    merged = applyMergePatch(
      merged,
      loadRootRelativeMcpConfig({
        rootDir: params.rootDir,
        mcpServers: extractMcpServerMap(manifestLoaded.raw.mcpServers),
      }).config,
    ) as BundleMcpRuntimeConfig;
  }

  if (params.bundleFormat === "cursor") {
    const rootMcpPath = path.resolve(params.rootDir, "mcp.json");
    if (
      pluginCacheExistsSync(rootMcpPath) &&
      !filePaths.some((relativePath) => path.resolve(params.rootDir, relativePath) === rootMcpPath)
    ) {
      const fallback = loadBundleFileBackedMcpConfig({
        pluginId: params.pluginId,
        rootDir: params.rootDir,
        relativePath: "mcp.json",
        bundleFormat: params.bundleFormat,
      });
      diagnostics.push(...fallback.diagnostics);
      return {
        config: merged,
        fallbackServers: Object.fromEntries(
          Object.entries(fallback.config.mcpServers).filter(
            ([name]) => !Object.hasOwn(merged.mcpServers, name),
          ),
        ),
        diagnostics,
      };
    }
  }

  return { config: merged, diagnostics };
}

function loadBundleDeclaredMcpConfig(params: Parameters<typeof loadBundleMcpConfig>[0]) {
  const { config, fallbackServers, diagnostics } = loadBundleMcpConfig(params);
  return { config: { mcpServers: { ...config.mcpServers, ...fallbackServers } }, diagnostics };
}

export function inspectBundleMcpRuntimeSupport(params: {
  pluginId: string;
  rootDir: string;
  bundleFormat: PluginBundleFormat;
}): BundleMcpRuntimeSupport {
  return inspectMcpServerRuntimeSupport(loadBundleDeclaredMcpConfig(params));
}

export function inspectNativePluginMcpRuntimeSupport(params: {
  rootDir: string;
  mcpServers: Record<string, BundleMcpServerConfig>;
}): BundleMcpRuntimeSupport {
  return inspectMcpServerRuntimeSupport(loadRootRelativeMcpConfig(params));
}

function inspectMcpServerRuntimeSupport(loaded: {
  config: BundleMcpConfig;
  diagnostics: string[];
}): BundleMcpRuntimeSupport {
  const supportedServerNames: string[] = [];
  const stdioServerNames: string[] = [];
  const unsupportedServerNames: string[] = [];
  for (const [serverName, server] of Object.entries(loaded.config.mcpServers)) {
    const transport = resolveMcpTransportConfig(serverName, server, { logWarnings: false });
    if (transport?.kind === "stdio") {
      supportedServerNames.push(serverName);
      stdioServerNames.push(serverName);
      continue;
    }
    if (transport?.kind === "http") {
      supportedServerNames.push(serverName);
      continue;
    }
    unsupportedServerNames.push(serverName);
  }
  return {
    supportedServerNames,
    stdioServerNames,
    unsupportedServerNames,
    diagnostics: loaded.diagnostics,
  };
}

export function loadEnabledBundleMcpConfig(params: {
  workspaceDir: string;
  cfg?: OpenClawConfig;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
}): EnabledBundleMcpConfigResult {
  const result: EnabledBundleMcpConfigResult = {
    config: { mcpServers: {} },
    diagnostics: [],
    pluginIdsByServer: {},
    prepareDataDirsByServer: {},
  };
  const normalizedPlugins = normalizePluginsConfig(params.cfg?.plugins);
  if (!normalizedPlugins.enabled) {
    return result;
  }

  const registry =
    params.manifestRegistry ??
    loadPluginManifestRegistryForPluginRegistry({
      workspaceDir: params.workspaceDir,
      config: params.cfg,
      includeDisabled: true,
    });
  const fallbackServers = new Map<string, { server: BundleMcpServerConfig; pluginId: string }>();
  const pluginsRequiringConsent = new Set<string>();
  let installRecords: Readonly<Record<string, PluginInstallRecord>> | undefined;
  const setServer = (
    name: string,
    server: BundleMcpServerConfig,
    pluginId: string,
    dataDir?: BundleMcpDataDirOwnership | null,
  ) => {
    result.config.mcpServers[name] = server;
    result.pluginIdsByServer[name] = pluginId;
    if (dataDir) {
      result.prepareDataDirsByServer[name] = dataDir;
    } else {
      delete result.prepareDataDirsByServer[name];
    }
  };

  for (const record of registry.plugins) {
    if (record.format === "bundle" ? !record.bundleFormat : !record.mcpServers) {
      continue;
    }
    const activationState = resolveEffectivePluginActivationState({
      id: record.id,
      origin: record.origin,
      channelIds: record.channels,
      config: normalizedPlugins,
      rootConfig: params.cfg,
      enabledByDefault: record.enabledByDefault,
    });
    if (!activationState.activated) {
      continue;
    }

    let loaded: LoadedBundleMcpConfig;
    if (record.format === "bundle" && record.bundleFormat) {
      loaded = loadBundleMcpConfig({
        pluginId: record.id,
        rootDir: record.rootDir,
        bundleFormat: record.bundleFormat,
      });
    } else if (record.mcpServers) {
      loaded = loadRootRelativeMcpConfig({
        rootDir: record.rootDir,
        mcpServers: record.mcpServers,
        pluginConfig: params.cfg?.plugins?.entries?.[record.id]?.config,
      });
    } else {
      continue;
    }
    for (const message of loaded.diagnostics) {
      result.diagnostics.push({ pluginId: record.id, message });
    }
    for (const [name, server] of Object.entries(loaded.config.mcpServers)) {
      if (server.enabled !== false && !isBlockedObjectKey(name)) {
        setServer(name, server, record.id, loaded.config.prepareDataDirsByServer[name]);
      }
    }

    const enabledFallback =
      loaded.fallbackServers &&
      Object.entries(loaded.fallbackServers).filter(
        ([name, server]) => server.enabled !== false && !isBlockedObjectKey(name),
      );
    if (!enabledFallback?.length) {
      continue;
    }
    let acceptedNames: string[] | undefined;
    if (
      record.origin !== "bundled" &&
      record.origin !== "workspace" &&
      !record.trustedOfficialInstall
    ) {
      installRecords ??=
        (params.manifestRegistry
          ? undefined
          : getGatewayPluginMetadataSnapshot()?.index.installRecords) ??
        loadInstalledPluginIndexInstallRecordsSync({ env: process.env });
      const installRecord = findBundleMcpInstallRecord(record, installRecords);
      if (installRecord) {
        acceptedNames = resolveAcceptedMcpServers(installRecord);
      }
    }
    for (const [name, server] of enabledFallback) {
      if (acceptedNames && !acceptedNames.includes(name)) {
        pluginsRequiringConsent.add(record.id);
      } else if (!fallbackServers.has(name)) {
        fallbackServers.set(name, { server, pluginId: record.id });
      }
    }
  }

  for (const [name, { server, pluginId }] of fallbackServers) {
    if (!Object.hasOwn(result.config.mcpServers, name)) {
      setServer(name, server, pluginId);
    }
  }
  for (const pluginId of pluginsRequiringConsent) {
    result.diagnostics.push({
      pluginId,
      message: `Plugin "${pluginId}" requires capability consent; disable and re-enable it or run \`openclaw plugins enable ${pluginId} --accept-capabilities\`.`,
    });
  }
  return result;
}

export function loadPluginDeclaredMcpServers(
  record: Pick<PluginManifestRecord, "id" | "format" | "bundleFormat" | "rootDir" | "mcpServers">,
): Record<string, BundleMcpServerConfig> {
  if (record.format === "bundle") {
    return record.bundleFormat
      ? loadBundleDeclaredMcpConfig({
          pluginId: record.id,
          rootDir: record.rootDir,
          bundleFormat: record.bundleFormat,
        }).config.mcpServers
      : {};
  }
  return record.mcpServers
    ? loadRootRelativeMcpConfig({ rootDir: record.rootDir, mcpServers: record.mcpServers }).config
        .mcpServers
    : {};
}

function findBundleMcpInstallRecord(
  record: PluginManifestRecord,
  installRecords: Readonly<Record<string, PluginInstallRecord>>,
): PluginInstallRecord | undefined {
  const realpath = (dir: string) => {
    const resolved = pluginCacheRealpathSync(resolveUserPath(dir), true);
    return resolved && process.platform === "win32"
      ? normalizeWindowsPathForComparison(resolved)
      : resolved;
  };
  const root = realpath(record.rootDir);
  if (!root) {
    return undefined;
  }
  const matchesRoot = (installRecord: PluginInstallRecord) =>
    [installRecord.installPath, installRecord.sourcePath].some((dir) => {
      const tracked = dir ? realpath(dir) : null;
      return tracked !== null && (tracked === root || isPathInside(tracked, root));
    });
  const byId = getPluginInstallRecordMapEntry(installRecords, record.id);
  return byId && matchesRoot(byId) ? byId : Object.values(installRecords).find(matchesRoot);
}

function resolveAcceptedMcpServers(record: PluginInstallRecord): string[] {
  const { acceptedSurface, acceptedSurfaceHash, acceptedSurfaceIntegrity } = record;
  return acceptedSurface !== undefined &&
    acceptedSurfaceHash !== undefined &&
    acceptedSurfaceHash === computeDeclaredSurfaceHash(acceptedSurface) &&
    acceptedSurfaceIntegrity ===
      (record.integrity ?? record.npmIntegrity ?? record.clawpackSha256 ?? record.gitCommit)
    ? acceptedSurface.mcpServers
    : [];
}
