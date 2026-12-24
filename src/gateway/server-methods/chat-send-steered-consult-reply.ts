import {
  AGENT_RUN_TERMINAL_RETRY_GRACE_MS,
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  classifyAgentRunTerminalOutcome,
  isDefinitiveRunLifecycle,
} from "../../agents/agent-run-terminal-outcome.js";
import type { RuntimeMsgContext } from "../../auto-reply/templating.js";
import { isSilentReplyText } from "../../auto-reply/tokens.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { onAgentEventForRun, type AgentEventPayload } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { renderClassifiedAssistantRequestFailureCopy } from "../../shared/provider-run-failure-presentation.js";
import { RUN_FAILURE_FALLBACK_SUMMARY } from "../../shared/run-failure-notice.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../talk/agent-consult-tool.js";
import { buildRealtimeVoiceAgentCancelProviderResult } from "../../talk/agent-run-control-shared.js";
import { resolveClientVoiceRunBinding } from "../../talk/client-voice-session.js";
import { projectPublicLifecycleChatError } from "../server-chat-error-kind.js";
import {
  listTalkRealtimeRelayRunCalls,
  reserveTalkRealtimeRelaySpeech,
  speakTalkRealtimeRelayLaterText,
  submitTalkRealtimeRelayRunResult,
} from "../talk/relay/operations.js";

export const STEERED_CONSULT_REPLY_TIMEOUT_MS = 90_000;
export const STEERED_CONSULT_DELIVERY_ERROR =
  "The voice call didn't accept the reply. Check the conversation for it.";

type SteeredConsultReply =
  | { kind: "text"; text: string }
  | { kind: "ended" }
  | { kind: "error"; errorMessage: string }
  | { kind: "aborted" };

type ActiveRunFailure = Extract<SteeredConsultReply, { kind: "error" | "aborted" }>;

type Waiter = {
  registeredAt: number;
  activeRunSpeaksFinal: boolean;
  takesText: boolean;
  addText: (text: string) => void;
  supersede: () => void;
  settle: (reply: Exclude<SteeredConsultReply, { kind: "text" }>) => void;
};

type ActiveRunWatch = {
  waiters: Waiter[];
  unsubscribe: () => void;
  cursor?: { itemId?: string; full: string };
  segment: { start: number; openedAt?: number };
  preambleOpenedAt: Map<string, number>;
  openText?: { itemId?: string; openedAt: number };
  lastCompleted?: string;
  retryGrace?: ReturnType<typeof setTimeout>;
};

const watches = new Map<string, ActiveRunWatch>();
let tick = 0;

function isRealtimeVoiceConsultProvenance(provenance: InputProvenance | undefined): boolean {
  return (
    provenance?.kind === "internal_system" &&
    provenance.sourceTool === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
  );
}

function awaitSteeredConsultReply(
  activeRunId: string,
  options: {
    activeRunSpeaksFinal: boolean;
    onReplyText: () => void;
    onLaterText: (text: string) => void;
    onActiveRunFailed: (failure: ActiveRunFailure) => void;
  },
): { reply: Promise<SteeredConsultReply>; cancel: () => void } {
  let watch = watches.get(activeRunId);
  if (!watch) {
    const created: ActiveRunWatch = {
      waiters: [],
      unsubscribe: () => {},
      segment: { start: 0 },
      preambleOpenedAt: new Map(),
    };
    created.unsubscribe = onAgentEventForRun(activeRunId, (evt) => observe(created, evt));
    watches.set(activeRunId, created);
    watch = created;
  }
  const owner = watch;
  noteOpenText(owner, activeRunId);
  owner.lastCompleted = undefined;
  const { promise: reply, resolve } = createDeferredCore<SteeredConsultReply>();
  let replied = false;
  const settleReply = (result: SteeredConsultReply) => {
    replied = true;
    clearTimeout(timer);
    resolve(result);
  };
  const timer = setTimeout(() => settleReply({ kind: "ended" }), STEERED_CONSULT_REPLY_TIMEOUT_MS);
  timer.unref?.();
  const remove = () => {
    owner.waiters = owner.waiters.filter((entry) => entry !== waiter);
    if (owner.waiters.length === 0 && watches.get(activeRunId) === owner) {
      watches.delete(activeRunId);
      clearTimeout(owner.retryGrace);
      owner.unsubscribe();
    }
  };
  const waiter: Waiter = {
    registeredAt: ++tick,
    activeRunSpeaksFinal: options.activeRunSpeaksFinal,
    takesText: true,
    addText: (text) => {
      if (replied) {
        options.onLaterText(text);
      } else {
        options.onReplyText();
        settleReply({ kind: "text", text });
      }
    },
    supersede: () => {
      if (replied) {
        waiter.takesText = false;
      } else {
        waiter.settle({ kind: "ended" });
      }
    },
    settle: (result) => {
      remove();
      settleReply(result);
      if (result.kind !== "ended") {
        options.onActiveRunFailed(result);
      }
    },
  };
  owner.waiters.push(waiter);
  return { reply, cancel: () => waiter.settle({ kind: "ended" }) };
}

function observe(watch: ActiveRunWatch, evt: AgentEventPayload): void {
  const data = evt.data;
  if (evt.stream === "assistant") {
    if (typeof data.completedText === "string") {
      const openedAt = watch.segment.openedAt ?? watch.openText?.openedAt ?? ++tick;
      resetSegment(watch);
      deliver(watch, data.completedText, openedAt);
      return;
    }
    observeAssistantText(watch, data);
    return;
  }
  if (evt.stream === "item" && data.kind === "preamble") {
    const itemId = typeof data.itemId === "string" ? data.itemId : "";
    const openedAt = watch.preambleOpenedAt.get(itemId) ?? textOpenedAt(watch, itemId);
    watch.preambleOpenedAt.set(itemId, openedAt);
    if (data.phase === "end" && typeof data.progressText === "string") {
      watch.preambleOpenedAt.delete(itemId);
      flush(watch);
      deliver(watch, data.progressText, openedAt);
    }
    return;
  }
  if ((evt.stream === "tool" || evt.stream === "item") && data.phase === "start") {
    flush(watch);
    return;
  }
  if (evt.stream !== "lifecycle") {
    return;
  }
  clearTimeout(watch.retryGrace);
  if (data.phase !== "end" && data.phase !== "error") {
    return;
  }
  const outcome = buildAgentRunTerminalOutcomeFromLifecycleEvent({ phase: data.phase, data });
  const classification = classifyAgentRunTerminalOutcome(outcome);
  if (classification === "success") {
    flush(watch, true);
    settleAll(watch, { kind: "ended" });
    return;
  }
  resetSegment(watch);
  if (classification === "cancellation") {
    settleAll(watch, { kind: "aborted" });
    return;
  }
  const { errorMessage = RUN_FAILURE_FALLBACK_SUMMARY } = projectPublicLifecycleChatError(
    data,
    outcome.error ?? data.error,
    "speech",
  );
  const timeoutMessage =
    classification === "timeout" && errorMessage === RUN_FAILURE_FALLBACK_SUMMARY
      ? renderClassifiedAssistantRequestFailureCopy({ reason: "timeout" })
      : undefined;
  const error: SteeredConsultReply = {
    kind: "error",
    errorMessage: timeoutMessage ?? errorMessage,
  };
  if (isDefinitiveRunLifecycle({ phase: data.phase, data })) {
    settleAll(watch, error);
    return;
  }
  watch.retryGrace = setTimeout(() => settleAll(watch, error), AGENT_RUN_TERMINAL_RETRY_GRACE_MS);
  watch.retryGrace.unref?.();
}

function settleAll(watch: ActiveRunWatch, reply: Parameters<Waiter["settle"]>[0]): void {
  for (const waiter of watch.waiters) {
    waiter.settle(reply);
  }
}

function observeAssistantText(watch: ActiveRunWatch, data: Record<string, unknown>): void {
  const text = typeof data.text === "string" ? data.text : undefined;
  const delta = typeof data.delta === "string" ? data.delta : undefined;
  if (text === undefined && delta === undefined) {
    return;
  }
  const itemId = typeof data.itemId === "string" ? data.itemId : undefined;
  if (watch.cursor && watch.cursor.itemId !== itemId) {
    flush(watch);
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
    watch.segment.openedAt = textOpenedAt(watch, itemId);
    watch.lastCompleted = undefined;
  }
}

function flush(watch: ActiveRunWatch, runEnded = false): void {
  const openedAt = watch.segment.openedAt;
  const text = watch.cursor?.full.slice(watch.segment.start) ?? "";
  resetSegment(watch);
  if (openedAt !== undefined) {
    deliver(watch, text, openedAt, runEnded);
  }
}

function textOpenedAt(watch: ActiveRunWatch, itemId: string | undefined): number {
  const open = watch.openText;
  return open && (open.itemId === undefined || open.itemId === itemId) ? open.openedAt : ++tick;
}

function noteOpenText(watch: ActiveRunWatch, activeRunId: string): void {
  const open = getAgentRunContext(activeRunId)?.openText;
  if (open && !watch.openText && watch.segment.openedAt === undefined) {
    watch.openText = { ...open, openedAt: ++tick };
  }
}

function resetSegment(watch: ActiveRunWatch): void {
  watch.openText = undefined;
  watch.segment = { start: watch.cursor?.full.length ?? 0 };
}

function deliver(watch: ActiveRunWatch, rawText: string, openedAt: number, runEnded = false): void {
  const text = rawText.trim();
  if (!text || text === watch.lastCompleted || isSilentReplyText(text)) {
    return;
  }
  watch.lastCompleted = text;
  const eligible = watch.waiters.filter(
    (waiter) => waiter.takesText && waiter.registeredAt < openedAt,
  );
  const newest = eligible.findLast((waiter) => !(runEnded && waiter.activeRunSpeaksFinal));
  for (const waiter of eligible) {
    if (waiter !== newest) {
      waiter.supersede();
    }
  }
  newest?.addText(text);
}

export type SteeredConsultOutcome =
  | { kind: "completed" }
  | { kind: "error"; errorMessage: string }
  | { kind: "aborted" };

export type SteeredConsultReplyHandle = {
  submitReply: (abortSignal: AbortSignal) => Promise<SteeredConsultOutcome>;
  cancel: () => void;
};

export function beginSteeredConsultReply(params: {
  ctx: Pick<RuntimeMsgContext, "InputProvenance">;
  requesterConnId: string | undefined;
  consultRunId: string;
  steeredRunId: string;
}): SteeredConsultReplyHandle | undefined {
  const { requesterConnId: connId, consultRunId, steeredRunId } = params;
  if (!connId || !isRealtimeVoiceConsultProvenance(params.ctx.InputProvenance)) {
    return undefined;
  }
  const calls = listTalkRealtimeRelayRunCalls(connId, consultRunId);
  if (calls.length === 0) {
    return undefined;
  }
  const activeRunSpeaksFinal = resolveClientVoiceRunBinding(steeredRunId) !== undefined;
  const spokenRunId = activeRunSpeaksFinal ? steeredRunId : undefined;
  const laterTextStop = new AbortController();
  const replyStop = new AbortController();
  let failure: ActiveRunFailure | undefined;
  let turn: ReturnType<typeof reserveTalkRealtimeRelaySpeech> | undefined;
  const { reply, cancel: endWait } = awaitSteeredConsultReply(steeredRunId, {
    activeRunSpeaksFinal,
    onReplyText: () => {
      turn = reserveTalkRealtimeRelaySpeech(calls, spokenRunId);
    },
    onLaterText: (text) => {
      void speakTalkRealtimeRelayLaterText({
        calls,
        text,
        signal: laterTextStop.signal,
        ...(spokenRunId ? { activeRunId: spokenRunId } : {}),
      });
    },
    onActiveRunFailed: (result) => {
      failure = result;
      replyStop.abort();
      if (result.kind === "aborted") {
        laterTextStop.abort();
      }
    },
  });
  const cancel = () => {
    laterTextStop.abort();
    endWait();
    turn?.release();
  };
  const submitReply = async (abortSignal: AbortSignal): Promise<SteeredConsultOutcome> => {
    const settled = await reply;
    if (abortSignal.aborted || settled.kind === "ended") {
      return { kind: "completed" };
    }
    let withdrawn: Promise<unknown> | undefined;
    if (settled.kind === "text") {
      const { text } = settled;
      const signal = AbortSignal.any([abortSignal, replyStop.signal]);
      const submission = submitTalkRealtimeRelayRunResult({
        calls,
        signal,
        result: { result: text },
        turn,
        ...(spokenRunId ? { spoken: { activeRunId: spokenRunId, text } } : {}),
      });
      const accepted = await racePromiseWithAbortSignal(submission, signal).catch(
        (error: unknown) => {
          if (!signal.aborted) {
            throw error;
          }
          return true;
        },
      );
      if (abortSignal.aborted || !signal.aborted) {
        return accepted
          ? { kind: "completed" }
          : { kind: "error", errorMessage: STEERED_CONSULT_DELIVERY_ERROR };
      }
      withdrawn = submission.catch(() => {});
    }
    const failed = failure?.kind === "error" ? failure : undefined;
    const noticeTurn = failed && reserveTalkRealtimeRelaySpeech(calls);
    const releaseTurn = () => noticeTurn?.release();
    void submitTalkRealtimeRelayRunResult({
      calls,
      signal: abortSignal,
      result: failed
        ? { error: failed.errorMessage }
        : buildRealtimeVoiceAgentCancelProviderResult(),
      turn: noticeTurn,
      notice: { after: withdrawn },
    }).then(releaseTurn, releaseTurn);
    return failed ?? { kind: "aborted" };
  };
  return {
    cancel,
    submitReply: async (abortSignal) => {
      abortSignal.addEventListener("abort", cancel, { once: true });
      if (abortSignal.aborted) {
        cancel();
      }
      try {
        return await submitReply(abortSignal);
      } finally {
        abortSignal.removeEventListener("abort", cancel);
        turn?.release();
      }
    },
  };
}
