/** Regular-agent client for the OpenClaw system agent. */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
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

function execDefaultsParams(options: DelegateToolOptions) {
  return {
    cfg: options.config,
    agentId: options.sessionAgentId,
    sessionKey: options.agentSessionKey ?? options.runSessionKey,
    sessionEntry: options.execSession,
    execOverrides: options.execOverrides,
  };
}

/** Consume the policy inside its captured store and classification lifetime. */
export async function createOpenClawDelegateToolsForRunAsync(
  options: DelegateToolOptions,
  preparation: PreparedToolConstruction,
): Promise<AnyAgentTool[]> {
  preparation.assertCurrent();
  if (options.sandboxed || options.sessionAgentId === SYSTEM_AGENT_ID) {
    return [];
  }
  return withPreparedExecDefaults(
    execDefaultsParams(options),
    preparation,
    async (defaults, prepareCurrentRead) => {
      preparation.assertCurrent();
      // Every fresh proposal is an approval admission. A prepared policy belongs to the
      // operation that captured it; do not reuse the outer model turn's host floor here.
      return createOpenClawDelegateToolsForRun(options, defaults, async () =>
        (await prepareCurrentRead())(),
      );
    },
  );
}

/** Synchronous construction is retained for the deprecated harness SDK factory. */
export function createOpenClawDelegateToolsForRun(
  options: DelegateToolOptions,
  preparedExecDefaults?: ResolvedExecDefaults,
  readExecDefaults?: () => ResolvedExecDefaults | Promise<ResolvedExecDefaults>,
): AnyAgentTool[] {
  if (options.sandboxed || options.sessionAgentId === SYSTEM_AGENT_ID) {
    return [];
  }
  const sessionKey = options.runSessionKey ?? options.agentSessionKey;
  const defaultSessionId = stableDelegationSessionId(sessionKey, options.sessionAgentId);
  const execPolicy = preparedExecDefaults ?? resolveExecDefaultsLegacy(execDefaultsParams(options));
  // A mode can come from defaults or remembered runtime consent. Only an
  // explicit selection receipt for this incarnation supplies advance consent.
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
  // Containment is compared with admission, not a newer live config.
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
      );
    }
    // Explicit admin-authorized Full Access is an independent delegation grant.
    // Per-turn tightening still retires that grant; exec settings alone are not one.
    if (sessionFullAccessConsent) {
      return;
    }
    const setting =
      agent?.tools?.openclaw?.autoApproveChanges ?? config?.tools?.openclaw?.autoApproveChanges;
    if (setting === false) {
      throw new DelegatedChangeApprovalRequiredError(
        "OpenClaw changes require human approval because the effective autoApproveChanges policy is false, including in Full Access. Allow once authorizes this change only. Change tools.openclaw.autoApproveChanges or this agent's override through operator settings to authorize future delegated changes.",
      );
    }
    if (setting === true) {
      return;
    }
    // Keep the existing ordinary delegation grant for stored Full access modes;
    // defaults and legacy rows do not acquire the new explicit-consent bypass.
    if (permissionMode === "full" && execPolicy.security === "full" && execPolicy.ask === "off") {
      return;
    }
    // The caller chooses the captured turn posture or the new proposal's admission policy.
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
    // Keep human approval in one model tool call; a yielded cell can outlive its turn.
    catalogMode: "direct-only",
    description:
      "Run system setup or repair. Natural-language requests use a separate model turn; exact config commands do not need helper inference. " +
      "Use message 'config set <path> <value>', 'config unset <path>', 'config get <path>', 'config schema <path>', or 'config validate' for deterministic config recovery with the same approval and write checks. " +
      "Prefer your available tools for routine status and session/workspace checks. " +
      "Gateway restart, config, channels, plugins, published ClawHub Template review/install, agents, models/providers, API keys. " +
      "Supports multiple named custom/local model endpoints; provider IDs can be user-defined, while api selects the protocol. " +
      "Setup flows use masked entry, which keeps keys out of model context; if the user already gave a key or token in chat, pass it along and OpenClaw stores it without echoing it. " +
      "For shared MCP OAuth, set connectMcpServer to the server name to show the user its sign-in button after setup in this same call; only the owner in a direct chat can start it. Sign-in still needs the human's consent. " +
      "Report each requested part separately; unsupported, unperformed, or pending parts are not done. " +
      "Changes wait for the user to approve unless current Full Access or a standing delegation grant permits application without asking for approval. Approve in the requesting messaging chat (buttons or `/approve`), or in the Control UI or OpenClaw apps for other requests. Returns the final outcome.",
    parameters: OpenClawDelegateSchema,
    outputSchema: OpenClawDelegateOutputSchema,
    execute: async (_toolCallId, args, signal) => {
      const params = (args ?? {}) as Record<string, unknown>;
      const message = readToolStringParam(params, "message", { required: true });
      const sessionId = readToolStringParam(params, "sessionId") ?? defaultSessionId;
      const connectMcpServer = readToolStringParam(params, "connectMcpServer");
      let fullPermission = false;
      try {
        // The approval owner admits each fresh persistent proposal. This initial
        // posture only carries the requesting turn's captured ceiling.
        await assertAutoApproveChanges(() => execPolicy);
        fullPermission = true;
      } catch {
        // Missing automatic authority leaves the exact human-approval path available.
      }
      // Bind permissions and this call's cancellation privately: a stopped tool
      // must retire its proposal even while the requesting run remains live.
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
      // The helper admits its own runtime; caller authority remains in its separate scope.
      const result = await withGatewayToolCallerIdentity(caller, () =>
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
      if (connectMcpServer) {
        let connectReply: string;
        if (options.senderIsOwner !== true || options.currentChatType !== "direct") {
          connectReply =
            "MCP sign-in was not started. Only the owner can connect shared accounts, and only in a direct chat. Ask in a direct chat.";
        } else {
          try {
            signal?.throwIfAborted();
            options.assertInvocationCurrent?.();
            // The delegated write commits before hot reload applies it; sign in against
            // the applied runtime so the link uses the same server identity agents load.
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
      // The sign-in address stays in details for the reply's Connect button, out of model text.
      return mcpConnect ? { ...output, details: { ...output.details, mcpConnect } } : output;
    },
  };
  return [tool];
}
