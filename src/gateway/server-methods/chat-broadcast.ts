import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import { getReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import type { RpcSourceRef } from "../../sessions/session-controller.rpc-sources.js";
import type { QueuedChatStopPresentation } from "../../sessions/session-controller.rpc-sources.types.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../../shared/assistant-display-content.js";
import {
  captureChatAbortRegistrationGuard,
  markChatAbortTerminalOutcome,
} from "../chat-abort-lifecycle-internal.js";
import { projectChatDisplayMessage } from "../chat-display-projection.js";
import { capLiveAssistantText } from "../live-chat-projector.js";
import { captureNotificationRunFacts } from "../notification-run-facts.js";
import type { GatewayBroadcastOpts } from "../server-broadcast-types.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "../session-request-agent.js";
import type { NotificationRunFacts } from "./shared-types.js";
import type { GatewayRequestContext } from "./types.js";

type ChatBroadcastContext = Pick<
  GatewayRequestContext,
  "broadcast" | "nodeSendToSession" | "agentRunSeq"
> &
  Partial<Pick<GatewayRequestContext, "getRuntimeConfig" | "chatRunState" | "broadcastToConnIds">>;

type SideResultPayload = {
  kind: "btw";
  runId: string;
  sessionKey: string;
  agentId?: string;
  question: string;
  text: string;
  isError?: boolean;
  ts: number;
};

function nextChatSeq(context: { agentRunSeq: Map<string, number> }, runId: string): number {
  const next = (context.agentRunSeq.get(runId) ?? 0) + 1;
  context.agentRunSeq.set(runId, next);
  return next;
}

export function resolveGlobalAwareNodeChatDeliveryKeys(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
}): string[] {
  if (parseAgentSessionKey(params.sessionKey)) {
    return [params.sessionKey];
  }
  const unscopedOwnerAgentId = tryResolveSessionCompatibilityOwnerAgentId(
    params.cfg,
    params.sessionKey,
  );
  const selectedAgentId = params.agentId ?? unscopedOwnerAgentId;
  if (!selectedAgentId) {
    return [params.sessionKey];
  }
  const scopedAgentId = normalizeAgentId(selectedAgentId);
  const keys = [`agent:${scopedAgentId}:${params.sessionKey}`];
  if (unscopedOwnerAgentId && normalizeAgentId(unscopedOwnerAgentId) === scopedAgentId) {
    keys.push(params.sessionKey);
  }
  return keys;
}

function resolveChatSessionKeys(params: {
  context: Partial<Pick<GatewayRequestContext, "getRuntimeConfig">>;
  sessionKey: string;
  agentId?: string;
}): string[] {
  return resolveGlobalAwareNodeChatDeliveryKeys({
    cfg: params.context.getRuntimeConfig?.() ?? ({} as OpenClawConfig),
    sessionKey: params.sessionKey,
    agentId: params.agentId,
  });
}

export function sendGlobalAwareNodeChatPayload(params: {
  context: Pick<GatewayRequestContext, "nodeSendToSession"> &
    Partial<Pick<GatewayRequestContext, "getRuntimeConfig">>;
  sessionKey: string;
  agentId?: string;
  event: string;
  payload: unknown;
  opts?: GatewayBroadcastOpts;
}): void {
  const deliveryKeys = params.opts?.sessionKeys ?? resolveChatSessionKeys(params);
  if (deliveryKeys[0]) {
    const opts = params.opts?.sessionKeys
      ? params.opts
      : { ...params.opts, sessionKeys: deliveryKeys };
    params.context.nodeSendToSession(deliveryKeys[0], params.event, params.payload, opts);
  }
}

type ChatBroadcastParams = {
  context: ChatBroadcastContext;
  runId: string;
  sessionKey: string;
  agentId?: string;
  notificationRun?: NotificationRunFacts;
  privateDisplay?: { connId: string; message: Record<string, unknown>; deltaText?: string };
};

function broadcastChatPayload(
  params: Omit<ChatBroadcastParams, "runId">,
  event: string,
  payload: unknown,
  opts?: GatewayBroadcastOpts,
): void {
  params.context.broadcast(event, payload, opts ?? { sessionKeys: resolveChatSessionKeys(params) });
  sendGlobalAwareNodeChatPayload({ ...params, event, payload, opts });
}

type ChatTerminal =
  | { state: "final"; message?: Record<string, unknown>; stopReason?: string }
  | ({
      state: "aborted";
      stopReason?: string;
      message?: Record<string, unknown>;
    } & QueuedChatStopPresentation)
  | {
      state: "error";
      errorMessage?: string;
      errorDetail?: RpcSourceRef["adapter"]["terminalErrorDetail"];
      stopReason?: string;
      errorKind?: "timeout" | "state_contention";
    };

type ChatTerminalBroadcastParams = ChatBroadcastParams & {
  terminalEntry: RpcSourceRef | undefined;
};

type ChatFrame =
  | (ChatTerminal & Pick<ChatTerminalBroadcastParams, "terminalEntry">)
  | { state: "delta"; text: string };

function projectTerminalMessage(state: string, message: Record<string, unknown> | undefined) {
  const projected = projectChatDisplayMessage(message);
  return state === "aborted" && projected && message && ASSISTANT_DISPLAY_CONTENT_FIELD in message
    ? { ...projected, [ASSISTANT_DISPLAY_CONTENT_FIELD]: projected.content }
    : projected;
}

function broadcastChatFrame(
  params: ChatBroadcastParams & ChatFrame,
  liveText?: GatewayBroadcastOpts["liveText"],
  excludeClientCapability?: GatewayBroadcastOpts["excludeClientCapability"],
): void {
  const visibility = getAgentRunContext(params.runId);
  if (visibility?.isControlUiVisible === false && visibility.projectSessionMessages === false) {
    return;
  }
  const seq = nextChatSeq(params.context, params.runId);
  const payloadAgentId = parseAgentSessionKey(params.sessionKey) ? undefined : params.agentId;
  const stopped = params.state === "aborted" ? params : undefined;
  const frame =
    params.state === "delta"
      ? {
          state: params.state,
          deltaText: params.text,
          replace: true,
          message: projectChatDisplayMessage({
            role: "assistant",
            content: [{ type: "text", text: params.text }],
          }),
        }
      : params.state !== "error"
        ? {
            state: params.state,
            message:
              stopped?.displayMessage ?? projectTerminalMessage(params.state, params.message),
            ...(stopped?.localModelMayStillBeFinishing
              ? { localModelMayStillBeFinishing: true }
              : {}),
            ...(stopped?.errorMessage ? { errorMessage: stopped.errorMessage } : {}),
            ...(params.stopReason ? { stopReason: params.stopReason } : {}),
          }
        : {
            state: params.state,
            errorMessage: params.errorMessage,
            ...(params.errorDetail ? { errorDetail: params.errorDetail } : {}),
            ...(params.stopReason ? { stopReason: params.stopReason } : {}),
            ...(params.errorKind ? { errorKind: params.errorKind } : {}),
          };
  const payload = {
    runId: params.runId,
    sessionKey: params.sessionKey,
    ...(payloadAgentId ? { agentId: payloadAgentId } : {}),
    seq,
    ...frame,
  };
  const group = params.context.chatRunState?.runs.get(params.runId)?.liveTextGroup?.signal;
  const delivery: GatewayBroadcastOpts["liveText"] =
    liveText ??
    (group
      ? { group, settle: params.state === "final" || params.state === "error" ? true : undefined }
      : undefined);
  const notificationRun =
    params.state === "delta"
      ? undefined
      : (params.notificationRun ?? captureNotificationRunFacts(params.runId));
  const opts: GatewayBroadcastOpts = {
    ...(excludeClientCapability ? { excludeClientCapability } : {}),
    ...(notificationRun ? { notificationRun } : {}),
    ...(delivery ? { liveText: delivery } : {}),
    ...(liveText ? { dropIfSlow: true } : {}),
    sessionKeys: resolveChatSessionKeys({
      context: params.context,
      sessionKey: params.sessionKey,
      agentId: payloadAgentId,
    }),
  };
  const privateDisplay = params.privateDisplay;
  const privateRecipients = privateDisplay ? new Set([privateDisplay.connId]) : undefined;
  broadcastChatPayload(
    { ...params, agentId: payloadAgentId },
    "chat",
    payload,
    privateRecipients ? { ...opts, excludeConnIds: privateRecipients } : opts,
  );
  if (privateDisplay && privateRecipients) {
    params.context.broadcastToConnIds?.(
      "chat",
      {
        ...payload,
        message: projectChatDisplayMessage(privateDisplay.message),
        ...(params.state === "delta" ? { deltaText: privateDisplay.deltaText ?? "" } : {}),
      },
      privateRecipients,
      opts,
    );
  }
}

export function broadcastChatQueueNotice(params: ChatBroadcastParams & { text: string }): void {
  broadcastChatFrame(
    { ...params, state: "delta" },
    undefined,
    GATEWAY_CLIENT_CAPS.CHAT_QUEUE_STATUS,
  );
}

export function broadcastChatDelta(
  params: ChatBroadcastParams & {
    context: ChatBroadcastContext & Pick<GatewayRequestContext, "chatRunState">;
    text: string;
    isCurrent: () => boolean;
  },
): void {
  if (!params.isCurrent()) {
    return;
  }
  const text = capLiveAssistantText({ text: params.text });
  const run = params.context.chatRunState.getOrCreate(params.runId);
  run.buffer = text;
  run.bufferIsCurrent = params.isCurrent;
  run.liveTextGroup ??= new AbortController();
  broadcastChatFrame(
    { ...params, state: "delta", text },
    {
      group: run.liveTextGroup.signal,
      isCurrent: params.isCurrent,
      coalesce: {
        key: JSON.stringify(["chat", params.sessionKey, params.agentId]),
        merge: (_previous, next) => next,
      },
    },
  );
}

export function broadcastChatTerminal(params: ChatTerminalBroadcastParams & ChatTerminal): void {
  if (
    params.terminalEntry &&
    !captureChatAbortRegistrationGuard([{ runId: params.runId, entry: params.terminalEntry }])()
  ) {
    return;
  }
  params.context.chatRunState?.flushPendingText(params.runId);
  markChatAbortTerminalOutcome(params.terminalEntry);
  broadcastChatFrame(params);
  params.context.agentRunSeq.delete(params.runId);
}

export function broadcastChatFinal(
  params: ChatTerminalBroadcastParams & { message?: Record<string, unknown> },
): void {
  broadcastChatTerminal({ ...params, state: "final" });
}

export function isBtwReplyPayload(payload: ReplyPayload | undefined): payload is ReplyPayload & {
  btw: { question: string };
  text: string;
} {
  return (
    typeof payload?.btw?.question === "string" &&
    payload.btw.question.trim().length > 0 &&
    typeof payload.text === "string" &&
    payload.text.trim().length > 0
  );
}

export function broadcastSideResult(params: {
  context: ChatBroadcastContext;
  payload: SideResultPayload;
}): void {
  const seq = nextChatSeq(params.context, params.payload.runId);
  const payloadAgentId = parseAgentSessionKey(params.payload.sessionKey)
    ? undefined
    : params.payload.agentId;
  const payload = {
    ...params.payload,
    ...(payloadAgentId ? { agentId: payloadAgentId } : {}),
    seq,
  };
  broadcastChatPayload(
    { context: params.context, sessionKey: params.payload.sessionKey, agentId: payloadAgentId },
    "chat.side_result",
    payload,
  );
}

export function broadcastChatError(
  params: ChatTerminalBroadcastParams & Omit<Extract<ChatTerminal, { state: "error" }>, "state">,
): void {
  broadcastChatTerminal({ ...params, state: "error" });
}

export function isSourceReplyTranscriptMirrorPayload(payload: ReplyPayload | undefined): boolean {
  return Boolean(payload && getReplyPayloadMetadata(payload)?.sourceReplyTranscriptMirror);
}
