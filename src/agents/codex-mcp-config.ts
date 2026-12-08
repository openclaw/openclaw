/**
 * Projects enabled bundle MCP servers into Codex app-server thread config.
 * The projection keeps loopback approval defaults and header env placeholders
 * compatible with Codex's MCP config shape.
 */
import crypto from "node:crypto";
import { clampPositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  filterStringEntries,
  normalizeTrimmedStringList,
} from "@openclaw/normalization-core/string-normalization";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { McpServerConfig } from "../config/types.mcp.js";
import type { McpToolGrant } from "../infra/exec-approvals-mcp.js";
import { loadEnabledBundleMcpConfig } from "../plugins/bundle-mcp.js";
import type { BundleMcpConfig, BundleMcpServerConfig } from "../plugins/bundle-mcp.types.js";
import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import { isRecord } from "../utils.js";
import {
  decodeHeaderEnvPlaceholder,
  normalizeBundleMcpServerConfig,
  normalizeMcpStringRecord,
} from "./bundle-mcp-adapter.js";
import { prepareOwnedBundleMcpDataDirs } from "./bundle-mcp-config.js";
import type {
  CodexBundleMcpThreadConfig,
  CodexMcpServersConfig,
  LoadCodexBundleMcpThreadConfigParams,
} from "./codex-mcp-config.types.js";
import { shouldCreateBundleMcpRuntimeForAttempt } from "./embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { requiresMcpBearerProjection, resolveMcpBearerBundleConfig } from "./mcp-auth-profile.js";
import { resolveProjectedMcpCodexToolApprovalMode } from "./mcp-codex-tool-approval.js";
import { partitionMcpServersByConnectionScope } from "./mcp-connection-resolver.js";

/** Select servers using the same agent restriction for normal turns and cold Apps. */
export function isCodexMcpServerAllowedForAgent(
  server: BundleMcpServerConfig,
  requestedAgentId: string | undefined,
): boolean {
  const codex = isRecord(server.codex) ? server.codex : {};
  if (!Object.hasOwn(codex, "agents")) {
    return true;
  }
  if (!requestedAgentId) {
    return false;
  }
  const agentId = normalizeAgentId(requestedAgentId);
  return filterStringEntries(codex.agents).some((entry) => {
    const candidate = entry.trim();
    return isValidAgentId(candidate) && normalizeAgentId(candidate) === agentId;
  });
}

function assertCodexExactToolFilters(
  serverName: string,
  fieldName: "include" | "exclude",
  patterns: string[],
): void {
  const wildcard = patterns.find((pattern) => pattern.includes("*"));
  if (!wildcard) {
    return;
  }
  const codexFieldName = fieldName === "include" ? "enabled_tools" : "disabled_tools";
  throw new Error(
    `Cannot project mcp.servers.${serverName}.toolFilter.${fieldName} pattern "${wildcard}" into Codex ${codexFieldName}: Codex MCP projection only supports exact tool names.`,
  );
}

function applyCodexToolFilter(
  next: Record<string, unknown>,
  name: string,
  server: BundleMcpServerConfig,
): void {
  if (!isRecord(server.toolFilter)) {
    return;
  }
  const include = normalizeTrimmedStringList(server.toolFilter.include);
  const exclude = normalizeTrimmedStringList(server.toolFilter.exclude);
  assertCodexExactToolFilters(name, "include", include);
  assertCodexExactToolFilters(name, "exclude", exclude);
  if (include.length > 0) {
    next.enabled_tools = include;
  }
  if (exclude.length > 0) {
    next.disabled_tools = exclude;
  }
}

/** Adds exact session denials to a server's configured filter before Codex projection. */
export function applyCodexSessionMcpToolDenials(
  name: string,
  server: BundleMcpServerConfig,
  toolOverrides?: Pick<SessionToolOverrides, "mcpToolsDeny">,
): BundleMcpServerConfig {
  const denialMap = toolOverrides?.mcpToolsDeny;
  const denied = denialMap && Object.hasOwn(denialMap, name) ? denialMap[name] : undefined;
  if (!denied?.length) {
    return server;
  }
  const toolFilter = isRecord(server.toolFilter) ? server.toolFilter : {};
  const existing = normalizeTrimmedStringList(toolFilter.exclude);
  return {
    ...server,
    toolFilter: {
      ...toolFilter,
      exclude: [...new Set([...existing, ...denied])].toSorted(),
    },
  };
}

/** Normalizes one bundle MCP server into Codex's mcp_servers shape. */
export function normalizeCodexMcpServerConfig(
  name: string,
  server: BundleMcpServerConfig,
  grants: readonly McpToolGrant[] = [],
): Record<string, unknown> {
  const next = normalizeBundleMcpServerConfig(server);
  const connectionTimeoutMs = clampPositiveTimerTimeoutMs(server.connectionTimeoutMs);
  const requestTimeoutMs = clampPositiveTimerTimeoutMs(server.requestTimeoutMs);
  if (connectionTimeoutMs !== undefined) {
    next.startup_timeout_sec = connectionTimeoutMs / 1_000;
  }
  if (requestTimeoutMs !== undefined) {
    next.tool_timeout_sec = requestTimeoutMs / 1_000;
  }
  if (typeof server.supportsParallelToolCalls === "boolean") {
    next.supports_parallel_tool_calls = server.supportsParallelToolCalls;
  }
  applyCodexToolFilter(next, name, server);
  const defaultToolsApprovalMode = resolveProjectedMcpCodexToolApprovalMode(name, server);
  if (defaultToolsApprovalMode) {
    next.default_tools_approval_mode = defaultToolsApprovalMode;
  }
  // Codex downgrades remembered approvals under explicit prompt; only auto
  // (including its default) accepts durable grants. Server-wide approve is already sufficient.
  if (defaultToolsApprovalMode === undefined || defaultToolsApprovalMode === "auto") {
    const tools = grants
      .filter((grant) => grant.server === name)
      .map((grant) => [grant.tool, { approval_mode: "approve" }] as const)
      .toSorted(([left], [right]) => left.localeCompare(right));
    if (tools.length > 0) {
      next.tools = Object.fromEntries(tools);
    }
  }
  const httpHeaders = normalizeMcpStringRecord(server.headers);
  if (httpHeaders) {
    const staticHeaders: Record<string, string> = {};
    const envHeaders: Record<string, string> = {};
    for (const [nameLocal, value] of Object.entries(httpHeaders)) {
      const decoded = decodeHeaderEnvPlaceholder(value);
      if (!decoded) {
        staticHeaders[nameLocal] = value;
        continue;
      }
      if (decoded.bearer && normalizeOptionalLowercaseString(nameLocal) === "authorization") {
        // Codex has a dedicated bearer token env field for Authorization headers.
        next.bearer_token_env_var = decoded.envVar;
        continue;
      }
      envHeaders[nameLocal] = decoded.envVar;
    }
    if (Object.keys(staticHeaders).length > 0) {
      next.http_headers = staticHeaders;
    }
    if (Object.keys(envHeaders).length > 0) {
      next.env_http_headers = envHeaders;
    }
  }
  return next;
}

/**
 * Build Codex `mcp_servers` config from normalized bundle MCP config.
 * Requester-scoped servers are excluded: harness-native MCP clients are
 * session-shared and must never dial placeholder or requester-bound URLs.
 */
export function buildCodexMcpServersConfig(config: BundleMcpConfig): CodexMcpServersConfig {
  const { staticServers } = partitionMcpServersByConnectionScope(config.mcpServers);
  return Object.fromEntries(
    Object.entries(staticServers).map(([name, server]) => [
      name,
      normalizeCodexMcpServerConfig(name, server),
    ]),
  );
}

/** Side questions need bundle policy without provisioning transports or plugin data directories. */
export function loadCodexBundleMcpApprovalConfig(
  params: Pick<LoadCodexBundleMcpThreadConfigParams, "workspaceDir" | "cfg" | "toolOverrides">,
): CodexMcpServersConfig {
  const { config } = loadEnabledBundleMcpConfig(params);
  const configuredMcp = params.cfg?.mcp?.servers ?? {};
  const selected = selectCodexBundleMcpConfig(
    { mcpServers: { ...config.mcpServers, ...configuredMcp } },
    configuredMcp,
    params.toolOverrides,
  );
  const { staticServers } = partitionMcpServersByConnectionScope(selected.mcpServers);
  return Object.fromEntries(
    Object.keys(staticServers).map((name) => [
      name,
      {
        default_tools_approval_mode:
          resolveProjectedMcpCodexToolApprovalMode(name, configuredMcp[name] ?? {}) ??
          resolveProjectedMcpCodexToolApprovalMode(name, config.mcpServers[name] ?? {}),
      },
    ]),
  );
}

function selectCodexBundleMcpConfig(
  config: BundleMcpConfig,
  configuredMcp: Record<string, McpServerConfig>,
  toolOverrides: LoadCodexBundleMcpThreadConfigParams["toolOverrides"],
): BundleMcpConfig {
  const serverOverrides = toolOverrides?.mcpServers;
  return {
    mcpServers: Object.fromEntries(
      Object.entries(config.mcpServers)
        .filter(([name]) => {
          const override =
            serverOverrides && Object.hasOwn(serverOverrides, name)
              ? serverOverrides[name]
              : undefined;
          return (
            override !== false && (override === true || configuredMcp[name]?.enabled !== false)
          );
        })
        .map(([name, server]) => [
          name,
          applyCodexSessionMcpToolDenials(name, server, toolOverrides),
        ]),
    ),
  };
}

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableJsonValue);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, stableJsonValue(child)]),
  );
}

function fingerprintCodexMcpServersConfig(config: CodexMcpServersConfig): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(stableJsonValue(config)))
    .digest("hex");
}

/** Load bundle MCP config for one Codex app-server thread. */
export async function loadCodexBundleMcpThreadConfigCore(
  params: LoadCodexBundleMcpThreadConfigParams,
): Promise<CodexBundleMcpThreadConfig> {
  const shouldCreateRuntime = shouldCreateBundleMcpRuntimeForAttempt({
    toolsEnabled: params.toolsEnabled ?? true,
    disableTools: params.disableTools,
    toolsAllow: params.toolsAllow,
  });
  if (!shouldCreateRuntime) {
    return {
      diagnostics: [],
      evaluated: true,
      staticServerNames: [],
      userStaticServerNames: [],
    };
  }
  const bundleMcp = loadEnabledBundleMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.cfg,
    manifestRegistry: params.manifestRegistry,
  });
  const configuredMcp = params.cfg?.mcp?.servers ?? {};
  const serverOverrides = params.toolOverrides?.mcpServers;
  const effectiveConfig = selectCodexBundleMcpConfig(
    bundleMcp.config,
    configuredMcp,
    params.toolOverrides,
  );
  const enabledConfiguredMcp = Object.fromEntries(
    Object.entries(configuredMcp).filter(([name, server]) => {
      const override =
        serverOverrides && Object.hasOwn(serverOverrides, name) ? serverOverrides[name] : undefined;
      return override !== false && (override === true || server.enabled !== false);
    }),
  );
  // Scheduled ownership covers the one merged static execution surface.
  const { staticServers: configuredStaticServers } = partitionMcpServersByConnectionScope({
    ...effectiveConfig.mcpServers,
    ...enabledConfiguredMcp,
  });
  const { staticServers: userStaticServers } =
    partitionMcpServersByConnectionScope(enabledConfiguredMcp);
  const staticServerNames = Object.keys(configuredStaticServers).toSorted((left, right) =>
    left.localeCompare(right),
  );
  const userStaticServerNames = Object.keys(userStaticServers).toSorted((left, right) =>
    left.localeCompare(right),
  );
  if (params.preparationOnly && Object.keys(bundleMcp.prepareDataDirsByServer ?? {}).length) {
    throw new Error(
      "Native fork preparation cannot provision plugin data directories. Complete plugin setup before retrying.",
    );
  }
  // Turns project bundle servers through the policy-filtered user MCP projection;
  // this bundle-only copy serves app-session preparation and approval-mode reads.
  // Configured servers win a name collision, as in the merged surface above.
  const projection = params.oauthProjection;
  const bundleOnlyConfig = {
    mcpServers: Object.fromEntries(
      Object.entries(effectiveConfig.mcpServers).filter(
        ([name, server]) =>
          !Object.hasOwn(enabledConfiguredMcp, name) &&
          (!projection || isCodexMcpServerAllowedForAgent(server, params.agentId)),
      ),
    ),
  };
  let projectableConfig: BundleMcpConfig = bundleOnlyConfig;
  if (projection) {
    // App preparation is the only consumer of this credential-bearing copy. Normal turns
    // resolve credentials after native tool policy through the unified user projection.
    const oauthServers = Object.fromEntries(
      Object.entries(
        partitionMcpServersByConnectionScope(bundleOnlyConfig.mcpServers).staticServers,
      ).filter(([, server]) => requiresMcpBearerProjection(server)),
    );
    if (params.preparationOnly && Object.keys(oauthServers).length > 0) {
      throw new Error(
        "Native fork preparation cannot resolve MCP bearer credentials. Fork an original imported message instead.",
      );
    }
    let resolvedServers: BundleMcpConfig["mcpServers"] = {};
    if (projection.allowLiteralOAuthProjection) {
      resolvedServers = (
        await resolveMcpBearerBundleConfig({
          config: { mcpServers: oauthServers },
          cfg: params.cfg,
          agentDir: projection.agentDir,
          tokenProjection: "literal",
          omitUnavailableOAuthServers: true,
          onServerUnavailable: projection.onServerUnavailable,
          signal: projection.signal,
        })
      ).config.mcpServers;
    } else {
      for (const name of Object.keys(oauthServers)) {
        projection.onServerUnavailable?.(
          name,
          new Error(
            "MCP OAuth bearer projection is only supported for local app-server connections.",
          ),
        );
      }
    }
    projectableConfig = {
      mcpServers: Object.fromEntries([
        ...Object.entries(bundleOnlyConfig.mcpServers).filter(
          ([name]) => !Object.hasOwn(oauthServers, name),
        ),
        ...Object.entries(resolvedServers),
      ]),
    };
  }
  const preparedDataDirs = await prepareOwnedBundleMcpDataDirs({
    config: projectableConfig,
    prepareDataDirsByServer: bundleMcp.prepareDataDirsByServer ?? {},
  });
  const diagnostics = [...bundleMcp.diagnostics, ...preparedDataDirs.diagnostics];
  const mcpServers = buildCodexMcpServersConfig(preparedDataDirs.config);
  const hasServers = Object.keys(mcpServers).length > 0;
  return {
    ...(hasServers ? { configPatch: { mcp_servers: mcpServers } } : {}),
    diagnostics,
    evaluated: true,
    ...(hasServers ? { fingerprint: fingerprintCodexMcpServersConfig(mcpServers) } : {}),
    staticServerNames,
    userStaticServerNames,
  };
}
