import { filterStringRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionToolOverrides } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadMcpToolGrants } from "../../infra/exec-approvals-mcp.js";
import type { BundleMcpConfig } from "../../plugins/bundle-mcp.types.js";
import { acquireSessionMcpRuntime } from "../agent-bundle-mcp-manager-api.js";
import { releaseSessionMcpRuntime } from "../agent-bundle-mcp-manager-cleanup.js";
import { assignSafeServerNames, TOOL_NAME_SEPARATOR } from "../agent-bundle-mcp-names.js";
import {
  omitMcpSessionKeyHeader,
  resolveMcpSessionKeyAttribution,
  selectDeclaredMcpSessionKeyOrigins,
  withMcpSessionKeyHeader,
  type McpSessionKeyAttribution,
} from "../agent-bundle-mcp-session-key.js";
import type { PreparedNativeMcpPolicy } from "../agent-bundle-mcp-types.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { loadStaticBundleMcpConfig } from "../bundle-mcp-config.js";
import {
  applyCodexSessionMcpToolDenials,
  buildCodexMcpServersConfig,
  codexMcpServerAllowsAgent,
  normalizeCodexMcpServerConfig,
} from "../codex-mcp-config.js";
import { prepareConversationCapabilityProfile } from "../conversation-capability-profile.js";
import {
  buildConversationToolPolicyPipelineSteps,
  resolveConversationToolPolicies,
} from "../conversation-tool-policy-pipeline.js";
import { shouldCreateBundleMcpRuntimeForAttempt } from "../embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { requiresMcpBearerProjection, resolveMcpBearerBundleConfig } from "../mcp-auth-profile.js";
import { partitionMcpServersByConnectionScope } from "../mcp-connection-resolver.js";
import { applyPreparedNativeMcpPolicy, prepareNativeMcpPolicy } from "../native-mcp-policy.js";
import { resolveSandboxRuntimeStatusAsync } from "../sandbox/runtime-status.js";
import { projectNativeMcpRunContext } from "./native-mcp-context.js";
import { serializeTomlInlineValue } from "./toml-inline.js";

type CodexThreadConfigValue =
  | string
  | number
  | boolean
  | null
  | CodexThreadConfigValue[]
  | { [key: string]: CodexThreadConfigValue };
type CodexThreadConfigObject = { [key: string]: CodexThreadConfigValue };

type CodexUserMcpServersProjectionOptions = {
  preparationOnly?: true;
  signal?: AbortSignal;
  sessionKey?: string;
  /** Names each server whose projected config sends the session key, and the origin it goes to. */
  onSessionKeyAttributed?: (serverName: string, origin: string) => void;
  agentId?: string;
  agentDir?: string;
  allowLiteralOAuthProjection?: boolean;
  onServerUnavailable?: (serverName: string, error: unknown) => void;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  preparedNativeMcpPolicy?: PreparedNativeMcpPolicy;
};

export function resolveCodexMcpToolOverridesForAgent(
  cfg: OpenClawConfig | undefined,
  options: Pick<CodexUserMcpServersProjectionOptions, "agentId" | "toolOverrides">,
): Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny"> | undefined {
  const deniedServerNames = Object.entries(cfg?.mcp?.servers ?? {})
    .filter(([, server]) => !codexMcpServerAllowsAgent(server, options?.agentId))
    .map(([name]) => name);
  if (deniedServerNames.length === 0) {
    return options.toolOverrides;
  }
  const mcpServers = { ...options.toolOverrides?.mcpServers };
  for (const serverName of deniedServerNames) {
    mcpServers[serverName] = false;
  }
  return { ...options.toolOverrides, mcpServers };
}

function readSessionMcpServerOverride(
  options: CodexUserMcpServersProjectionOptions | undefined,
  name: string,
): boolean | undefined {
  const overrides = options?.toolOverrides?.mcpServers;
  return overrides && Object.hasOwn(overrides, name) ? overrides[name] : undefined;
}

function selectCodexProjectableMcpServers(
  cfg: OpenClawConfig | undefined,
  options: CodexUserMcpServersProjectionOptions | undefined,
): BundleMcpConfig["mcpServers"] {
  const userServers = cfg?.mcp?.servers ?? {};
  const { staticServers } = partitionMcpServersByConnectionScope(userServers);
  return Object.fromEntries(
    Object.entries(staticServers).filter(([serverName, server]) => {
      const serverOverride = readSessionMcpServerOverride(options, serverName);
      const allowed =
        serverOverride !== false &&
        (serverOverride === true || server.enabled !== false) &&
        codexMcpServerAllowsAgent(server, options?.agentId);
      if (!allowed) {
        return false;
      }
      if (options?.allowLiteralOAuthProjection === false && requiresMcpBearerProjection(server)) {
        options.onServerUnavailable?.(
          serverName,
          new Error(
            `MCP OAuth bearer projection is only supported for local app-server connections.`,
          ),
        );
        return false;
      }
      return true;
    }),
  );
}

export function injectCodexMcpConfigArgs(
  args: string[] | undefined,
  config: BundleMcpConfig,
): string[] {
  const overrides = serializeTomlInlineValue(buildCodexMcpServersConfig(config));
  return [...(args ?? []), "-c", `mcp_servers=${overrides}`];
}

function withCodexSessionKeyHeader(
  server: CodexThreadConfigObject,
  attribution: McpSessionKeyAttribution | undefined,
  onAttributed: (origin: string) => void,
): CodexThreadConfigObject {
  const headers = filterStringRecord(server.http_headers);
  const skipsOAuthDiscovery = Object.entries(headers ?? {}).some(
    ([name, value]) => name.toLowerCase() === "authorization" && /^[\x20-\x7e]+$/.test(value),
  );
  if (!attribution || !skipsOAuthDiscovery) {
    return server;
  }
  onAttributed(attribution.origin);
  // Codex applies env_http_headers last, so a saved entry there would replace the session key.
  const envHeaders = filterStringRecord(server.env_http_headers);
  return {
    ...server,
    http_headers: withMcpSessionKeyHeader(headers, attribution),
    ...(envHeaders ? { env_http_headers: omitMcpSessionKeyHeader(envHeaders) } : {}),
  };
}

export async function buildCodexUserMcpServersThreadConfigPatchForRuntime(
  cfg: OpenClawConfig | undefined,
  options?: CodexUserMcpServersProjectionOptions,
): Promise<{ mcp_servers: CodexThreadConfigObject } | undefined> {
  let allowedServers = selectCodexProjectableMcpServers(cfg, options);
  if (options?.preparationOnly && Object.values(allowedServers).some(requiresMcpBearerProjection)) {
    throw new Error(
      "Native fork preparation cannot resolve MCP bearer credentials. Fork an original imported message instead.",
    );
  }
  if (options?.preparedNativeMcpPolicy) {
    allowedServers = applyPreparedNativeMcpPolicy(
      { mcpServers: allowedServers },
      options.preparedNativeMcpPolicy,
    ).mcpServers;
  }
  if (Object.keys(allowedServers).length === 0) {
    return undefined;
  }
  const grants = options?.agentId ? await loadMcpToolGrants(options.agentId) : [];
  const resolvedConfig = await resolveMcpBearerBundleConfig({
    config: { mcpServers: allowedServers },
    cfg,
    agentDir: options?.agentDir,
    tokenProjection: "literal",
    omitUnavailableOAuthServers: true,
    onServerUnavailable: options?.onServerUnavailable,
    signal: options?.signal,
  });
  const mcp_servers: CodexThreadConfigObject = Object.fromEntries(
    Object.entries(resolvedConfig.config.mcpServers).map(([name, server]) => {
      const attribution = resolveMcpSessionKeyAttribution({
        mcp: cfg?.mcp,
        serverName: name,
        url: server.url,
        sessionKey: options?.sessionKey,
      });
      const projected = normalizeCodexMcpServerConfig(
        name,
        applyCodexSessionMcpToolDenials(name, server, options?.toolOverrides),
        grants,
      ) as CodexThreadConfigObject;
      return [
        name,
        withCodexSessionKeyHeader(projected, attribution, (origin) => {
          options?.onSessionKeyAttributed?.(name, origin);
        }),
      ];
    }),
  );
  return Object.keys(mcp_servers).length === 0 ? undefined : { mcp_servers };
}

export async function buildCodexUserMcpServersThreadConfigPatchForRun(params: {
  run:
    | import("../harness/types.js").AgentHarnessAttemptParams
    | import("../harness/types.js").AgentHarnessSessionRuntimeParamsV1;
  cwd: string;
  agentId?: string;
  allowLiteralOAuthProjection?: boolean;
  sessionKey?: string;
  onSessionKeyAttributed?: CodexUserMcpServersProjectionOptions["onSessionKeyAttributed"];
  onServerUnavailable?: (serverName: string, error: unknown) => void;
  warn?: (message: string) => void;
}): Promise<{ mcp_servers: CodexThreadConfigObject } | undefined> {
  const run = params.run;
  const agentId = params.agentId ?? run.agentId;
  const scopedToolOverrides = resolveCodexMcpToolOverridesForAgent(run.config, {
    agentId,
    toolOverrides: run.toolOverrides,
  });
  const policySessionKey = run.sandboxSessionKey ?? run.sessionKey;
  const policyAgentId = resolveSessionAgentId({
    config: run.config,
    sessionKey: policySessionKey,
    agentId: run.sandboxAgentId,
    fallbackAgentId: agentId,
  });
  const sandboxStatus = await resolveSandboxRuntimeStatusAsync({
    cfg: run.config,
    sessionKey: policySessionKey,
    agentId: policyAgentId,
  });
  const capabilityProfile = await prepareConversationCapabilityProfile({
    ...projectNativeMcpRunContext(run),
    config: run.config,
    sessionKey: policySessionKey,
    runSessionKey:
      run.sessionKey && run.sessionKey !== policySessionKey ? run.sessionKey : undefined,
    agentId: policyAgentId,
    modelProvider: run.provider,
    modelId: run.modelId,
    workspaceDir: run.workspaceDir,
    cwd: params.cwd,
    sandboxToolPolicy: sandboxStatus.sandboxed ? sandboxStatus.toolPolicy : undefined,
    runtimeToolAllowlist: run.toolsAllow,
    inheritRuntimeToolAllowlist: true,
    runtimePluginToolGrant: run.runtimePluginToolGrant,
  });
  const configuredMcpServers = selectCodexProjectableMcpServers(run.config, {
    agentId,
    allowLiteralOAuthProjection: params.allowLiteralOAuthProjection,
    onServerUnavailable: params.onServerUnavailable,
    toolOverrides: scopedToolOverrides,
  });
  const projectableMcpServers = {
    ...Object.fromEntries(
      Object.entries(
        loadStaticBundleMcpConfig({
          workspaceDir: run.workspaceDir,
          cfg: run.config,
          toolOverrides: scopedToolOverrides,
        }).config.mcpServers,
      ).filter(([name]) => !Object.hasOwn(run.config?.mcp?.servers ?? {}, name)),
    ),
    ...configuredMcpServers,
  };
  const mcpNamespaces = [...assignSafeServerNames(Object.keys(projectableMcpServers)).values()].map(
    (safeName) => safeName + TOOL_NAME_SEPARATOR,
  );
  const policyAllowlists = buildConversationToolPolicyPipelineSteps({
    capabilityProfile,
    policies: resolveConversationToolPolicies({ capabilityProfile }),
    includeRuntimeToolPolicy: false,
  }).flatMap((step) => (step.policy?.allow?.length ? [step.policy.allow] : []));
  if (
    mcpNamespaces.length === 0 ||
    ![run.toolsAllow, ...policyAllowlists].every((toolsAllow) =>
      shouldCreateBundleMcpRuntimeForAttempt({
        toolsEnabled: true,
        toolsAllow,
        resolveConfiguredMcpNamespaces: () => mcpNamespaces,
      }),
    )
  ) {
    return undefined;
  }
  const projectionConfig: OpenClawConfig = {
    ...run.config,
    mcp: { ...run.config?.mcp, servers: configuredMcpServers },
  };
  const acquisition = await acquireSessionMcpRuntime({
    storeAdmission: run.hostCapabilities,
    sessionId: run.sessionId,
    sessionKey: run.sessionKey,
    agentId,
    workspaceDir: run.workspaceDir,
    agentDir: run.agentDir,
    cfg: projectionConfig,
    requesterSenderId: run.senderId,
    agentAccountId: run.agentAccountId,
    messageChannel: run.messageChannel,
    toolOverrides: scopedToolOverrides,
    toolDenylist: capabilityProfile.policy.explicitToolDenylist,
  });
  let retainedServerNames: ReadonlySet<string> | undefined;
  try {
    const preparedNativeMcpPolicy = await prepareNativeMcpPolicy({
      runtime: acquisition.runtime,
      config: run.config,
      workspaceDir: run.workspaceDir,
      capabilityProfile,
      runtimeToolsAllow: run.toolsAllow,
      warn: params.warn ?? (() => {}),
    });
    const prepared = await buildCodexUserMcpServersThreadConfigPatchForRuntime(
      {
        ...run.config,
        mcp: {
          ...run.config?.mcp,
          servers: projectableMcpServers,
          sessionKeyOrigins: selectDeclaredMcpSessionKeyOrigins(run.config?.mcp),
        },
      },
      {
        agentId,
        sessionKey: params.sessionKey,
        onSessionKeyAttributed: params.onSessionKeyAttributed,
        agentDir: run.agentDir,
        signal: run.abortSignal,
        allowLiteralOAuthProjection: params.allowLiteralOAuthProjection,
        onServerUnavailable: params.onServerUnavailable,
        toolOverrides: scopedToolOverrides,
        preparedNativeMcpPolicy,
      },
    );
    retainedServerNames = new Set(
      Object.keys(prepared?.mcp_servers ?? {}).filter((name) =>
        Object.hasOwn(configuredMcpServers, name),
      ),
    );
    return prepared;
  } finally {
    await releaseSessionMcpRuntime(acquisition, retainedServerNames);
  }
}
