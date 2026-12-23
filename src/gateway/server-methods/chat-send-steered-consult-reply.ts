import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import type { RuntimeMsgContext } from "../../auto-reply/templating.js";
import { isSilentReplyText } from "../../auto-reply/tokens.js";
import { onAgentEventForRun, type AgentEventPayload } from "../../infra/agent-events.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { TALK_CONSULT_VOICE_REPLY_FIELD } from "../../shared/talk-consult-voice-reply.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../talk/agent-consult-tool.js";
import { resolveClientVoiceRunBinding } from "../../talk/client-voice-session.js";
import { rememberSteeredConsultReply } from "../../talk/steered-consult-speech.js";
import { captureAgentJobSession, setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import { projectPublicLifecycleChatError } from "../server-chat-error-kind.js";
import { buildAbortedChatSendPayload } from "./chat-abort-authorization.js";
import { broadcastChatError, broadcastChatFinal, broadcastChatTerminal } from "./chat-broadcast.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import type { GatewayRequestContext } from "./types.js";

export const STEERED_CONSULT_REPLY_TIMEOUT_MS = 90_000;

export type SteeredConsultReply =
  | { kind: "text"; text: string }
  | { kind: "ended" }
  | { kind: "error"; errorMessage: string }
  | { kind: "aborted"; stopReason?: string };

type Waiter = {
  registeredAt: number;
  activeRunSpeaksFinal: boolean;
  settle: (reply: SteeredConsultReply) => void;
};

type ActiveRunWatch = {
  waiters: Waiter[];
  unsubscribe: () => void;
  cursor?: { itemId?: string; full: string };
  segment: { start: number; openedAt?: number };
  preambleOpenedAt: Map<string, number>;
  lastCompleted?: string;
};

const watches = new Map<string, ActiveRunWatch>();
let tick = 0;

export function isRealtimeVoiceConsultProvenance(provenance: InputProvenance | undefined): boolean {
  return (
    provenance?.kind === "internal_system" &&
    provenance.sourceTool === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
  );
}

export function awaitSteeredConsultReply(
  activeRunId: string,
  options: { timeoutMs?: number; activeRunSpeaksFinal?: boolean } = {},
): { reply: Promise<SteeredConsultReply>; cancel: () => void } {
  let watch = watches.get(activeRunId);
  if (!watch) {
    const created: ActiveRunWatch = {
      waiters: [],
      unsubscribe: () => {},
      segment: { start: 0 },
      preambleOpenedAt: new Map(),
    };
    created.unsubscribe = onAgentEventForRun(activeRunId, (evt) =>
      observe(activeRunId, created, evt),
    );
    watches.set(activeRunId, created);
    watch = created;
  }
  const owner = watch;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiter: Waiter | undefined;
  const remove = () => {
    if (timer) {
      clearTimeout(timer);
    }
    owner.waiters = owner.waiters.filter((entry) => entry !== waiter);
    if (owner.waiters.length === 0 && watches.get(activeRunId) === owner) {
      watches.delete(activeRunId);
      owner.unsubscribe();
    }
  };
  const reply = new Promise<SteeredConsultReply>((resolve) => {
    let settled = false;
    waiter = {
      registeredAt: ++tick,
      activeRunSpeaksFinal: options.activeRunSpeaksFinal === true,
      settle: (result) => {
        if (!settled) {
          settled = true;
          remove();
          resolve(result);
        }
      },
    };
    owner.waiters.push(waiter);
    timer = setTimeout(
      () => waiter?.settle({ kind: "ended" }),
      options.timeoutMs ?? STEERED_CONSULT_REPLY_TIMEOUT_MS,
    );
    timer.unref?.();
  });
  return { reply, cancel: () => waiter?.settle({ kind: "ended" }) };
}

function observe(runId: string, watch: ActiveRunWatch, evt: AgentEventPayload): void {
  const data = evt.data;
  if (evt.stream === "assistant") {
    if (typeof data.completedText === "string") {
      const openedAt = watch.segment.openedAt ?? ++tick;
      resetSegment(watch);
      if (data.completedText.trim() !== watch.lastCompleted) {
        deliver(runId, watch, data.completedText, openedAt);
      }
      return;
    }
    observeAssistantText(runId, watch, data);
    return;
  }
  if (evt.stream === "item" && data.kind === "preamble") {
    const itemId = typeof data.itemId === "string" ? data.itemId : "";
    const openedAt = watch.preambleOpenedAt.get(itemId) ?? ++tick;
    watch.preambleOpenedAt.set(itemId, openedAt);
    if (data.phase === "end" && typeof data.progressText === "string") {
      watch.preambleOpenedAt.delete(itemId);
      flush(runId, watch);
      deliver(runId, watch, data.progressText, openedAt);
    }
    return;
  }
  if ((evt.stream === "tool" || evt.stream === "item") && data.phase === "start") {
    flush(runId, watch);
    return;
  }
  if (evt.stream !== "lifecycle" || (data.phase !== "end" && data.phase !== "error")) {
    return;
  }
  flush(runId, watch, true);
  const aborted = data.aborted === true || data.stopReason === "aborted";
  const terminal: SteeredConsultReply = aborted
    ? {
        kind: "aborted",
        ...(typeof data.stopReason === "string" ? { stopReason: data.stopReason } : {}),
      }
    : data.phase === "error"
      ? {
          kind: "error",
          errorMessage:
            projectPublicLifecycleChatError(data, data.error, "speech").errorMessage ??
            "OpenClaw run failed",
        }
      : { kind: "ended" };
  for (const waiter of watch.waiters) {
    waiter.settle(terminal);
  }
}

function observeAssistantText(
  runId: string,
  watch: ActiveRunWatch,
  data: Record<string, unknown>,
): void {
  const text = typeof data.text === "string" ? data.text : undefined;
  const delta = typeof data.delta === "string" ? data.delta : undefined;
  if (text === undefined && delta === undefined) {
    return;
  }
  const itemId = typeof data.itemId === "string" ? data.itemId : undefined;
  if (watch.cursor && watch.cursor.itemId !== itemId) {
    flush(runId, watch);
    watch.cursor = undefined;
  }
  const cursor = watch.cursor;
  const full = text ?? (cursor?.full ?? "") + (delta ?? "");
  if (!cursor) {
    const unseenPrefix =
      text !== undefined && delta && data.replace !== true && text.endsWith(delta)
        ? text.length - delta.length
        : 0;
    watch.segment = { start: unseenPrefix };
  } else if (!full.startsWith(cursor.full.slice(0, watch.segment.start))) {
    watch.segment.start = 0;
  }
  watch.cursor = { itemId, full };
  if (watch.segment.openedAt === undefined && full.slice(watch.segment.start).trim()) {
    watch.segment.openedAt = ++tick;
  }
}

function flush(runId: string, watch: ActiveRunWatch, runEnded = false): void {
  const openedAt = watch.segment.openedAt;
  const text = watch.cursor?.full.slice(watch.segment.start) ?? "";
  resetSegment(watch);
  if (openedAt !== undefined) {
    deliver(runId, watch, text, openedAt, runEnded);
  }
}

function resetSegment(watch: ActiveRunWatch): void {
  watch.segment = { start: watch.cursor?.full.length ?? 0 };
}

function deliver(
  runId: string,
  watch: ActiveRunWatch,
  rawText: string,
  openedAt: number,
  runEnded = false,
): void {
  const text = rawText.trim();
  if (!text || isSilentReplyText(text)) {
    return;
  }
  watch.lastCompleted = text;
  const eligible = watch.waiters.filter((waiter) => waiter.registeredAt < openedAt);
  const newest = eligible.findLast((waiter) => !(runEnded && waiter.activeRunSpeaksFinal));
  for (const waiter of eligible) {
    waiter.settle(waiter === newest ? { kind: "text", text } : { kind: "ended" });
  }
}

export type SteeredConsultReplyHandle = {
  connId: string;
  activeRunId: string;
  activeRunSpeaksFinal: boolean;
  reply: Promise<SteeredConsultReply>;
  cancel: () => void;
};

export function beginSteeredConsultReply(params: {
  ctx: Pick<RuntimeMsgContext, "InputProvenance">;
  requesterConnId: string | undefined;
  steeredRunId: string | undefined;
}): SteeredConsultReplyHandle | undefined {
  const { requesterConnId, steeredRunId } = params;
  if (
    !requesterConnId ||
    !steeredRunId ||
    !isRealtimeVoiceConsultProvenance(params.ctx.InputProvenance)
  ) {
    return undefined;
  }
  const activeRunSpeaksFinal = resolveClientVoiceRunBinding(steeredRunId) !== undefined;
  return {
    connId: requesterConnId,
    activeRunId: steeredRunId,
    activeRunSpeaksFinal,
    ...awaitSteeredConsultReply(steeredRunId, { activeRunSpeaksFinal }),
  };
}

export function handOffSteeredConsultReply(
  handle: SteeredConsultReplyHandle,
  params: {
    context: GatewayRequestContext;
    session: Pick<PreparedChatSendSession, "agentId" | "clientRunId" | "sessionKey">;
    jobSession: ReturnType<typeof captureAgentJobSession>;
    abortSignal: AbortSignal;
  },
): Promise<void> {
  const runId = params.session.clientRunId;
  setGatewayDedupeEntry({
    dedupe: params.context.dedupe,
    key: `chat:${runId}`,
    session: params.jobSession,
    entry: { ts: Date.now(), ok: true, payload: { runId, status: "accepted" } },
  });
  const cancel = () => handle.cancel();
  params.abortSignal.addEventListener("abort", cancel, { once: true });
  return finishSteeredConsultWithReply({ ...params, handle }).finally(() =>
    params.abortSignal.removeEventListener("abort", cancel),
  );
}

async function finishSteeredConsultWithReply(params: {
  context: GatewayRequestContext;
  session: Pick<PreparedChatSendSession, "agentId" | "clientRunId" | "sessionKey">;
  jobSession: ReturnType<typeof captureAgentJobSession>;
  abortSignal: AbortSignal;
  handle: SteeredConsultReplyHandle;
}): Promise<void> {
  const { context } = params;
  const { connId } = params.handle;
  const { agentId, clientRunId: runId, sessionKey } = params.session;
  const reply = await params.handle.reply;
  if (params.abortSignal.aborted || context.chatRunState.hasAbortMarker(runId)) {
    return;
  }
  if (reply.kind === "text" && params.handle.activeRunSpeaksFinal) {
    rememberSteeredConsultReply(runId, params.handle.activeRunId, reply.text);
  }
  const endedAt = Date.now();
  const failed = reply.kind === "error";
  setGatewayDedupeEntry({
    dedupe: context.dedupe,
    key: `chat:${runId}`,
    session: params.jobSession,
    entry: {
      ts: endedAt,
      ok: !failed,
      payload:
        reply.kind === "aborted"
          ? buildAbortedChatSendPayload({ runId, endedAt, stopReason: reply.stopReason })
          : {
              runId,
              status: failed ? "error" : "ok",
              ...(failed ? { summary: reply.errorMessage } : {}),
            },
      ...(failed ? { error: errorShape(ErrorCodes.UNAVAILABLE, reply.errorMessage) } : {}),
    },
  });
  const broadcast = { context, runId, sessionKey, agentId, terminalEntry: undefined };
  if (reply.kind === "error") {
    const requester = new Set([connId]);
    broadcastChatError({
      ...broadcast,
      context: {
        agentRunSeq: context.agentRunSeq,
        chatRunState: context.chatRunState,
        getRuntimeConfig: context.getRuntimeConfig,
        broadcast: (event, payload, opts) =>
          context.broadcastToConnIds(event, payload, requester, opts),
        nodeSendToSession: () => {},
      },
      errorMessage: reply.errorMessage,
    });
  } else if (reply.kind === "aborted") {
    broadcastChatTerminal({ ...broadcast, state: "aborted", stopReason: reply.stopReason });
  } else {
    broadcastChatFinal({
      ...broadcast,
      ...(reply.kind === "text"
        ? {
            privateDisplay: {
              connId,
              message: {
                role: "assistant",
                content: [{ type: "text", text: reply.text }],
                text: reply.text,
                timestamp: endedAt,
                stopReason: "stop",
                [TALK_CONSULT_VOICE_REPLY_FIELD]: true,
              },
            },
          }
        : {}),
    });
  }
}
