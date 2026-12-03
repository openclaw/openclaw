import crypto from "node:crypto";
import type { AcpRuntimeMcpServer } from "@openclaw/acp-core/runtime/types";
import type { AdmittedRunContext } from "../../agents/admitted-run-context.js";
import { resolveAgentDir } from "../../agents/agent-scope-config.js";
import { resolveConversationCapabilityProfile } from "../../agents/conversation-capability-profile.js";
import {
  bindCronManagementToolConstruction,
  captureCronRequesterGrantIssuer,
} from "../../agents/cron-creator-authority-context.js";
import {
  isMessagingToolDeliveryAction,
  isMessagingToolTargetEvidenceAction,
} from "../../agents/embedded-agent-messaging.js";
import type { MessagingToolSend } from "../../agents/embedded-agent-messaging.types.js";
import { resolveEmbeddedAttemptMemoryAudience } from "../../agents/embedded-agent-runner/run/attempt-memory-audience.js";
import { prepareLoopbackBundleMcpShared } from "../../agents/loopback-bundle-mcp-shared.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GroupToolPolicyConfig } from "../../config/types.tools.js";
import {
  activateMcpLoopbackClientGrantCapture,
  deactivateMcpLoopbackClientGrantCapture,
  mintMcpLoopbackClientGrant,
  revokeMcpLoopbackClientGrant,
  transferMcpLoopbackClientGrant,
  type McpLoopbackRequestContext,
} from "../../gateway/mcp-grant-store.js";
import { ensureMcpLoopbackServer } from "../../gateway/mcp-http.js";
import {
  beginMcpLoopbackToolCallCapture,
  clearMcpLoopbackToolCallCapture,
  getActiveMcpLoopbackRuntime,
  waitForMcpLoopbackToolCallCaptureIdle,
} from "../../gateway/mcp-http.loopback-runtime.js";
import { resolveMessageActionTurnCapability } from "../../gateway/message-action-turn-capability.js";
import {
  OPENCLAW_MCP_CLI_CAPTURE_KEY_ENV,
  OPENCLAW_MCP_LOOPBACK_URL_ENV,
  OPENCLAW_MCP_TOKEN_ENV,
  OPENCLAW_TOOLS_LOOPBACK_BRIDGE_ARG,
  resolveOpenClawToolsServeCommand,
} from "../../mcp/openclaw-tools-serve-config.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { isAgentHarnessSessionKey } from "../../sessions/agent-harness-session-key.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";

export type AcpLoopbackMessagingEvidence = {
  didSendViaMessagingTool: boolean;
  messagingToolSentTexts: string[];
  messagingToolSentMediaUrls: string[];
  messagingToolSentTargets: MessagingToolSend[];
  toolMediaUrls: string[];
};

export type PreparedAcpTurnLoopbackMcp = {
  acpMcpServer: AcpRuntimeMcpServer;
  getMessagingEvidence: () => AcpLoopbackMessagingEvidence;
  drain: () => Promise<void>;
  cleanup: () => Promise<void>;
};

export type PrepareAcpTurnLoopbackMcpParams = {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  sessionId?: string;
  runId: string;
  workspaceDir: string;
  cwd?: string;
  admittedRunContext: AdmittedRunContext;
  sessionEntry?: SessionEntry;
  storePath?: string;
  userTurnEntryId?: string;
  senderId?: string;
  senderIsOwner?: boolean;
  messageProvider?: string;
  accountId?: string;
  currentChannelId?: string;
  currentThreadTs?: string;
  currentMessageId?: string;
  clientCaps?: string[];
  conversationToolPolicy?: GroupToolPolicyConfig;
  requester?: McpLoopbackRequestContext["requester"];
  requesterOrigin?: McpLoopbackRequestContext["requesterOrigin"];
  execOverrides?: McpLoopbackRequestContext["execOverrides"];
  modelHasVision?: boolean;
  sourceReplyDeliveryMode?: McpLoopbackRequestContext["sourceReplyDeliveryMode"];
  messageActionTurnCapability?: string;
  assertCurrent?: () => void;
  abortSignal?: AbortSignal;
};

type SessionLoopbackIdentity = {
  token: string;
  captureKey: string;
};

// Warm ACP child processes receive their stdio MCP env once at session/new, so
// each ACP session keeps a stable bearer + captureKey while rotating turn grants.
const acpSessionLoopbackIdentities = resolveGlobalMap<string, SessionLoopbackIdentity>(
  Symbol.for("openclaw.acpSessionLoopbackIdentities"),
);

function getOrCreateAcpSessionLoopbackIdentity(sessionKey: string): SessionLoopbackIdentity {
  const existing = acpSessionLoopbackIdentities.get(sessionKey);
  if (existing) {
    return existing;
  }
  const created: SessionLoopbackIdentity = {
    token: crypto.randomBytes(32).toString("hex"),
    captureKey: crypto.randomBytes(24).toString("hex"),
  };
  acpSessionLoopbackIdentities.set(sessionKey, created);
  return created;
}

function buildAcpLoopbackMcpServerDescriptor(params: {
  port: number;
  identity: SessionLoopbackIdentity;
}): AcpRuntimeMcpServer {
  const entry = resolveOpenClawToolsServeCommand();
  return {
    name: "openclaw",
    command: entry.command,
    args: [...entry.args, OPENCLAW_TOOLS_LOOPBACK_BRIDGE_ARG],
    env: [
      {
        name: OPENCLAW_MCP_LOOPBACK_URL_ENV,
        value: `http://127.0.0.1:${params.port}/mcp`,
      },
      { name: OPENCLAW_MCP_TOKEN_ENV, value: params.identity.token },
      { name: OPENCLAW_MCP_CLI_CAPTURE_KEY_ENV, value: params.identity.captureKey },
    ],
  };
}

function extractStringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

/**
 * Prepare a per-turn Gateway loopback MCP grant and stdio bridge descriptor
 * for an ACP turn (both bound channel/WebChat ACP and native harness ACP).
 */
export async function prepareAcpTurnLoopbackMcp(
  params: PrepareAcpTurnLoopbackMcpParams,
): Promise<PreparedAcpTurnLoopbackMcp> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    throw new Error("prepareAcpTurnLoopbackMcp: sessionKey is required");
  }
  if (isAgentHarnessSessionKey(sessionKey)) {
    throw new Error(
      "prepareAcpTurnLoopbackMcp: canonical chat sessionKey is required (agent:harness keys are reserved)",
    );
  }
  const agentId = normalizeAgentId(params.agentId);
  await ensureMcpLoopbackServer();
  const runtime = getActiveMcpLoopbackRuntime();
  if (!runtime) {
    throw new Error("prepareAcpTurnLoopbackMcp: MCP loopback runtime is unavailable");
  }

  const sessionIdentity = getOrCreateAcpSessionLoopbackIdentity(sessionKey);
  const acpMcpServer = buildAcpLoopbackMcpServerDescriptor({
    port: runtime.port,
    identity: sessionIdentity,
  });

  const agentDir = resolveAgentDir(params.cfg, agentId);
  const bundledMcp = await prepareLoopbackBundleMcpShared({
    config: params.cfg,
    workspaceDir: params.workspaceDir,
    agentId,
    agentDir,
    sessionId: params.sessionId ?? params.runId,
    sessionKey,
    senderId: params.senderId,
    agentAccountId: params.accountId,
    messageChannel: params.messageProvider,
    resolveCapabilityProfile: () =>
      resolveConversationCapabilityProfile({
        config: params.cfg,
        agentId,
        sessionKey,
      }),
  });
  const bundledToolsCleanup = bundledMcp?.takeCleanup();

  let memoryAudienceLease:
    | {
        memoryAudience?: Awaited<
          ReturnType<typeof resolveEmbeddedAttemptMemoryAudience>
        >["memoryAudience"];
        release: () => void;
      }
    | undefined;
  let grantTransferred = false;
  let grantCaptureActivated = false;
  try {
    memoryAudienceLease = await resolveEmbeddedAttemptMemoryAudience({
      run: {
        config: params.cfg,
        senderIsOwner: params.senderIsOwner,
        admittedRunContext: params.admittedRunContext,
      },
      agentId,
      sessionKey,
      sessionId: params.sessionId ?? params.runId,
      admission:
        params.sessionEntry && params.storePath
          ? { entry: params.sessionEntry, storePath: params.storePath }
          : undefined,
      assertCallerCurrent: params.assertCurrent,
    });

    const resolvedMessageCapability =
      params.messageActionTurnCapability ??
      (params.sessionId
        ? resolveMessageActionTurnCapability({
            token: "",
            agentId,
            runId: params.runId,
            sessionKey,
            sessionId: params.sessionId,
          })?.turnCapability
        : undefined);

    const cronRequesterGrantIssuer = captureCronRequesterGrantIssuer(params.runId);
    const withCronManagementToolConstruction = bindCronManagementToolConstruction(params.runId);

    const turnGrant = mintMcpLoopbackClientGrant({
      context: {
        sessionKey,
        agentId,
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        runId: params.runId,
        workspaceDir: params.workspaceDir,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.messageProvider ? { messageProvider: params.messageProvider } : {}),
        ...(params.accountId ? { accountId: params.accountId } : {}),
        ...(params.currentChannelId ? { currentChannelId: params.currentChannelId } : {}),
        ...(params.currentThreadTs ? { currentThreadTs: params.currentThreadTs } : {}),
        ...(params.currentMessageId ? { currentMessageId: params.currentMessageId } : {}),
        ...(params.clientCaps?.length ? { clientCaps: [...params.clientCaps] } : {}),
        ...(params.conversationToolPolicy
          ? { conversationToolPolicy: params.conversationToolPolicy }
          : {}),
        senderIsOwner: params.senderIsOwner === true,
        ...(params.requester ? { requester: params.requester } : {}),
        ...(params.requesterOrigin ? { requesterOrigin: params.requesterOrigin } : {}),
        ...(params.execOverrides ? { execOverrides: params.execOverrides } : {}),
        ...(params.modelHasVision !== undefined ? { modelHasVision: params.modelHasVision } : {}),
        nodeExecAllowed: true,
        acpLoopback: true,
        ...(params.sourceReplyDeliveryMode
          ? { sourceReplyDeliveryMode: params.sourceReplyDeliveryMode }
          : {}),
      },
      runtimeOwnerToken: runtime.ownerToken,
      toolPolicyConfig: params.cfg,
      admittedRunContext: params.admittedRunContext,
      ...(bundledMcp?.tools.length ? { bundledTools: bundledMcp.tools } : {}),
      ...(resolvedMessageCapability
        ? { messageActionTurnCapability: resolvedMessageCapability }
        : {}),
      ...(memoryAudienceLease?.memoryAudience
        ? { memoryAudience: memoryAudienceLease.memoryAudience }
        : {}),
      ...(cronRequesterGrantIssuer ? { cronRequesterGrantIssuer } : {}),
      ...(withCronManagementToolConstruction ? { withCronManagementToolConstruction } : {}),
      ...(params.assertCurrent ? { assertCurrent: params.assertCurrent } : {}),
      ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    });

    if (
      !transferMcpLoopbackClientGrant({
        sourceToken: turnGrant.token,
        targetToken: sessionIdentity.token,
        runtimeOwnerToken: runtime.ownerToken,
      })
    ) {
      revokeMcpLoopbackClientGrant(turnGrant.token);
      throw new Error("prepareAcpTurnLoopbackMcp: failed to transfer turn grant to session bearer");
    }
    grantTransferred = true;

    const activated = activateMcpLoopbackClientGrantCapture({
      token: sessionIdentity.token,
      runtimeOwnerToken: runtime.ownerToken,
      captureKey: sessionIdentity.captureKey,
      userTurnEntryId: params.userTurnEntryId,
      assertCurrent: params.assertCurrent ?? (() => {}),
    });
    if (!activated) {
      throw new Error("prepareAcpTurnLoopbackMcp: failed to activate session grant capture");
    }
    grantCaptureActivated = true;

    let didSendViaMessagingTool = false;
    const messagingToolSentTexts: string[] = [];
    const messagingToolSentMediaUrls: string[] = [];
    const messagingToolSentTargets: MessagingToolSend[] = [];
    const toolMediaUrls: string[] = [];

    beginMcpLoopbackToolCallCapture({
      captureKey: sessionIdentity.captureKey,
      onToolCallResult: (call) => {
        if (call.outcome !== "completed") {
          return;
        }
        const toolName = call.toolName.trim();
        if (call.args.dryRun === true || !isMessagingToolDeliveryAction(toolName, call.args)) {
          return;
        }
        didSendViaMessagingTool = true;
        const text = extractStringField(call.args, ["message", "text", "content"]);
        if (text) {
          messagingToolSentTexts.push(text);
        }
        const mediaUrl = extractStringField(call.args, ["media", "mediaUrl"]);
        if (mediaUrl) {
          messagingToolSentMediaUrls.push(mediaUrl);
          toolMediaUrls.push(mediaUrl);
        }
        if (isMessagingToolTargetEvidenceAction(toolName, call.args)) {
          messagingToolSentTargets.push({
            tool: toolName,
            provider:
              extractStringField(call.args, ["channel", "provider"]) ??
              params.messageProvider ??
              "unknown",
            to: extractStringField(call.args, ["target", "to"]),
            ...(text ? { text } : {}),
          });
        }
      },
    });

    const drain = async () => {
      await waitForMcpLoopbackToolCallCaptureIdle(sessionIdentity.captureKey, { timeoutMs: 2_000 });
    };
    let cleanedUp = false;
    const cleanup = async () => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      await Promise.allSettled([drain()]);
      deactivateMcpLoopbackClientGrantCapture({
        token: sessionIdentity.token,
        runtimeOwnerToken: runtime.ownerToken,
        captureKey: sessionIdentity.captureKey,
      });
      clearMcpLoopbackToolCallCapture(sessionIdentity.captureKey);
      revokeMcpLoopbackClientGrant(sessionIdentity.token);
      await Promise.allSettled([
        bundledToolsCleanup?.(),
        Promise.resolve().then(() => memoryAudienceLease?.release()),
      ]);
    };

    return {
      acpMcpServer,
      getMessagingEvidence: () => ({
        didSendViaMessagingTool,
        messagingToolSentTexts: [...messagingToolSentTexts],
        messagingToolSentMediaUrls: [...messagingToolSentMediaUrls],
        messagingToolSentTargets: [...messagingToolSentTargets],
        toolMediaUrls: [...toolMediaUrls],
      }),
      drain,
      cleanup,
    };
  } catch (error) {
    if (grantCaptureActivated) {
      await Promise.allSettled([
        waitForMcpLoopbackToolCallCaptureIdle(sessionIdentity.captureKey, { timeoutMs: 2_000 }),
      ]);
      deactivateMcpLoopbackClientGrantCapture({
        token: sessionIdentity.token,
        runtimeOwnerToken: runtime.ownerToken,
        captureKey: sessionIdentity.captureKey,
      });
      clearMcpLoopbackToolCallCapture(sessionIdentity.captureKey);
    }
    if (grantTransferred) {
      revokeMcpLoopbackClientGrant(sessionIdentity.token);
    }
    await Promise.allSettled([
      Promise.resolve().then(() => bundledToolsCleanup?.()),
      Promise.resolve().then(() => memoryAudienceLease?.release()),
    ]);
    throw error;
  }
}
