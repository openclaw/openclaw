import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { SessionToolOverrides } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadMcpToolGrants } from "../../infra/exec-approvals-mcp.js";
import type { BundleMcpConfig, BundleMcpServerConfig } from "../../plugins/bundle-mcp.types.js";
import { isValidAgentId, normalizeAgentId } from "../../routing/session-key.js";
import { acquireSessionMcpRuntime } from "../agent-bundle-mcp-manager-api.js";
import { releaseSessionMcpRuntime } from "../agent-bundle-mcp-manager-cleanup.js";
import { assignSafeServerNames, TOOL_NAME_SEPARATOR } from "../agent-bundle-mcp-names.js";
import type { PreparedNativeMcpPolicy } from "../agent-bundle-mcp-types.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { isRecord } from "../bundle-mcp-adapter.js";
import { loadStaticBundleMcpConfig } from "../bundle-mcp-config.js";
import {
  applyCodexSessionMcpToolDenials,
  buildCodexMcpServersConfig,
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
import { resolveMcpSecretRefServerNames } from "../mcp-secretref-config.js";
import { applyPreparedNativeMcpPolicy, prepareNativeMcpPolicy } from "../native-mcp-policy.js";
import { resolveSandboxRuntimeStatusAsync } from "../sandbox/runtime-status.js";
import { projectNativeMcpRunContext } from "./native-mcp-context.js";
import { serializeTomlInlineValue } from "./toml-inline.js";

// Mutable JSON shape structurally compatible with the bundled Codex
// app-server thread-config JsonObject (see the protocol module in the codex
// plugin). Defined locally so this projection result stays assignable to
// mergeCodexThreadConfigs without pulling plugin-local types across the
// extensions boundary.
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
  agentId?: string;
  agentDir?: string;
  allowLiteralOAuthProjection?: boolean;
  onServerUnavailable?: (serverName: string, error: unknown) => void;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  preparedNativeMcpPolicy?: PreparedNativeMcpPolicy;
};

function isCodexMcpServerAllowedForAgent(
  server: BundleMcpServerConfig,
  options: CodexUserMcpServersProjectionOptions | undefined,
): boolean {
  const codex = isRecord(server.codex) ? server.codex : {};
  if (!Object.hasOwn(codex, "agents")) {
    return true;
  }
  if (!options?.agentId) {
    return false;
  }
  const agentId = normalizeAgentId(options.agentId);
  return filterStringEntries(codex.agents).some((entry) => {
    const candidate = entry.trim();
    return isValidAgentId(candidate) && normalizeAgentId(candidate) === agentId;
  });
}

/**
 * Applies Codex-only agent scoping before OpenClaw resolves credentials or opens transports.
 * Session overrides may narrow this result, but cannot widen `codex.agents`.
 */
export function resolveCodexMcpToolOverridesForAgent(
  cfg: OpenClawConfig | undefined,
  options: Pick<CodexUserMcpServersProjectionOptions, "agentId" | "toolOverrides">,
): Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny"> | undefined {
  const deniedServerNames = Object.entries(cfg?.mcp?.servers ?? {})
    .filter(([, server]) => !isCodexMcpServerAllowedForAgent(server, options))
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
  const protectedServerNames = new Set(resolveMcpSecretRefServerNames(cfg, options?.toolOverrides));
  // Fail-closed: requester-scoped servers never enter harness-native MCP config.
  const { staticServers } = partitionMcpServersByConnectionScope(userServers);
  return Object.fromEntries(
    Object.entries(staticServers).filter(([serverName, server]) => {
      const serverOverride = readSessionMcpServerOverride(options, serverName);
      const allowed =
        serverOverride !== false &&
        (serverOverride === true || server.enabled !== false) &&
        isCodexMcpServerAllowedForAgent(server, options);
      if (!allowed) {
        return false;
      }
      if (protectedServerNames.has(serverName)) {
        const error = new Error(
          `MCP server ${serverName} requires Gateway-managed secret delivery; native MCP App/fork projection is not supported. Use its Gateway-mediated tool in a chat turn.`,
        );
        if (!options?.onServerUnavailable) {
          throw error;
        }
        options.onServerUnavailable(serverName, error);
        return false;
      }
      // Remote app servers cannot receive OpenClaw-managed bearer credentials.
      // Omit these servers before catalog discovery can use that credential.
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

/** Returns Codex CLI args with TOML MCP server overrides injected. */
export function injectCodexMcpConfigArgs(
  args: string[] | undefined,
  config: BundleMcpConfig,
): string[] {
  const overrides = serializeTomlInlineValue(buildCodexMcpServersConfig(config));
  return [...(args ?? []), "-c", `mcp_servers=${overrides}`];
}

/** Async runtime projection that resolves OpenClaw-managed MCP bearer tokens. */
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
  });
  const mcp_servers: CodexThreadConfigObject = Object.fromEntries(
    Object.entries(resolvedConfig.config.mcpServers).map(([name, server]) => [
      name,
      normalizeCodexMcpServerConfig(
        name,
        applyCodexSessionMcpToolDenials(name, server, options?.toolOverrides),
        grants,
      ) as CodexThreadConfigObject,
    ]),
  );
  return Object.keys(mcp_servers).length === 0 ? undefined : { mcp_servers };
}

/** Prepares canonical native MCP policy and projects it into Codex before thread creation. */
export async function buildCodexUserMcpServersThreadConfigPatchForRun(params: {
  run:
    | import("../harness/types.js").AgentHarnessAttemptParams
    | import("../harness/types.js").AgentHarnessSessionRuntimeParamsV1;
  cwd: string;
  agentId?: string;
  allowLiteralOAuthProjection?: boolean;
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
  // Bundle servers pass the same policy as configured ones; configured wins a name collision.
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
  // Do not start servers when no allowlist layer can name an MCP tool; the prepared policy decides the rest.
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
      { ...run.config, mcp: { ...run.config?.mcp, servers: projectableMcpServers } },
      {
        agentId,
        agentDir: run.agentDir,
        allowLiteralOAuthProjection: params.allowLiteralOAuthProjection,
        onServerUnavailable: params.onServerUnavailable,
        toolOverrides: scopedToolOverrides,
        preparedNativeMcpPolicy,
      },
    );
    // Only configured servers stay connected for the session; Codex owns bundle server
    // connections, so a single-client bundle server is free again before Codex starts.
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
