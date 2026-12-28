import type {
  AcpRuntime,
  AcpRuntimeEvent,
  AcpRuntimeTurnInput,
} from "@openclaw/acp-core/runtime/types";
import { runWithAgentToolSourceExecutionScope } from "../../agents/agent-tool-source-execution-guard.js";
import { ACP_DISCONNECT_RE } from "../../agents/failover/message-patterns.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { isAbortError } from "../../infra/abort-signal.js";
import type { SessionControllerWatchdogAttempt } from "../../sessions/session-controller.watchdog.js";
import { AcpRuntimeError, createAcpDisconnectError } from "../runtime/errors.js";
import { createAcpToolTracker } from "../tool-status.js";
import { normalizeAcpErrorCode } from "./manager.utils.js";
import { normalizeText } from "./runtime-options.js";

const RUNNING_COMMAND = [{ kind: "exec", phase: "running", deadlineSource: "none" }] as const;

type AcpTurnOutputEvent = Extract<AcpRuntimeEvent, { type: "text_delta" | "tool_call" }>;

export function createAcpTurnProgressReporter(
  watchdog: Pick<SessionControllerWatchdogAttempt, "progress" | "beginTool"> | undefined,
  signal: AbortSignal,
): (event: AcpTurnOutputEvent) => void {
  const runningTools = new Map<string, () => void>();
  const tools = createAcpToolTracker();
  return (event) => {
    if (!watchdog || signal.aborted) {
      return;
    }
    if (event.type === "text_delta") {
      if (event.text.trim()) {
        watchdog.progress("semantic", "acp:text");
      }
      return;
    }
    const tool = tools.observe(event);
    if (tool?.ended) {
      runningTools.get(tool.id)?.();
      runningTools.delete(tool.id);
      watchdog.progress("semantic", "acp:tool_completed");
    } else if (tool && event.status === "in_progress" && !runningTools.has(tool.id)) {
      runningTools.set(
        tool.id,
        watchdog.beginTool({
          toolCallId: tool.id,
          toolName: `acp:${event.kind ?? "tool"}`,
          get awaiting() {
            return tool.commandRunning ? RUNNING_COMMAND : undefined;
          },
        }),
      );
    }
  };
}

type AcpTurnEventGate = {
  open: boolean;
  pendingDelivery?: Promise<void>;
};

type AcpTurnStreamOutcome = {
  sawOutput: boolean;
  terminalStatus?: "completed" | "cancelled";
};

async function consumeAcpTurnEvents(params: {
  events: AsyncIterable<AcpRuntimeEvent>;
  eventGate: AcpTurnEventGate;
  onEvent?: (event: AcpRuntimeEvent) => Promise<void> | void;
  onOutputEvent?: (event: AcpTurnOutputEvent) => Promise<void> | void;
}): Promise<AcpTurnStreamOutcome> {
  let streamError: AcpRuntimeError | null = null;
  let sawOutput = false;
  let terminalStatus: AcpTurnStreamOutcome["terminalStatus"];

  for await (const event of params.events) {
    if (!params.eventGate.open) {
      continue;
    }
    let forwardedEvent = event;
    if (event.type === "done") {
      terminalStatus =
        event.status ??
        (event.stopReason === "cancel" ||
        event.stopReason === "cancelled" ||
        event.stopReason === "manual-cancel"
          ? "cancelled"
          : "completed");
      forwardedEvent = { ...event, status: terminalStatus };
    } else if (event.type === "error") {
      streamError = new AcpRuntimeError(
        normalizeAcpErrorCode(event.code),
        normalizeText(event.message) || "ACP turn failed before completion.",
        event.detailCode ? { detailCode: event.detailCode } : undefined,
      );
    }
    const outputEvent =
      event.type === "text_delta" || event.type === "tool_call" ? event : undefined;
    if (outputEvent) {
      sawOutput = true;
    }
    params.eventGate.pendingDelivery = Promise.resolve(
      outputEvent ? params.onOutputEvent?.(outputEvent) : undefined,
    ).then(() => params.onEvent?.(forwardedEvent));
    try {
      await params.eventGate.pendingDelivery;
    } finally {
      params.eventGate.pendingDelivery = undefined;
    }
  }

  if (params.eventGate.open && streamError) {
    throw streamError;
  }

  return {
    sawOutput,
    terminalStatus,
  };
}

function waitForQueuedEvents(): Promise<"pending"> {
  return new Promise((resolve) => {
    setTimeout(() => resolve("pending"), 0);
  });
}

export async function emitCancelledAcpTurn(
  onEvent?: (event: AcpRuntimeEvent) => Promise<void> | void,
): Promise<AcpTurnStreamOutcome> {
  await onEvent?.({ type: "done", status: "cancelled", stopReason: "cancel" });
  return { sawOutput: false, terminalStatus: "cancelled" };
}

type StreamParams = {
  disconnect?: {
    provider: string;
    model?: string;
    onFailure: (error: AcpRuntimeError, replaySafe: boolean) => void;
  };
  runtime: AcpRuntime;
  source?: SessionSourceAssertion;
  turn: AcpRuntimeTurnInput;
  eventGate: AcpTurnEventGate;
  onBeforePrompt?: () => Promise<void> | void;
  onCancellation?: () => Promise<void>;
  onPromptStarted?: (params: { authoritative: boolean }) => Promise<void> | void;
  onEvent?: (event: AcpRuntimeEvent) => Promise<void> | void;
  onOutputEvent?: (event: AcpTurnOutputEvent) => Promise<void> | void;
};

function disconnectMessage(error: unknown): string | undefined {
  if (!(error instanceof Error) || isAbortError(error)) {
    return undefined;
  }
  const code = "code" in error ? error.code : undefined;
  const detail = "detailCode" in error ? error.detailCode : undefined;
  if (code && code !== "ACP_TURN_FAILED" && code !== "ECONNRESET" && code !== "EPIPE") {
    return undefined;
  }
  if (detail && detail !== "AGENT_DISCONNECTED") {
    return undefined;
  }
  const message = error.message.trim();
  if (ACP_DISCONNECT_RE.test(message)) {
    return message;
  }
  if (
    detail === "AGENT_DISCONNECTED" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    /^(?:socket hang up|(?:read )?ECONNRESET|(?:write )?EPIPE)$/i.test(message)
  ) {
    return "ACP agent disconnected during request";
  }
  return undefined;
}

export async function consumeAcpTurnStream(params: StreamParams): Promise<AcpTurnStreamOutcome> {
  const { disconnect, turn, eventGate } = params;
  if (!disconnect) {
    return await consumeStream(params);
  }
  let replayConfirmed = false;
  let replayBlocked = false;
  let sawOutput = false;
  let terminalStatus: AcpTurnStreamOutcome["terminalStatus"];
  let failureEvent: Extract<AcpRuntimeEvent, { type: "error" }> | undefined;
  try {
    const outcome = await consumeStream({
      ...params,
      onOutputEvent: (event) => {
        sawOutput = true;
        replayBlocked = true;
        return params.onOutputEvent?.(event);
      },
      onReplayConfirmed: () => {
        replayConfirmed = true;
      },
      onUncertainResult: () => {
        replayBlocked = true;
      },
      onEvent: async (event) => {
        if (event.type === "error") {
          if (failureEvent || event.retryable === false) {
            replayBlocked = true;
          }
          failureEvent = event;
          return;
        }
        if (
          event.type !== "status" ||
          event.compaction ||
          (event.tag !== "usage_update" && event.tag !== "available_commands_update")
        ) {
          replayBlocked = true;
        }
        await params.onEvent?.(event);
        if (event.type === "done") {
          terminalStatus = event.status;
        }
      },
    });
    if (!outcome.terminalStatus && eventGate.open && turn.signal?.aborted) {
      return await emitCancelledAcpTurn(params.onEvent);
    }
    return outcome;
  } catch (error) {
    const message = disconnectMessage(error);
    if (message && terminalStatus) {
      return { sawOutput, terminalStatus };
    }
    if (
      eventGate.open &&
      turn.signal?.aborted &&
      (message || (failureEvent && !params.runtime.startTurn))
    ) {
      return await emitCancelledAcpTurn(params.onEvent);
    }
    if (message && eventGate.open && !turn.signal?.aborted) {
      const dropped = createAcpDisconnectError(message, disconnect);
      disconnect.onFailure(dropped, replayConfirmed && !replayBlocked && turn.mode === "prompt");
      throw dropped;
    }
    if (failureEvent && eventGate.open && !turn.signal?.aborted) {
      await params.onEvent?.(failureEvent);
    }
    throw error;
  }
}

async function consumeStream(
  params: StreamParams & { onReplayConfirmed?: () => void; onUncertainResult?: () => void },
): Promise<AcpTurnStreamOutcome> {
  if (params.turn.signal?.aborted) {
    await params.onCancellation?.();
    return await emitCancelledAcpTurn(params.onEvent);
  }
  if (params.onBeforePrompt) {
    await params.onBeforePrompt();
  }
  if (params.turn.signal?.aborted) {
    await params.onCancellation?.();
    return await emitCancelledAcpTurn(params.onEvent);
  }
  if (params.runtime.startTurn) {
    const startTurn = params.runtime.startTurn.bind(params.runtime);
    const { turn } = await runWithAgentToolSourceExecutionScope(params.source, async () => {
      params.source?.();
      return { turn: startTurn(params.turn) };
    });
    const closeStream = async (reason: string) => {
      try {
        await turn.closeStream({ reason });
      } catch {
        params.onUncertainResult?.();
      }
    };
    let promptReadinessOpen = true;
    let submissionRejected = false;
    let promptNotificationStarted = false;
    const readinessPromise = turn.promptStarted?.then(
      async () => {
        if (!promptReadinessOpen || !params.eventGate.open) {
          return { kind: "prompt-start-closed" as const };
        }
        promptNotificationStarted = true;
        try {
          await params.onPromptStarted?.({ authoritative: true });
        } catch (error) {
          return { kind: "prompt-start-error" as const, error };
        }
        return { kind: "prompt-started" as const };
      },
      (error: unknown) => {
        submissionRejected = promptReadinessOpen;
        return { kind: "prompt-start-error" as const, error };
      },
    );
    const resultPromise = turn.result.then(
      async (result) => {
        promptReadinessOpen = false;
        if (promptNotificationStarted) {
          await readinessPromise;
        }
        return { kind: "result" as const, result };
      },
      async (error: unknown) => {
        promptReadinessOpen = false;
        if (promptNotificationStarted) {
          await readinessPromise;
        }
        return { kind: "result-error" as const, error };
      },
    );
    const eventsPromise = consumeAcpTurnEvents({
      events: turn.events,
      eventGate: params.eventGate,
      onEvent: params.onEvent,
      onOutputEvent: params.onOutputEvent,
    }).then(
      (outcome) => ({ kind: "events" as const, outcome }),
      async (error: unknown) => {
        await turn.cancel({ reason: "turn-events-error" }).catch(() => {});
        await closeStream("turn-events-error");
        await resultPromise;
        return { kind: "event-error" as const, error };
      },
    );

    if (readinessPromise) {
      const readiness = await Promise.race([readinessPromise, resultPromise]);
      if (readiness.kind === "prompt-start-error") {
        await closeStream("turn-prompt-start-error");
        const terminalOutcome = await resultPromise;
        if (terminalOutcome.kind === "result" && terminalOutcome.result.status === "completed") {
          throw readiness.error;
        }
      }
    } else {
      await params.onPromptStarted?.({ authoritative: false });
    }

    const firstOutcome = await Promise.race([eventsPromise, resultPromise]);
    if (firstOutcome.kind === "event-error") {
      throw firstOutcome.error;
    }
    const terminalOutcome = firstOutcome.kind === "events" ? await resultPromise : firstOutcome;
    if (terminalOutcome.kind === "result-error") {
      params.onUncertainResult?.();
      await closeStream("turn-result-error");
      throw terminalOutcome.error;
    }
    const result = terminalOutcome.result;

    let eventOutcome = firstOutcome.kind === "events" ? firstOutcome.outcome : null;
    let closedTerminalStream = false;
    while (!eventOutcome) {
      await params.eventGate.pendingDelivery?.catch(() => {});
      let eventsOutcome = await Promise.race([eventsPromise, waitForQueuedEvents()]);
      if (eventsOutcome === "pending") {
        if (params.eventGate.pendingDelivery) {
          continue;
        }
        await closeStream(`turn-result-${result.status}`);
        closedTerminalStream = true;
        params.onUncertainResult?.();
        eventsOutcome = await eventsPromise;
      }
      if (eventsOutcome.kind === "event-error") {
        throw eventsOutcome.error;
      }
      eventOutcome = eventsOutcome.outcome;
    }
    if (result.status !== "completed" && !closedTerminalStream) {
      await closeStream(`turn-result-${result.status}`);
    }
    const { eventGate, onEvent } = params;
    if (eventGate.open) {
      if (result.status === "completed" || result.status === "cancelled") {
        await onEvent?.({
          type: "done",
          status: result.status,
          ...(result.stopReason ? { stopReason: result.stopReason } : {}),
        });
      } else {
        await onEvent?.({
          type: "error",
          code: normalizeAcpErrorCode(result.error.code),
          ...(result.error.detailCode ? { detailCode: result.error.detailCode } : {}),
          message: normalizeText(result.error.message) || "ACP turn failed before completion.",
          ...(result.error.retryable === undefined ? {} : { retryable: result.error.retryable }),
        });
      }
    }
    if (result.status === "failed") {
      if (result.replaySafe === true || (submissionRejected && result.replaySafe !== false)) {
        params.onReplayConfirmed?.();
      }
      throw new AcpRuntimeError(
        normalizeAcpErrorCode(result.error.code),
        normalizeText(result.error.message) || "ACP turn failed before completion.",
        result.error.detailCode ? { detailCode: result.error.detailCode } : undefined,
      );
    }
    return {
      sawOutput: eventOutcome.sawOutput,
      terminalStatus: result.status,
    };
  }

  const events = startLegacyTurnEvents(params.runtime, params.turn, params.source);
  await params.onPromptStarted?.({ authoritative: false });
  return await consumeAcpTurnEvents({
    events,
    eventGate: params.eventGate,
    onEvent: params.onEvent,
    onOutputEvent: params.onOutputEvent,
  });
}

async function* startLegacyTurnEvents(
  runtime: AcpRuntime,
  turn: AcpRuntimeTurnInput,
  source: SessionSourceAssertion | undefined,
): AsyncGenerator<AcpRuntimeEvent> {
  let iterator: AsyncIterator<AcpRuntimeEvent> | undefined;
  try {
    const started = await runWithAgentToolSourceExecutionScope(source, async () => {
      source?.();
      const current = runtime.runTurn(turn)[Symbol.asyncIterator]();
      iterator = current;
      return { iterator: current, next: await current.next() };
    });
    let next = started.next;
    while (!next.done) {
      yield next.value;
      next = await started.iterator.next();
    }
    iterator = undefined;
  } finally {
    await iterator?.return?.();
  }
}
