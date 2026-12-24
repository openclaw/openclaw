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
import { renderClassifiedAssistantRequestFailureCopy } from "../../shared/provider-run-failure-presentation.js";
import { RUN_FAILURE_FALLBACK_SUMMARY } from "../../shared/run-failure-notice.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../talk/agent-consult-tool.js";
import { buildRealtimeVoiceAgentCancelProviderResult } from "../../talk/agent-run-control-shared.js";
import { resolveClientVoiceRunBinding } from "../../talk/client-voice-session.js";
import { projectPublicLifecycleChatError } from "../server-chat-error-kind.js";
import {
  listTalkRealtimeRelayRunCalls,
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
  /** The text that the run was writing when the watch began, until it is complete. */
  openText?: { itemId?: string };
  lastCompleted?: string;
  retryGrace?: ReturnType<typeof setTimeout>;
};

const watches = new Map<string, ActiveRunWatch>();
const OPEN_BEFORE_WATCH = 0;
let tick = OPEN_BEFORE_WATCH;

function isRealtimeVoiceConsultProvenance(provenance: InputProvenance | undefined): boolean {
  return (
    provenance?.kind === "internal_system" &&
    provenance.sourceTool === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
  );
}

function awaitSteeredConsultReply(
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
      openText: getAgentRunContext(activeRunId)?.openText,
    };
    created.unsubscribe = onAgentEventForRun(activeRunId, (evt) => observe(created, evt));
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
      clearTimeout(owner.retryGrace);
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

function observe(watch: ActiveRunWatch, evt: AgentEventPayload): void {
  const data = evt.data;
  if (evt.stream === "assistant") {
    if (typeof data.completedText === "string") {
      const openedAt = watch.segment.openedAt ?? (watch.openText ? OPEN_BEFORE_WATCH : ++tick);
      resetSegment(watch);
      if (data.completedText.trim() !== watch.lastCompleted) {
        deliver(watch, data.completedText, openedAt);
      }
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

function settleAll(watch: ActiveRunWatch, reply: SteeredConsultReply): void {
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
  return open && (open.itemId === undefined || open.itemId === itemId) ? OPEN_BEFORE_WATCH : ++tick;
}

function resetSegment(watch: ActiveRunWatch): void {
  watch.openText = undefined;
  watch.segment = { start: watch.cursor?.full.length ?? 0 };
}

function deliver(watch: ActiveRunWatch, rawText: string, openedAt: number, runEnded = false): void {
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
  /** Resolves after the provider took the reply, or with a public message if it refused. */
  submitReply: (abortSignal: AbortSignal) => Promise<string | undefined>;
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
  const { reply, cancel } = awaitSteeredConsultReply(steeredRunId, { activeRunSpeaksFinal });
  return {
    cancel,
    submitReply: async (abortSignal) => {
      abortSignal.addEventListener("abort", cancel, { once: true });
      if (abortSignal.aborted) {
        cancel();
      }
      const settled = await reply;
      abortSignal.removeEventListener("abort", cancel);
      if (abortSignal.aborted || settled.kind === "ended") {
        return undefined;
      }
      const submission = submitTalkRealtimeRelayRunResult({
        calls,
        signal: abortSignal,
        result:
          settled.kind === "text"
            ? { result: settled.text }
            : settled.kind === "error"
              ? { error: settled.errorMessage }
              : buildRealtimeVoiceAgentCancelProviderResult(),
        ...(settled.kind === "text" && activeRunSpeaksFinal
          ? { spoken: { activeRunId: steeredRunId, text: settled.text } }
          : {}),
      });
      // A provider may hold the reply while it reconnects; Stop must not wait for that.
      const accepted = await racePromiseWithAbortSignal(submission, abortSignal).catch(
        (error: unknown) => {
          if (abortSignal.aborted) {
            return true;
          }
          throw error;
        },
      );
      return accepted ? undefined : STEERED_CONSULT_DELIVERY_ERROR;
    },
  };
}
