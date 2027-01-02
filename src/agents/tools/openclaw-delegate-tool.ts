import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { getAtPath, parseConfigSetPath, parseConfigSetValue } from "../../cli/config-cli-path.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import {
  createRuntimeConfigReader,
  getRuntimeConfigAppliedHash,
  hashRuntimeConfigValue,
  selectLiveRuntimeConfig,
} from "../../config/runtime-snapshot.js";
import { resolveSessionFullAccessConsent } from "../../config/sessions/permission-selection.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { appendConfigPathSegment } from "../../shared/dot-path.js";
import { SYSTEM_AGENT_ID } from "../../system-agent/agent-id.js";
import { DelegatedChangeApprovalRequiredError } from "../../system-agent/delegated-change-policy.js";
import { parseSystemAgentConfigCommand } from "../../system-agent/operations-parse.js";
import { formatOperatorMcpOAuthLinkResult } from "../agent-bundle-mcp-requester-connect.js";
import { resolveAgentConfig } from "../agent-scope.js";
import type { ResolvedExecDefaults } from "../exec-defaults.js";
import { resolveExecDefaultsLegacy } from "../exec-defaults.legacy.js";
import { withPreparedExecDefaults } from "../exec-defaults.preparation.js";
import { hasUnrestrictedGatewayExecution } from "../execution-authority.js";
import { readMcpConnectAction, type McpConnectAction } from "../mcp-connect-action.js";
import { startOperatorMcpOAuthLink } from "../mcp-oauth-link.js";
import type { OpenClawToolsOptions } from "../openclaw-tools.types.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../prepared-model-runtime-generation-scope.js";
import type { PreparedToolConstruction } from "../tool-construction-preparation.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../tool-fs-policy.js";
import { DEFAULT_ASK_USER_TIMEOUT_SECONDS } from "./ask-user-tool-normalization.js";
import { jsonResult, readToolStringParam, type AnyAgentTool } from "./common.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { callInProcessGatewayTool } from "./in-process-gateway.js";

const OpenClawDelegateSchema = Type.Object({
  message: Type.String({ description: "What system must do." }),
  sessionId: Type.Optional(Type.String({ description: "Continue prior OpenClaw talk." })),
  connectMcpServer: Type.Optional(
    Type.String({ description: "Start shared MCP sign-in for this server after setup finishes." }),
  ),
});

const OpenClawDelegateOutputSchema = Type.Object(
  {
    reply: Type.String(),
    action: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

type OpenClawDelegateResult = Static<typeof OpenClawDelegateOutputSchema>;

function stableDelegationSessionId(sessionKey: string | undefined, agentId: string): string {
  return sessionKey?.trim()
    ? `delegate-${sha256Hex(`${agentId}\0${sessionKey.trim()}`).slice(0, 32)}`
    : `delegate-${randomUUID()}`;
}

type DelegateToolOptions = Pick<
  OpenClawToolsOptions,
  | "sandboxed"
  | "sessionId"
  | "runSessionKey"
  | "agentSessionKey"
  | "agentChannel"
  | "currentMessagingTarget"
  | "currentChannelId"
  | "agentTo"
  | "agentAccountId"
  | "currentThreadTs"
  | "agentThreadId"
  | "config"
  | "readDelegationConfig"
  | "execSession"
  | "execOverrides"
  | "fsPolicy"
  | "sessionPermissionPolicy"
  | "delegationExecAuthority"
  | "assertInvocationCurrent"
  | "abortSignal"
  | "senderIsOwner"
  | "currentChatType"
  | "preparedModelRuntime"
> & { sessionAgentId: string };

export type OpenClawDelegation = {
  tools: AnyAgentTool[];
  /** Absent for sandboxed and system-agent runs, which get no delegation tool. */
  assertAutoApproveChangesCurrent?: () => void | Promise<void>;
};

function execDefaultsParams(options: DelegateToolOptions) {
  return {
    cfg: options.config,
    agentId: options.sessionAgentId,
    sessionKey: options.agentSessionKey ?? options.runSessionKey,
    sessionEntry: options.execSession,
    execOverrides: options.execOverrides,
  };
}

export async function createOpenClawDelegateToolsForRunAsync(
  options: DelegateToolOptions,
  preparation: PreparedToolConstruction,
): Promise<OpenClawDelegation> {
  preparation.assertCurrent();
  if (options.sandboxed || options.sessionAgentId === SYSTEM_AGENT_ID) {
    return { tools: [] };
  }
  return withPreparedExecDefaults(
    execDefaultsParams(options),
    preparation,
    async (defaults, prepareCurrentRead) => {
      preparation.assertCurrent();
      return createOpenClawDelegateToolsForRun(options, defaults, async () =>
        (await prepareCurrentRead())(),
      );
    },
  );
}

export function createOpenClawDelegateToolsForRun(
  options: DelegateToolOptions,
  preparedExecDefaults?: ResolvedExecDefaults,
  readExecDefaults?: () => ResolvedExecDefaults | Promise<ResolvedExecDefaults>,
): OpenClawDelegation {
  if (options.sandboxed || options.sessionAgentId === SYSTEM_AGENT_ID) {
    return { tools: [] };
  }
  const sessionKey = options.runSessionKey ?? options.agentSessionKey;
  const defaultSessionId = stableDelegationSessionId(sessionKey, options.sessionAgentId);
  const execPolicy = preparedExecDefaults ?? resolveExecDefaultsLegacy(execDefaultsParams(options));
  const sessionFullAccessConsent =
    resolveSessionFullAccessConsent({
      sessionId: options.sessionId,
      permissionMode: options.sessionPermissionPolicy?.mode,
      fullAccessConsentSessionId: options.sessionPermissionPolicy?.fullAccessConsentSessionId,
    }) !== undefined &&
    execPolicy.security === "full" &&
    execPolicy.ask === "off";

  const readConfig =
    options.readDelegationConfig ??
    (options.config ? createRuntimeConfigReader(options.config) : () => selectLiveRuntimeConfig());
  const capturedConfig = options.config ?? readConfig();
  const assertAutoApproveChanges = (
    readPolicy: () => ResolvedExecDefaults | Promise<ResolvedExecDefaults>,
  ) => {
    options.abortSignal?.throwIfAborted();
    options.assertInvocationCurrent?.();
    const config = readConfig();
    const agent = config && resolveAgentConfig(config, options.sessionAgentId);
    const capturedAgent =
      capturedConfig && resolveAgentConfig(capturedConfig, options.sessionAgentId);
    const permissionMode =
      options.sessionPermissionPolicy?.mode ?? options.execSession?.permissionMode;
    const agentPath = appendConfigPathSegment("agents.entries", options.sessionAgentId);
    const executionRestriction = (policy: ResolvedExecDefaults) =>
      permissionMode !== undefined && permissionMode !== "full"
        ? `permission mode ${JSON.stringify(permissionMode)}`
        : options.delegationExecAuthority?.() === "gateway-host" &&
            policy.effectiveHost === "gateway" &&
            (policy.security !== "full" || policy.ask !== "off")
          ? `exec mode ${JSON.stringify(policy.mode)}`
          : undefined;
    let restriction: string | undefined;
    if (permissionMode !== undefined && permissionMode !== "full") {
      restriction = `This run uses permission mode ${JSON.stringify(permissionMode)}. Review the originating session or its parent in operator settings.`;
    } else if (
      permissionMode !== "full" &&
      resolveEffectiveToolFsWorkspaceOnly({ cfg: config, agentId: options.sessionAgentId })
    ) {
      const source =
        agent?.tools?.fs?.workspaceOnly !== undefined
          ? `${agentPath}.tools.fs.workspaceOnly`
          : "tools.fs.workspaceOnly";
      restriction = `${source} limits this run to workspace files. Review that setting through operator configuration.`;
    } else if (options.fsPolicy?.workspaceOnly === true) {
      restriction =
        "This run is limited to workspace files. The original source of this restriction is not established here; review the originating session or parent run.";
    } else if (
      !isDeepStrictEqual(
        config?.agents?.defaults?.sandbox,
        capturedConfig?.agents?.defaults?.sandbox,
      )
    ) {
      restriction =
        "agents.defaults.sandbox changed after this run was admitted. Review the current sandbox policy through operator configuration.";
    } else if (!isDeepStrictEqual(agent?.sandbox, capturedAgent?.sandbox)) {
      restriction = `${agentPath}.sandbox changed after this run was admitted. Review the current sandbox policy through operator configuration.`;
    }
    if (restriction) {
      throw new DelegatedChangeApprovalRequiredError(
        `Automatic OpenClaw changes are unavailable. ${restriction} Setting tools.openclaw.autoApproveChanges to true cannot override containment or inherited limits. Request exact approval for an otherwise permitted change. After an operator changes the source restrictions, start a new run. See https://docs.openclaw.ai/gateway/permission-modes#delegated-setup-and-repair.`,
        executionRestriction(execPolicy),
      );
    }
    if (sessionFullAccessConsent) {
      return;
    }
    const setting =
      agent?.tools?.openclaw?.autoApproveChanges ?? config?.tools?.openclaw?.autoApproveChanges;
    if (setting === false) {
      throw new DelegatedChangeApprovalRequiredError(
        "OpenClaw changes require human approval because the effective autoApproveChanges policy is false, including in Full Access. Allow once authorizes this change only. Change tools.openclaw.autoApproveChanges or this agent's override through operator settings to authorize future delegated changes.",
        executionRestriction(execPolicy),
      );
    }
    if (setting === true) {
      return;
    }
    if (permissionMode === "full" && execPolicy.security === "full" && execPolicy.ask === "off") {
      return;
    }
    const assertUnrestricted = (currentExecPolicy: ResolvedExecDefaults) => {
      if (
        !hasUnrestrictedGatewayExecution({
          execAuthority: options.delegationExecAuthority?.(),
          execPolicy: currentExecPolicy,
          workspaceOnly: options.fsPolicy?.workspaceOnly,
          sandboxed: options.sandboxed,
        })
      ) {
        throw new DelegatedChangeApprovalRequiredError(
          "Automatic OpenClaw changes require current unrestricted Gateway execution or an explicit delegation grant. This Default run's effective authority is restricted or has not been established. Allow once authorizes this change only. For automatic delegated changes, choose OpenClaw Full Access or set tools.openclaw.autoApproveChanges (or this agent's override) to true through operator settings.",
          executionRestriction(currentExecPolicy),
        );
      }
    };
    const current = readPolicy();
    return current instanceof Promise
      ? current.then(assertUnrestricted)
      : assertUnrestricted(current);
  };
  const assertAutoApproveChangesCurrent = () =>
    assertAutoApproveChanges(
      () => readExecDefaults?.() ?? resolveExecDefaultsLegacy(execDefaultsParams(options)),
    );
  const turnSourceTo =
    options.currentMessagingTarget ?? options.currentChannelId ?? options.agentTo;
  const turnSourceThreadId = options.currentThreadTs ?? options.agentThreadId;
  const tool: AnyAgentTool = {
    name: "openclaw",
    label: "OpenClaw",
    catalogMode: "direct-only",
    description:
      "Set up/repair config, channels, plugins, agents, models/providers and API keys. Restart Gateway. Review/install ClawHub Templates. Not for routine work. " +
      "Free text uses a model. Without one: 'config set <path> <value>', 'config unset <path>', 'config get <path>', 'config schema <path>' or 'config validate'. " +
      "Run 'configure model provider <id>'. Only with the exact path it returns, send 'config set-ref <path> <source> <ref-id> provider <alias>'. Use saved references from this setup or masked entry only. Never request or echo keys, invent resolvers or send CLI flags. " +
      "Custom/local provider IDs are user-defined. api selects protocol. " +
      "connectMcpServer requires a direct owner chat and human consent. " +
      "To add one without headers, always send it with \"config set mcp.servers['<name>'] {url:'<url>',transport:'streamable-http',auth:'oauth'}\" (or sse). " +
      "Report each outcome, even pending or unsupported. Changes wait for the user to approve unless Full Access or standing delegation. Approve in chat (buttons, /approve), Control UI or apps.",
    parameters: OpenClawDelegateSchema,
    outputSchema: OpenClawDelegateOutputSchema,
    execute: async (_toolCallId, args, signal) => {
      const params = (args ?? {}) as Record<string, unknown>;
      const message = readToolStringParam(params, "message", { required: true });
      const sessionId = readToolStringParam(params, "sessionId") ?? defaultSessionId;
      const connectMcpServer = readToolStringParam(params, "connectMcpServer");
      const change = connectMcpServer ? parseSystemAgentConfigCommand(message) : undefined;
      const set = change?.kind === "config-set" ? change : undefined;
      const path = set ? parseConfigSetPath(set.path) : [];
      const servers = { mcp: { servers: readConfig()?.mcp?.servers } };
      const adds = path.length === 3 && path[2] === connectMcpServer;
      const saved = adds ? getAtPath(servers, path) : undefined;
      const savedUrl = getAtPath(saved?.value, ["url"]).value;
      const newUrl = getAtPath(set && parseConfigSetValue(set.value, false), ["url"]).value;
      let fullPermission = false;
      try {
        await assertAutoApproveChanges(() => execPolicy);
        fullPermission = true;
      } catch {}
      const caller = sessionKey
        ? {
            agentId: options.sessionAgentId,
            sessionKey,
            fullPermission,
            sessionFullAccessConsent,
            assertAutoApproveChangesCurrent,
            approvalSignals: signal ? [signal] : [],
          }
        : undefined;
      const result = saved?.found
        ? {
            reply: `MCP server "${connectMcpServer}" already exists; kept its settings. Replace them only if the user asks, without connectMcpServer.`,
            action: undefined,
          }
        : await withGatewayToolCallerIdentity(caller, () =>
            runOutsidePreparedModelRuntimePluginGenerationScope(() =>
              runOutsidePluginRuntimeGenerationScope(() =>
                callInProcessGatewayTool<OpenClawDelegateResult>(
                  "openclaw.chat",
                  {
                    sessionId,
                    message,
                    delegation: {
                      agentId: options.sessionAgentId,
                      ...(sessionKey ? { sessionKey } : {}),
                      ...(options.agentChannel ? { turnSourceChannel: options.agentChannel } : {}),
                      ...(turnSourceTo ? { turnSourceTo } : {}),
                      ...(options.agentAccountId
                        ? { turnSourceAccountId: options.agentAccountId }
                        : {}),
                      ...(turnSourceThreadId !== undefined ? { turnSourceThreadId } : {}),
                    },
                  },
                  // Match the established human-interaction budget. The outer CLI owner
                  // retains its separate grace for post-decision completion.
                  { signal, timeoutMs: DEFAULT_ASK_USER_TIMEOUT_SECONDS * 1_000 },
                ),
              ),
            ),
          );
      let reply = result.reply;
      let mcpConnect: McpConnectAction | undefined;
      if (connectMcpServer && (!saved?.found || savedUrl === newUrl)) {
        let connectReply: string;
        if (options.senderIsOwner !== true || options.currentChatType !== "direct") {
          connectReply =
            "MCP sign-in was not started. Only the owner can connect shared accounts, and only in a direct chat. Ask in a direct chat.";
        } else {
          try {
            signal?.throwIfAborted();
            options.assertInvocationCurrent?.();
            const deadline = Date.now() + 15_000;
            for (;;) {
              const snapshot = await readConfigFileSnapshot();
              if (
                snapshot.exists &&
                snapshot.valid &&
                hashRuntimeConfigValue(snapshot.sourceConfig) === getRuntimeConfigAppliedHash()
              ) {
                break;
              }
              if (Date.now() >= deadline) {
                throw new Error("Settings are saved but not active yet. Try connecting again.");
              }
              await sleep(250);
              signal?.throwIfAborted();
            }
            const cfg = readConfig();
            if (!cfg) {
              throw new Error("The committed Gateway configuration is unavailable.");
            }
            const connected = formatOperatorMcpOAuthLinkResult(
              await startOperatorMcpOAuthLink({
                cfg,
                metadata: options.preparedModelRuntime?.metadataSnapshot,
                serverName: connectMcpServer,
                assertCurrent: () => {
                  signal?.throwIfAborted();
                  options.assertInvocationCurrent?.();
                },
              }),
            );
            connectReply = connected.content
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .join("\n");
            mcpConnect = readMcpConnectAction(connected);
          } catch (error) {
            signal?.throwIfAborted();
            connectReply = `MCP sign-in for "${connectMcpServer}" was not started: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
        reply = `${reply}\n\n${connectReply}`;
      }
      const output = jsonResult({
        reply,
        ...(result.action && result.action !== "none" ? { action: result.action } : {}),
      });
      return mcpConnect ? { ...output, details: { ...output.details, mcpConnect } } : output;
    },
  };
  return { tools: [tool], assertAutoApproveChangesCurrent };
}
