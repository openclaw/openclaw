import { afterEach, expect, it, vi } from "vitest";
// Watchdog recovery loads this lazily; preload it so fake timers do not stall the import.
import "../agents/session-placement-admission.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { clearFollowupQueue } from "../auto-reply/reply/queue/state.js";
import { withSessionTurn } from "./session-controller.admission.js";
import { bindSessionControllerSource } from "./session-controller.mailbox-source.js";
import {
  bindSessionControllerInputOperation,
  claimSessionControllerInput,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "./session-controller.mailbox.js";
import { createReplyOperation } from "./session-controller.operation.js";
import {
  findSessionControllerEntry,
  isCurrentSessionControllerOperation,
  markReplyOperationExecutionStarted,
} from "./session-controller.state.js";
import { testing } from "./session-controller.test-support.js";
import { SESSION_WATCHDOG_CLEANUP_MS } from "./session-controller.watchdog-state.js";

const key = "agent:main:unstarted-recovery";
const TEN_MINUTES_MS = 10 * 60_000;

afterEach(() => {
  clearFollowupQueue(key, "reset");
  testing.resetSessionControllerForTest();
  vi.useRealTimers();
});

function source(prompt: string) {
  const run = createQueueTestRun({ prompt });
  run.run.sessionKey = key;
  return run;
}

// A chat input as Gateway chat.send binds it; the visible runner then awaits its claim.
function visibleInput(prompt: string) {
  const input = reserveSessionControllerSource(key, { policy: { mode: "followup" } });
  const run = source(prompt);
  bindSessionControllerSource(input, run);
  return { input, run };
}

function observeSelection(run: ReturnType<typeof source>) {
  const state = { selected: false };
  void claimSessionControllerInput(run).then(
    () => {
      state.selected = true;
    },
    () => undefined,
  );
  return state;
}

// The stalled turn: its input was selected and its reply operation was admitted on that
// claim, then the producer stopped before execution started. It never registers a writer
// fence and never reaches the finally that releases its mailbox claim.
async function stalledUnstartedTurn() {
  const first = visibleInput("first");
  const claim = await claimSessionControllerInput(first.run);
  const operation = createReplyOperation({
    sessionKey: key,
    sessionId: "session-stalled",
    resetTriggered: false,
    mailboxClaim: claim,
  });
  bindSessionControllerInputOperation(first.run, operation);
  return operation;
}

function cleanup(input: ReturnType<typeof visibleInput>["input"]) {
  if (input.claim) {
    releaseSessionControllerClaim(input.claim);
  }
  retireSessionControllerInput(input);
}

it("selects a waiting chat input after Stop and cleanup retire an unstarted owner", async () => {
  vi.useFakeTimers();
  const operation = await stalledUnstartedTurn();
  expect(operation.phase).toBe("queued");
  const second = visibleInput("second");
  const selection = observeSelection(second.run);
  operation.abortByUser();
  await vi.advanceTimersByTimeAsync(SESSION_WATCHDOG_CLEANUP_MS + TEN_MINUTES_MS);
  expect(operation.watchdog.snapshot().recovery?.status).not.toBe("blocked");
  expect(findSessionControllerEntry(key)?.active).not.toBe(operation);
  expect(selection.selected).toBe(true);
  cleanup(second.input);
});

it("selects a waiting chat input when the watchdog alone recovers an unstarted owner", async () => {
  vi.useFakeTimers();
  const operation = await stalledUnstartedTurn();
  const second = visibleInput("second");
  const selection = observeSelection(second.run);
  // No Stop: the watchdog stops the stalled turn, then expires its cleanup.
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(operation.watchdog.snapshot().recovery?.status).not.toBe("blocked");
  expect(selection.selected).toBe(true);
  cleanup(second.input);
});

it("refuses late producer effects after an unstarted owner is retired", async () => {
  vi.useFakeTimers();
  const operation = await stalledUnstartedTurn();
  operation.abortByUser();
  await vi.advanceTimersByTimeAsync(SESSION_WATCHDOG_CLEANUP_MS + TEN_MINUTES_MS);
  expect(operation.abortSignal.aborted).toBe(true);
  expect(isCurrentSessionControllerOperation(operation)).toBe(false);
  expect(() => operation.registerTerminalProducerFence(async () => true)).toThrow(
    "Operation already settled",
  );
  expect(() => operation.registerExecutionCleanup(async () => {})).toThrow(
    "Operation already settled",
  );
  const late = visibleInput("late");
  await claimSessionControllerInput(late.run);
  expect(() => bindSessionControllerInputOperation(late.run, operation)).toThrow(
    "Foreign operation cannot adopt source custody",
  );
  cleanup(late.input);
});

const reachedExecution = [
  "phase-running",
  "execution-started",
  "backend-attached",
  "execution-cleanup",
] as const;

it.each(reachedExecution)(
  "keeps an owner without a writer fence blocked once it reached %s",
  async (reached) => {
    vi.useFakeTimers();
    const operation = await stalledUnstartedTurn();
    if (reached === "phase-running") {
      operation.setPhase("running");
    } else if (reached === "execution-started") {
      markReplyOperationExecutionStarted(operation);
    } else if (reached === "backend-attached") {
      operation.attachBackend({ kind: "embedded", cancel: vi.fn() });
    } else {
      operation.registerExecutionCleanup(async () => {});
    }
    const second = visibleInput("second");
    const selection = observeSelection(second.run);
    operation.abortByUser();
    await vi.advanceTimersByTimeAsync(SESSION_WATCHDOG_CLEANUP_MS + TEN_MINUTES_MS);
    expect(operation.watchdog.snapshot().recovery?.status).toBe("blocked");
    expect(findSessionControllerEntry(key)?.active).toBe(operation);
    expect(selection.selected).toBe(false);
    operation.complete();
  },
);

// An ACP turn inherits the admitted owner through withSessionTurn, which retains execution
// before its producer runs. The operation stays queued with no fence, backend or execution
// cleanup while the stream runs, and a stream that has not unwound ignores Stop.
it("keeps an owner whose native turn still holds execution until the borrower settles", async () => {
  vi.useFakeTimers();
  const operation = await stalledUnstartedTurn();
  let finishStream!: () => void;
  const stream = new Promise<void>((resolve) => {
    finishStream = resolve;
  });
  const turn = withSessionTurn({ sessionKey: key, replyOperation: operation }, () => stream);
  const second = visibleInput("second");
  const selection = observeSelection(second.run);
  expect(operation.phase).toBe("queued");
  operation.abortByUser();
  await vi.advanceTimersByTimeAsync(SESSION_WATCHDOG_CLEANUP_MS + TEN_MINUTES_MS);
  expect(operation.watchdog.snapshot().recovery?.status).toBe("blocked");
  expect(findSessionControllerEntry(key)?.active).toBe(operation);
  expect(selection.selected).toBe(false);
  // The outer producer completes; custody defers it until the borrowed stream settles.
  operation.complete();
  await vi.advanceTimersByTimeAsync(0);
  expect(findSessionControllerEntry(key)?.active).toBe(operation);
  finishStream();
  await turn;
  await vi.advanceTimersByTimeAsync(0);
  expect(isCurrentSessionControllerOperation(operation)).toBe(false);
  cleanup(second.input);
});
