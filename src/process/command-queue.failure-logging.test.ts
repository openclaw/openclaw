import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TranscriptNotContinuableError } from "../../packages/agent-core/src/errors.js";
import { FailoverError } from "../agents/failover/error.js";
import { TranscriptContinuationUnsupportedError } from "../agents/model-fallback-transcript-continuation.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../agents/run-termination.js";
import { SessionTranscriptReadFenceError } from "../config/sessions/session-transcript-read-fence-error.js";
import { SessionWorkStartChangedError } from "../config/sessions/work-start-error.js";
import { enqueueCommandInLane, GatewayDrainingError } from "./command-queue.js";
import { resetCommandQueueStateForTest } from "./command-queue.test-support.js";

const diag = vi.hoisted(() => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() }));
// mock-isolation: Capture queue log severity without initializing real diagnostic sinks.
vi.mock("../logging/diagnostic-runtime.js", () => ({
  diagnosticLogger: diag,
  logLaneEnqueue: vi.fn(),
  logLaneDequeue: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  resetCommandQueueStateForTest();
});
afterEach(resetCommandQueueStateForTest);

it.each([
  {
    reason: "a skipped backup",
    error: new TranscriptContinuationUnsupportedError("CLI"),
    modelFallbackCandidate: true,
    reports: 0,
  },
  {
    reason: "an unsupported runtime outside fallback",
    error: new TranscriptContinuationUnsupportedError("CLI"),
    modelFallbackCandidate: false,
    reports: 1,
  },
  {
    reason: "a terminal transcript error with the same code",
    error: new TranscriptNotContinuableError("assistant"),
    modelFallbackCandidate: true,
    reports: 1,
  },
  {
    reason: "an unrelated error with the same name",
    error: Object.assign(new Error("task failed"), {
      name: "TranscriptContinuationUnsupportedError",
    }),
    modelFallbackCandidate: true,
    reports: 1,
  },
])(
  "reports $reports lane errors for $reason",
  async ({ error, modelFallbackCandidate, reports }) => {
    await expect(
      enqueueCommandInLane(
        "nested",
        async () => {
          throw error;
        },
        { taskIdentity: { taskKind: "turn", modelFallbackCandidate } },
      ),
    ).rejects.toBe(error);
    expect(laneErrorLines()).toHaveLength(reports);
  },
);

it("does not report a session authority refusal as a model fallback candidate", async () => {
  const error = new Error("Session target preparation outlived its attempt", {
    cause: new Error("This agent run is no longer active. Start a new turn to retry.", {
      cause: new SessionWorkStartChangedError("Session event configuration changed"),
    }),
  });
  await expect(
    enqueueCommandInLane(
      "cron-nested",
      async () => {
        throw error;
      },
      {
        taskIdentity: {
          taskKind: "cron",
          runId: "synthetic-refused-run",
          modelFallbackCandidate: true,
        },
      },
    ),
  ).rejects.toBe(error);
  expect(diag.error).toHaveBeenCalledWith(
    expect.stringContaining("lane task error: lane=cron-nested"),
    expect.objectContaining({ runId: "synthetic-refused-run", modelFallbackCandidate: false }),
  );
});

it.each([
  ["Gateway shutdown", () => new GatewayDrainingError()],
  ["Stop", () => createAgentRunDirectAbortError("user-stop")],
  [
    "client Stop RPC",
    () => Object.assign(createAgentRunDirectAbortError("rpc"), { gatewayStopReason: "rpc" }),
  ],
  [
    "unavailable memory persistence tools",
    () =>
      Object.assign(new Error("memory flush skipped"), {
        name: "MemoryFlushToolsUnavailableError",
      }),
  ],
  [
    "transcript change",
    () => new SessionTranscriptReadFenceError("Session transcript changed during context read"),
  ],
  [
    "wrapped source authority revocation",
    () =>
      new Error("This agent run is no longer active. Start a new turn to retry.", {
        cause: new SessionTranscriptReadFenceError(
          "Session transcript changed during context read",
        ),
      }),
  ],
])("keeps %s cancellation quiet while rejecting the task", async (_reason, createError) => {
  const error = createError();
  await expect(
    enqueueCommandInLane("nested", async () => {
      throw error;
    }),
  ).rejects.toBe(error);

  expect(diag.error).not.toHaveBeenCalled();
  expect(diag.debug).toHaveBeenCalledWith(
    expect.stringContaining("lane task interrupted: lane=nested"),
  );
});

it("reports the owner's aborted operation as interrupted", async () => {
  const owner = new AbortController();
  const reason = new DOMException("review cancelled", "AbortError");
  const wrapper = Object.assign(new Error("Operation aborted", { cause: reason }), {
    name: "AbortError",
  });
  await expect(
    enqueueCommandInLane(
      "nested",
      async () => {
        owner.abort(reason);
        throw wrapper;
      },
      { abortSignal: owner.signal },
    ),
  ).rejects.toBe(wrapper);
  expect(diag.error).not.toHaveBeenCalled();
  expect(diag.debug).toHaveBeenCalledWith(expect.stringContaining("lane task interrupted:"));
});

it.each([
  createAgentRunDirectAbortError("rpc"),
  createAgentRunRestartAbortError(),
  new DOMException("deadline", "TimeoutError"),
  new DOMException("unrelated provider abort", "AbortError"),
  new AggregateError([new GatewayDrainingError(), new Error("database close failed")]),
  new FailoverError("No model response completed", { reason: "rate_limit" }),
])("reports terminal task failures: %s", async (error) => {
  const owner = new AbortController();
  await expect(
    enqueueCommandInLane(
      "nested",
      async () => {
        owner.abort(new DOMException("review cancelled", "AbortError"));
        throw error;
      },
      { abortSignal: owner.signal },
    ),
  ).rejects.toBe(error);

  expect(diag.error).toHaveBeenCalledWith(
    expect.stringContaining("lane task error: lane=nested"),
    expect.any(Object),
  );
});

function laneErrorLines() {
  return diag.error.mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.startsWith("lane task error:"));
}

it("reports a nested lane task failure once", async () => {
  const error = new Error("provider timeout");
  await expect(
    enqueueCommandInLane("outer", () =>
      enqueueCommandInLane("inner", async () => {
        throw error;
      }),
    ),
  ).rejects.toBe(error);

  expect(laneErrorLines()).toEqual([expect.stringContaining("lane task error: lane=inner ")]);
});

it("reports independent tasks that reject with one shared error", async () => {
  const error = new Error("shared provider outage");
  const fail = async () => {
    throw error;
  };
  await Promise.all([
    expect(enqueueCommandInLane("first", fail)).rejects.toBe(error),
    expect(enqueueCommandInLane("second", fail)).rejects.toBe(error),
  ]);

  expect(laneErrorLines()).toEqual([
    expect.stringContaining("lane task error: lane=first "),
    expect.stringContaining("lane task error: lane=second "),
  ]);
});
