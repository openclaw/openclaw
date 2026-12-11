import { performance } from "node:perf_hooks";
import {
  createSessionActivityNoteState,
  flushSessionActivityAssistantNote,
  noteSessionActivityEvent,
} from "../../agents/session-activity-notes.js";
import { sessionUtilityPrimaryForModel } from "../../agents/session-utility-primary.js";
import { isCommandBearingToolCall } from "../../agents/tool-display.js";
import { resolveUtilityModelSelectionForAgent } from "../../agents/utility-model.js";
import { PROGRESS_STATUS_PREAMBLE_FRESH_MS } from "../../channels/progress-draft-compositor.js";
import { sanitizeProgressStatusText } from "../../channels/progress-draft-status-text.js";
import { isChannelProgressDraftWorkToolName } from "../../channels/streaming.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import type { AgentEventPayload, AgentEventStream } from "../../infra/agent-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { compactProgressText } from "../../shared/text-truncate.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import {
  generateNarrationWithUtilityModel,
  prepareNarrationModel,
  type ProgressNarrationInput,
} from "./progress-narrator-model.js";

const narratorLog = createSubsystemLogger("auto-reply/progress-narrator");

const MIN_INTERVAL_MS = 12_000;
const NARRATION_TIMEOUT_MS = 10_000;
const NARRATION_MAX_CHARS = 280;
const NARRATION_NOTE_MAX_CHARS = 160;
const VISIBILITY_RETRY_MS = 1_000;
// Keep hidden-draft polling bounded even when a channel never exposes the draft.
const MAX_VISIBILITY_RETRIES = 30;
const PREAMBLE_RETRY_EPSILON_MS = 1;
const MAX_NARRATIONS_PER_TURN = 30;
const MAX_CONSECUTIVE_FAILURES = 2;
type CommandOutputPayload = Parameters<NonNullable<InternalGetReplyOptions["onCommandOutput"]>>[0];

function normalizeNarrationText(raw: string): string {
  const collapsed = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'`“”]+|["'`“”]+$/gu, "")
    .trim();
  return compactProgressText(collapsed, NARRATION_MAX_CHARS);
}

/** Requires onNarrationUpdate and a utility model; utilityModel: "" disables narration. */
export function attachProgressNarratorToReplyOptions(params: {
  cfg: OpenClawConfig;
  agentId: string;
  model?: { provider: string; model: string };
  authProfileId?: string;
  userMessage?: string;
  opts?: InternalGetReplyOptions;
  /** Model-locked native sessions must never invoke the utility model. */
  disabled?: boolean;
}): InternalGetReplyOptions | undefined {
  const opts = params.opts;
  const onNarrationUpdate = opts?.onNarrationUpdate;
  if (!opts || !onNarrationUpdate || params.disabled === true) {
    return opts;
  }
  const sessionPrimary =
    params.model && sessionUtilityPrimaryForModel(params.model, params.authProfileId);
  const modelPolicy = opts.operatorAuthority?.modelPolicy;
  const utility = resolveUtilityModelSelectionForAgent({
    cfg: params.cfg,
    agentId: params.agentId,
    ...sessionPrimary,
    modelPolicy,
  });
  if (!("modelRef" in utility)) {
    return opts;
  }
  const { cfg, agentId } = params;
  const { abortSignal, isProgressDraftVisible } = opts;
  const hideCommandText = opts.narrationHideCommandText === true;
  const onUpdate = onNarrationUpdate;
  let activity = createSessionActivityNoteState();
  let disabled = false;
  let inFlight = false;
  let pendingImmediate = false;
  let noteSequenceAtLastRun = -1;
  let lastRunAt = 0;
  let narrationCount = 0;
  let consecutiveFailures = 0;
  let lastText = "";
  let preparedPromise: ReturnType<typeof prepareNarrationModel> | undefined;
  let utilityModelLabel: string | undefined;
  let lastPreambleAt: number | undefined;
  let visibilityRetryCount = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryImmediate = false;
  // Each turn owns cancellation; replacing it fences old continuations without
  // discarding the model selection shared by queued turns.
  let turnController = new AbortController();
  let userMessage = params.userMessage ?? "";

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    retryImmediate = false;
  };

  const stopTurn = () => {
    turnController.abort();
    inFlight = false;
    pendingImmediate = false;
    clearRetryTimer();
  };

  const resetTurnState = () => {
    stopTurn();
    turnController = new AbortController();
    // Queued turns reuse the narrator lifecycle but not the primary request.
    // Empty context is safer than describing follow-up work with stale intent.
    userMessage = "";
    activity = createSessionActivityNoteState();
    disabled = false;
    noteSequenceAtLastRun = -1;
    lastRunAt = 0;
    narrationCount = 0;
    consecutiveFailures = 0;
    lastText = "";
    lastPreambleAt = undefined;
    visibilityRetryCount = 0;
  };

  // Stopping mid-turn must clear any rendered narration so the channel draft
  // falls back to raw tool lines instead of pinning stale status text.
  function disableNarration() {
    clearRetryTimer();
    if (disabled) {
      return;
    }
    disabled = true;
    if (!lastText || abortSignal?.aborted) {
      return;
    }
    lastText = "";
    void Promise.resolve()
      .then(() => onUpdate({ text: "" }))
      .catch((err: unknown) => {
        logVerbose(`progress-narrator: narration clear failed: ${String(err)}`);
      });
  }

  const generate = async (input: ProgressNarrationInput, turnSignal: AbortSignal) => {
    const deadline = performance.now() + NARRATION_TIMEOUT_MS;
    const controller = new AbortController();
    const signal = AbortSignal.any([turnSignal, controller.signal]);
    const timeout = setTimeout(() => controller.abort(), NARRATION_TIMEOUT_MS);
    try {
      // Preparation shares the request budget, but stays awaited so expired work
      // cannot abandon the cached route or start another preparation in parallel.
      const prepared = await (preparedPromise ??= prepareNarrationModel({
        cfg,
        agentId,
        sessionPrimary,
        modelPolicy,
      }));
      // Failed or borrowed routes recheck credentials on the next narration.
      if (!prepared || prepared.agentHarnessRuntimeOverride) {
        preparedPromise = undefined;
      }
      const remainingTimeoutMs = deadline - performance.now();
      if (signal.aborted || remainingTimeoutMs <= 0) {
        return null;
      }
      if (!prepared) {
        disableNarration();
        return null;
      }
      const { provider, model, authProfileId } = prepared;
      utilityModelLabel = `${provider}/${model}${authProfileId ? ` via ${authProfileId}` : ""}`;
      const outcome = await generateNarrationWithUtilityModel({
        cfg,
        prepared,
        input,
        abortSignal: signal,
        operatorAuthority: opts.operatorAuthority,
        // Runtime timers require integer milliseconds; the outer deadline stays exact.
        timeoutMs: Math.ceil(remainingTimeoutMs),
      });
      return signal.aborted || performance.now() >= deadline ? null : outcome;
    } finally {
      clearTimeout(timeout);
    }
  };

  const recordEvent = (
    stream: AgentEventStream,
    data: Record<string, unknown>,
    options?: { immediate?: boolean; flushAssistant?: boolean },
  ): void => {
    if (turnController.signal.aborted || disabled || abortSignal?.aborted) {
      return;
    }
    visibilityRetryCount = 0;
    const sequenceBefore = activity.noteSequence;
    const event: AgentEventPayload = {
      runId: "progress-narrator",
      seq: sequenceBefore + 1,
      stream,
      ts: Date.now(),
      data,
    };
    noteSessionActivityEvent(activity, event, NARRATION_NOTE_MAX_CHARS);
    if (options?.flushAssistant) {
      flushSessionActivityAssistantNote(activity, NARRATION_NOTE_MAX_CHARS);
    }
    if (activity.noteSequence > sequenceBefore) {
      maybeRun(options?.immediate === true);
    }
  };

  // Skips retain note bookkeeping; one replaceable timer rechecks the active gate.
  const scheduleRetry = (delayMs: number, immediate: boolean) => {
    retryImmediate ||= immediate;
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    retryTimer = setTimeout(
      () => {
        retryTimer = undefined;
        const rerunImmediate = retryImmediate;
        retryImmediate = false;
        maybeRun(rerunImmediate);
      },
      Math.max(1, delayMs),
    );
  };

  function maybeRun(immediate: boolean) {
    if (turnController.signal.aborted || disabled || abortSignal?.aborted) {
      clearRetryTimer();
      return;
    }
    let visible: boolean | undefined;
    try {
      visible = isProgressDraftVisible?.();
    } catch (err) {
      // Deferred wakeups may outlive the plugin scope that owns this callback.
      stopTurn();
      narratorLog.warn(`narration stopped after visibility check failed: ${String(err)}`);
      return;
    }
    if (visible === false) {
      if (visibilityRetryCount < MAX_VISIBILITY_RETRIES) {
        visibilityRetryCount += 1;
        scheduleRetry(VISIBILITY_RETRY_MS, immediate);
      }
      return;
    }
    const preambleAge = lastPreambleAt === undefined ? undefined : Date.now() - lastPreambleAt;
    if (preambleAge !== undefined && preambleAge < PROGRESS_STATUS_PREAMBLE_FRESH_MS) {
      scheduleRetry(
        PROGRESS_STATUS_PREAMBLE_FRESH_MS - preambleAge + PREAMBLE_RETRY_EPSILON_MS,
        immediate,
      );
      return;
    }
    // An event or completion wakeup inherits urgency from the timer it replaces.
    const runImmediately = immediate || retryImmediate;
    clearRetryTimer();
    if (inFlight) {
      pendingImmediate ||= runImmediately;
      return;
    }
    if (activity.noteSequence <= Math.max(0, noteSequenceAtLastRun)) {
      return;
    }
    const remainingInterval = MIN_INTERVAL_MS - (Date.now() - lastRunAt);
    if (!runImmediately && noteSequenceAtLastRun >= 0 && remainingInterval > 0) {
      // Coalesce ordinary tool bursts, but flush the latest notes even if no
      // further event arrives. First updates and failures keep their urgency.
      scheduleRetry(remainingInterval, false);
      return;
    }
    if (narrationCount >= MAX_NARRATIONS_PER_TURN) {
      disableNarration();
      return;
    }
    visibilityRetryCount = 0;
    inFlight = true;
    const runSignal = turnController.signal;
    narrationCount += 1;
    noteSequenceAtLastRun = activity.noteSequence;
    lastRunAt = Date.now();
    const input: ProgressNarrationInput = {
      userMessage,
      activityNotes: activity.notes.map((note) => note.text),
      previousText: lastText,
    };
    void (async () => {
      try {
        const outcome = await generate(input, runSignal);
        if (runSignal.aborted) {
          return;
        }
        const text = outcome?.text ? normalizeNarrationText(outcome.text) : "";
        if (!text) {
          consecutiveFailures += 1;
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            // A dead utility-model credential otherwise degrades silently to raw
            // tool lines; per-attempt detail is verbose-only, so emit one warn
            // per turn naming the model/profile operators must repair.
            narratorLog.warn(
              `narration disabled after ${consecutiveFailures} consecutive failures` +
                (utilityModelLabel ? ` (${utilityModelLabel})` : "") +
                (outcome?.error ? `: ${outcome.error}` : ""),
            );
            disableNarration();
          }
          return;
        }
        consecutiveFailures = 0;
        if (text === lastText || abortSignal?.aborted) {
          return;
        }
        lastText = text;
        await onUpdate({ text });
      } catch (err) {
        logVerbose(`progress-narrator: update failed: ${String(err)}`);
      } finally {
        if (!runSignal.aborted) {
          inFlight = false;
          const rerunImmediate = pendingImmediate;
          pendingImmediate = false;
          // Tool notes received during the request must not wait for another event.
          maybeRun(rerunImmediate);
        }
      }
    })();
  }

  abortSignal?.addEventListener("abort", stopTurn, { once: true });

  const narrator = {
    beginTurn: resetTurnState,
    stopTurn,
    noteToolStart(payload: Parameters<NonNullable<InternalGetReplyOptions["onToolStart"]>>[0]) {
      if (payload.phase !== "start" || !isChannelProgressDraftWorkToolName(payload.name)) {
        return;
      }
      const hideDetail = hideCommandText && isCommandBearingToolCall(payload.name, payload.args);
      recordEvent("tool", {
        phase: "start",
        name: payload.name,
        ...(hideDetail ? {} : { args: payload.args }),
      });
    },
    noteCommandOutput(payload: CommandOutputPayload) {
      if (payload.phase !== "end") {
        return;
      }
      const failed =
        payload.status === "failed" ||
        (typeof payload.exitCode === "number" && payload.exitCode !== 0);
      if (!failed) {
        return;
      }
      // Command-output titles usually carry the raw command text; honor the
      // channel's commandText: "status" policy for the failure note too.
      const title = (!hideCommandText && payload.title) || payload.name || "command";
      recordEvent(
        "command_output",
        {
          phase: "end",
          title,
          name: payload.name,
          status: "failed",
          exitCode: payload.exitCode,
        },
        { immediate: true },
      );
    },
    noteItemEvent(payload: Parameters<NonNullable<InternalGetReplyOptions["onItemEvent"]>>[0]) {
      if (payload.kind === "preamble") {
        const preambleText = sanitizeProgressStatusText(payload.progressText ?? "")
          .replace(/\s+/g, " ")
          .trim();
        if (!preambleText) {
          return;
        }
        lastPreambleAt = Date.now();
        recordEvent("assistant", { text: preambleText }, { flushAssistant: true });
        return;
      }
      if (payload.status !== "failed") {
        return;
      }
      const title = payload.title || payload.name || "step";
      recordEvent(
        "item",
        {
          itemId: payload.itemId || title,
          title,
          status: "failed",
        },
        { immediate: true },
      );
    },
  };
  opts.onProgressNarratorLifecycle?.({
    beginTurn: narrator.beginTurn,
    stopTurn: narrator.stopTurn,
  });
  return {
    ...opts,
    ...(opts.onToolStart && {
      onToolStart: async (payload) => {
        narrator.noteToolStart(payload);
        return await opts.onToolStart?.(payload);
      },
    }),
    onCommandOutput: async (payload) => {
      narrator.noteCommandOutput(payload);
      return await opts.onCommandOutput?.(payload);
    },
    ...(opts.onItemEvent && {
      onItemEvent: async (payload) => {
        narrator.noteItemEvent(payload);
        return await opts.onItemEvent?.(payload);
      },
    }),
  };
}
