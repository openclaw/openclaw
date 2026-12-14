import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { SessionToolOverrides } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadMcpToolGrants } from "../../infra/exec-approvals-mcp.js";
import type { BundleMcpConfig, BundleMcpServerConfig } from "../../plugins/bundle-mcp.types.js";
import { isValidAgentId, normalizeAgentId } from "../../routing/session-key.js";
import { readToolGrant } from "../../shared/tool-grant.js";
import { acquireSessionMcpRuntime } from "../agent-bundle-mcp-manager-api.js";
import { releaseSessionMcpRuntime } from "../agent-bundle-mcp-manager-cleanup.js";
import { TOOL_NAME_SEPARATOR } from "../agent-bundle-mcp-names.js";
import type { PreparedNativeMcpPolicy } from "../agent-bundle-mcp-types.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { isRecord } from "../bundle-mcp-adapter.js";
import { loadMergedBundleMcpConfig } from "../bundle-mcp-config.js";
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
import { scribeMcpSourceAllowed } from "../knowledge-scribe-scope.js";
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
  const toolsAllow = readToolGrant(run);
  const agentId = params.agentId ?? run.agentId;
  const agentToolOverrides = resolveCodexMcpToolOverridesForAgent(run.config, {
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
    runtimeToolAllowlist: toolsAllow,
    inheritRuntimeToolAllowlist: true,
    runtimePluginToolGrant: run.runtimePluginToolGrant,
  });
  const configuredMcpServers = selectCodexProjectableMcpServers(run.config, {
    agentId,
    allowLiteralOAuthProjection: params.allowLiteralOAuthProjection,
    onServerUnavailable: params.onServerUnavailable,
    toolOverrides: agentToolOverrides,
  });
  const mergedBundleMcp = loadMergedBundleMcpConfig({
    workspaceDir: run.workspaceDir,
    cfg: run.config,
    toolOverrides: agentToolOverrides,
  });
  const { staticServers } = partitionMcpServersByConnectionScope(
    mergedBundleMcp.config.mcpServers,
  );
  const ordinaryProjectableMcpServers = {
    ...Object.fromEntries(
      Object.entries(staticServers).filter(
        ([name]) => !Object.hasOwn(run.config?.mcp?.servers ?? {}, name),
      ),
    ),
    ...configuredMcpServers,
  };
  const projectableServerNames = new Set(Object.keys(ordinaryProjectableMcpServers));
  const projectionToolOverrides = {
    ...agentToolOverrides,
    mcpServers: {
      ...agentToolOverrides?.mcpServers,
      ...Object.fromEntries(
        Object.keys(mergedBundleMcp.config.mcpServers)
          .filter((name) => !projectableServerNames.has(name))
          .map((name) => [name, false]),
      ),
    },
  };
  const { safeServerNamesByServer } = loadMergedBundleMcpConfig({
    workspaceDir: run.workspaceDir,
    cfg: run.config,
    toolOverrides: projectionToolOverrides,
  });
  const projectableMcpServers = Object.fromEntries(
    Object.entries(ordinaryProjectableMcpServers).filter(([name]) =>
      scribeMcpSourceAllowed(
        run.toolBindings?.scribeReaders,
        mergedBundleMcp.pluginIdsByServer?.[name],
      ),
    ),
  );
  const mcpNamespaces = Object.keys(projectableMcpServers).map(
    (name) => (safeServerNamesByServer.get(name) ?? name) + TOOL_NAME_SEPARATOR,
  );
  const policyAllowlists = buildConversationToolPolicyPipelineSteps({
    capabilityProfile,
    policies: resolveConversationToolPolicies({ capabilityProfile }),
    includeRuntimeToolPolicy: false,
  }).flatMap((step) => (step.policy?.allow?.length ? [step.policy.allow] : []));
  if (
    mcpNamespaces.length === 0 ||
    ![toolsAllow, ...policyAllowlists].every((grant) =>
      shouldCreateBundleMcpRuntimeForAttempt({
        toolsEnabled: true,
        toolsAllow: grant,
        resolveConfiguredMcpNamespaces: () => mcpNamespaces,
      }),
    )
  ) {
    return undefined;
  }
  const acquisition = await acquireSessionMcpRuntime({
    storeAdmission: run.hostCapabilities,
    sessionId: run.sessionId,
    sessionKey: run.sessionKey,
    agentId,
    workspaceDir: run.workspaceDir,
    agentDir: run.agentDir,
    cfg: run.config,
    requesterSenderId: run.senderId,
    agentAccountId: run.agentAccountId,
    messageChannel: run.messageChannel,
    toolOverrides: projectionToolOverrides,
    includeServerNames: new Set(Object.keys(projectableMcpServers)),
    scribeReaders: run.toolBindings?.scribeReaders,
    toolDenylist: capabilityProfile.policy.explicitToolDenylist,
  });
  let retainedServerNames: ReadonlySet<string> | undefined;
  try {
    const preparedNativeMcpPolicy = await prepareNativeMcpPolicy({
      runtime: acquisition.runtime,
      config: run.config,
      workspaceDir: run.workspaceDir,
      capabilityProfile,
      runtimeToolsAllow: toolsAllow,
      toolBindings: run.toolBindings,
      warn: params.warn ?? (() => {}),
    });
    const prepared = await buildCodexUserMcpServersThreadConfigPatchForRuntime(
      { ...run.config, mcp: { ...run.config?.mcp, servers: projectableMcpServers } },
      {
        agentId,
        agentDir: run.agentDir,
        allowLiteralOAuthProjection: params.allowLiteralOAuthProjection,
        onServerUnavailable: params.onServerUnavailable,
        toolOverrides: agentToolOverrides,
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
