import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../agents/run-termination.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-contract.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { OperatorRefusalError } from "../gateway/operator-refusal.js";
import {
  createDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import {
  createExecRequestOwner,
  withExecRequestOwners,
  type ExecRequestOwner,
} from "../infra/exec-request-context.js";
import {
  GatewayOperatorAccessUnavailableError,
  SessionAccessRefusedError,
  WorkTurnedOffError,
} from "../infra/operator-authority-error.js";
import { SystemEventQueueFullError } from "../infra/system-events.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import * as gatewayWork from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { readAgentDeletionJournalStatusInWorker } from "../state/agent-deletion-journal.read.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { chatRef } from "./chat-ref.js";
import * as owedStore from "./owed.js";

const mocks = vi.hoisted(() => ({ enqueue: vi.fn() }));
// mock-isolation: count started turns without running a model; the wake owner is real.
vi.mock("../auto-reply/reply/session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-handoff.js")>()),
  enqueueSessionEventForHost: mocks.enqueue,
}));

const { wakeForOwed } = await import("./wake.js");

const sessionKey = "agent:main:long-task";
const storePath = "long-task";
const target: SessionEventTarget = {
  agentId: "main",
  sessionKey,
  sessionId: "long-task",
  generation: "g",
  storePath,
};

/** The stored rows: text by id. A turn that reads a row removes it, as the transcript append does. */
const rows = new Map<string, string>();
const withheld: Array<[id: string, cause: string]> = [];
let state: OpenClawTestState;

beforeAll(async () => {
  // Combining targets checks the same owner status that the Gateway loads at capture.
  state = await createOpenClawTestState({ label: "sessions-wake" });
  openOpenClawStateDatabase();
  await readAgentDeletionJournalStatusInWorker("main");
});

afterAll(() => state?.cleanup());

beforeEach(() => {
  vi.useFakeTimers();
  setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
  rows.clear();
  withheld.length = 0;
  mocks.enqueue.mockReset().mockImplementation(readsRow);
  vi.spyOn(owedStore, "readPendingOwed").mockImplementation(async (item) => {
    const text = rows.get(item.id);
    return text === undefined ? undefined : { ...item, text };
  });
  vi.spyOn(owedStore, "fold").mockImplementation(async (first, others) => {
    rows.set(first.id, first.text);
    others.forEach((other) => rows.delete(other.id));
  });
  vi.spyOn(owedStore, "mayOweAgain").mockImplementation(
    async (item) => !withheld.some(([id]) => id === item.id),
  );
  vi.spyOn(owedStore, "withhold").mockImplementation(async (item, cause) => {
    if (rows.delete(item.id)) {
      withheld.push([item.id, cause]);
    }
  });
});

afterEach(async () => {
  // Leave no chat loop waiting for the next test.
  rows.clear();
  gatewayWork.resetGatewayWorkAdmission();
  await vi.advanceTimersByTimeAsync(0);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const turn = (outcome: Partial<SessionEventOutcome> & Pick<SessionEventOutcome, "status">) => ({
  id: "turn",
  cancel: () => false,
  accepted: Promise.resolve({ ok: true }),
  settled: Promise.resolve({ executionStarted: true, delivered: true, ...outcome }),
});

function readsRow(_text: string, options: SessionEventOptions) {
  rows.delete(options.sourceTurnId!);
  return turn({ status: "completed" });
}

const notStarted = () =>
  turn({ status: "failed", executionStarted: false, error: "provider unavailable" });
const queueFull = () => {
  throw new SystemEventQueueFullError();
};

function owed(
  id: string,
  options: {
    admit?: () => Promise<{ target: SessionEventTarget; release?: () => void }>;
    requester?: string;
    diagnosticTrace?: DiagnosticTraceContext;
    restartTraceparent?: string;
    request?: ExecRequestOwner;
    sessionKey?: string;
    sourceRunId?: string;
    model?: string;
    execDelivery?: SessionEventOptions["execDelivery"];
    mcpTask?: true;
    helper?: SessionEventOptions["replyExpectation"];
    onCompleted?: SessionEventOptions["onCompleted"];
    onUnread?: (stopped: boolean) => void;
  } = {},
) {
  rows.set(id, id);
  return wakeForOwed({
    owed: {
      id,
      to: chatRef({ agentId: "main", sessionKey: options.sessionKey ?? sessionKey, storePath }),
      kind: "exec",
      text: id,
      restartTraceparent: options.restartTraceparent,
      originFacts: {
        execDelivery: options.execDelivery,
        sourceRunId: options.sourceRunId,
        mcpTask: options.mcpTask,
      },
    },
    requester: options.requester ?? "owner",
    model: options.model ? { provider: "test", model: options.model } : undefined,
    diagnosticTrace: options.diagnosticTrace,
    options: options.helper
      ? {
          replyExpectation: options.helper,
          onCompleted: options.onCompleted,
          subagentCompletions: [{ runId: id, sessionKey: id, label: id }],
        }
      : options.request && withExecRequestOwners({}, [options.request]),
    admit: options.admit ?? (async () => ({ target })),
    onUnread: options.onUnread,
    sessionId: "long-task",
  });
}

const turns = () => mocks.enqueue.mock.calls.map(([text]) => text);

test("a shared turn keeps the first available launch link for delivery and replay", async () => {
  const restartTraceparent = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01";
  const results = [
    owed("a"),
    owed("b", { restartTraceparent }),
    owed("c", { restartTraceparent: "00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-2222222222222222-01" }),
  ];
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual(["a\nb\nc"]);
  expect(vi.mocked(owedStore.fold).mock.calls[0]?.[0].restartTraceparent).toBe(restartTraceparent);
  expect(mocks.enqueue.mock.calls[0]?.[1].restartTraceparent).toBe(restartTraceparent);
  await expect(Promise.all(results.map((result) => result.settled))).resolves.toEqual([
    true,
    true,
    true,
  ]);

  owed("d");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual(["a\nb\nc", "d"]);
  expect(mocks.enqueue.mock.calls[1]?.[1].restartTraceparent).toBeUndefined();
});

test("each wake retries under its launch trace without passing it to the next run", async () => {
  const launch = createDiagnosticTraceContext();
  const parents: (DiagnosticTraceContext | undefined)[] = [];
  mocks.enqueue.mockImplementation((text: string, options: SessionEventOptions) => {
    parents.push(getActiveDiagnosticTraceContext());
    return parents.length === 1 ? notStarted() : readsRow(text, options);
  });
  const first = owed("a", { sourceRunId: "one", diagnosticTrace: launch });
  const next = owed("b", { sourceRunId: "two" });
  await vi.advanceTimersByTimeAsync(4_000);
  const attempt = expect.objectContaining({
    traceId: launch.traceId,
    parentSpanId: launch.spanId,
    spanId: expect.any(String),
  });
  expect(parents).toEqual([attempt, attempt, undefined]);
  expect(new Set([launch.spanId, parents[0]?.spanId, parents[1]?.spanId]).size).toBe(3);
  await expect(Promise.all([first.settled, next.settled])).resolves.toEqual([true, true]);
});

test("helpers' results share a turn, but not with a command's result", async () => {
  const request = createExecRequestOwner({ runId: "first", agentId: "main", sessionKey });
  owed("command 1", { request });
  owed("command 2", { request });
  const told: string[] = [];
  mocks.enqueue.mockImplementation((text: string, options: SessionEventOptions) => {
    options.onCompleted?.({});
    return readsRow(text, options);
  });
  for (const id of ["helper 1", "helper 2"]) {
    owed(id, { helper: "optional", onCompleted: () => told.push(id) });
  }
  await vi.advanceTimersByTimeAsync(2_000);

  expect(told).toEqual(["helper 1", "helper 2"]);
  expect(
    mocks.enqueue.mock.calls.map(([text, options]) => [
      text,
      options.subagentCompletions?.map(({ runId }: { runId: string }) => runId),
    ]),
  ).toEqual([
    ["command 1\ncommand 2", undefined],
    ["helper 1\nhelper 2", ["helper 1", "helper 2"]],
  ]);
});

test("a result stays owed through any number of failed wakes", async () => {
  const failures = [
    () => turn({ status: "failed", executionStarted: false, error: "provider unavailable" }),
    () => {
      throw new SystemEventQueueFullError();
    },
    () => turn({ status: "failed", executionStarted: false, error: "provider unavailable" }),
    () => turn({ status: "cancelled", executionStarted: false, admissionDeferred: true }),
  ];
  failures.forEach((failure) => mocks.enqueue.mockImplementationOnce(failure));
  const result = owed("a");
  // 1 s, then 2, 4, 8 and 16 s.
  await vi.advanceTimersByTimeAsync(31_000);
  expect(turns()).toEqual(["a", "a", "a", "a", "a"]);
  expect(withheld).toEqual([]);
  await expect(result.settled).resolves.toBe(true);
});

test("a result keeps the Gateway busy until its turn takes over, but not between retries", async () => {
  const busyWith = gatewayWork.getActiveGatewayRootWorkHolders;
  const running = createDeferredCore<SessionEventOutcome>();
  let busyAtHandover: string[] = [];
  mocks.enqueue
    .mockImplementationOnce((text: string, options: SessionEventOptions) => {
      busyAtHandover = busyWith();
      return { ...readsRow(text, options), settled: running.promise };
    })
    .mockImplementationOnce(notStarted);
  const first = owed("a");
  expect(busyWith()).toEqual(["session:wake"]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual(["a"]);
  expect(busyAtHandover).toEqual(["session:wake"]);
  expect(busyWith()).toEqual([]);

  running.resolve({ status: "completed", executionStarted: true, delivered: true });
  await expect(first.settled).resolves.toBe(true);
  owed("b");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual(["a", "b"]);
  expect(busyWith()).toEqual([]);
});

test("a saved result that cannot be read right now is tried again", async () => {
  vi.mocked(owedStore.readPendingOwed).mockRejectedValueOnce(new Error("read interrupted"));
  const result = owed("a");
  await vi.advanceTimersByTimeAsync(3_000);
  expect(turns()).toEqual(["a"]);
  await expect(result.settled).resolves.toBe(true);
});

function readsRowThenFails(outcome: Partial<SessionEventOutcome> = {}) {
  vi.spyOn(owedStore, "owe").mockImplementation(async (item) => {
    rows.set(item.id, item.text);
    return true;
  });
  mocks.enqueue.mockImplementation((_text: string, options: SessionEventOptions) => {
    rows.delete(options.sourceTurnId!);
    return turn({ status: "failed", delivered: false, error: "model unavailable", ...outcome });
  });
}

test("a turn that keeps failing is tried five more times and then ends", async () => {
  readsRowThenFails();
  const result = owed("a");
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(mocks.enqueue.mock.calls.map(([, options]) => options.sourceTurnId)).toEqual([
    "a",
    "a:retry-1",
    "a:retry-2",
    "a:retry-3",
    "a:retry-4",
    "a:retry-5",
  ]);
  await expect(result.settled).resolves.toBe(false);
  expect(rows.size).toBe(0);
});

test("a result refused before the turn read it is not tried again", async () => {
  readsRowThenFails();
  const fails = mocks.enqueue.getMockImplementation()!;
  mocks.enqueue.mockImplementation((text: string, options: SessionEventOptions) => {
    withheld.push([options.sourceTurnId!, "policy-refused"]);
    return fails(text, options);
  });
  const result = owed("a");
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(mocks.enqueue).toHaveBeenCalledOnce();
  expect(rows.size).toBe(0);
  await expect(result.settled).resolves.toBe(false);
});

test("a new result keeps its own tries beside one on its last try", async () => {
  readsRowThenFails();
  owed("a");
  await vi.advanceTimersByTimeAsync(40_000);
  owed("b");
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  const ids = mocks.enqueue.mock.calls.map(([, options]) => options.sourceTurnId);
  expect(ids.filter((id) => id?.startsWith("b"))).toEqual([
    "b",
    "b:retry-1",
    "b:retry-2",
    "b:retry-3",
    "b:retry-4",
    "b:retry-5",
  ]);
});

test.each<Partial<SessionEventOutcome>>([
  { errorReason: "billing" },
  { errorReason: "auth_permanent" },
  { retryable: false },
  { answered: true },
  { error: "the model failed", deliveryError: "Forbidden: bot was blocked by the user" },
])("a failed turn is not repeated with %o", async (outcome) => {
  readsRowThenFails(outcome);
  const result = owed("a");
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(mocks.enqueue).toHaveBeenCalledOnce();
  await expect(result.settled).resolves.toBe(outcome.answered === true);
});

test("Stop while the next try is being saved ends the result", async () => {
  readsRowThenFails();
  const saved = createDeferredCore();
  vi.mocked(owedStore.owe).mockImplementationOnce(async (item) => {
    await saved.promise;
    rows.set(item.id, item.text);
    return true;
  });
  const request = createExecRequestOwner({ runId: "first", agentId: "main", sessionKey });
  const result = owed("a", { request });
  await vi.advanceTimersByTimeAsync(1_000);
  const stop = captureExecRequestCancellation({ agentId: "main", sessionKey });
  stop.cancel();
  const settled = stop.settle();
  await vi.advanceTimersByTimeAsync(0);
  saved.resolve();
  await settled;
  await vi.advanceTimersByTimeAsync(0);
  expect([...rows.keys()]).toEqual([]);
  expect(withheld).toEqual([["a:retry-1", "user-stop"]]);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(mocks.enqueue).toHaveBeenCalledOnce();
  await expect(result.settled).resolves.toBe(false);
});

test("a next try that could not be saved is saved again", async () => {
  readsRowThenFails();
  vi.mocked(owedStore.owe).mockRejectedValueOnce(new Error("storage unavailable"));
  owed("a");
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...rows.keys()]).toEqual([]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(mocks.enqueue.mock.calls.map(([, options]) => options.sourceTurnId)).toEqual([
    "a",
    "a:retry-1",
  ]);
});

test.each<Partial<SessionEventOutcome>>([{ status: "completed" }, { answered: true }])(
  "a read error right after an answer keeps it answered with %o",
  async (outcome) => {
    readsRowThenFails(outcome);
    vi.mocked(owedStore.readPendingOwed)
      .mockImplementationOnce(async (item) => ({ ...item, text: "a" }))
      .mockRejectedValueOnce(new Error("read interrupted"));
    const result = owed("a");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mocks.enqueue).toHaveBeenCalledOnce();
    await expect(result.settled).resolves.toBe(true);
  },
);

test("a read error right after a failed turn does not lose the next try", async () => {
  readsRowThenFails();
  vi.mocked(owedStore.readPendingOwed)
    .mockImplementationOnce(async (item) => ({ ...item, text: "a" }))
    .mockRejectedValueOnce(new Error("read interrupted"));
  owed("a");
  await vi.advanceTimersByTimeAsync(3_000);
  expect(mocks.enqueue.mock.calls.map(([, options]) => options.sourceTurnId)).toEqual([
    "a",
    "a:retry-1",
  ]);
});

test("a turn that fails as a restart begins leaves its next try for the new Gateway", async () => {
  readsRowThenFails();
  const fails = mocks.enqueue.getMockImplementation()!;
  mocks.enqueue.mockImplementation((...args) => {
    gatewayWork.markGatewayRestartDraining();
    return fails(...args);
  });
  const result = owed("a");
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(result.settled).resolves.toBe(false);
  expect(mocks.enqueue).toHaveBeenCalledOnce();
  expect([...rows.keys()]).toEqual(["a:retry-1"]);
});

test("Stop between two tries ends the result", async () => {
  readsRowThenFails();
  const request = createExecRequestOwner({ runId: "first", agentId: "main", sessionKey });
  const result = owed("a", { request });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(mocks.enqueue).toHaveBeenCalledOnce();
  expect([...rows.keys()]).toEqual(["a:retry-1"]);
  const stop = captureExecRequestCancellation({ agentId: "main", sessionKey });
  stop.cancel();
  await stop.settle();
  expect(withheld).toEqual([["a:retry-1", "user-stop"]]);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(mocks.enqueue).toHaveBeenCalledOnce();
  await expect(result.settled).resolves.toBe(false);
  expect(rows.size).toBe(0);
});

test("a finished turn that did not read the result is not repeated", async () => {
  mocks.enqueue.mockImplementation(() => turn({ status: "completed" }));
  const result = owed("a");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(turns()).toEqual(["a"]);
  expect(withheld).toEqual([["a", "failed"]]);
  await expect(result.settled).resolves.toBe(false);
});

test("a stopped turn withholds its result", async () => {
  mocks.enqueue.mockImplementation(() => turn({ status: "cancelled" }));
  const result = owed("a");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(turns()).toEqual(["a"]);
  expect(withheld).toEqual([["a", "user-stop"]]);
  await expect(result.settled).resolves.toBe(false);
});

test("Stop finds a waiting result whose process record is gone", async () => {
  const request = (runId: string) => createExecRequestOwner({ runId, agentId: "main", sessionKey });
  const running = createDeferredCore<SessionEventOutcome>();
  mocks.enqueue.mockImplementationOnce(() => ({
    ...turn({ status: "cancelled" }),
    settled: running.promise,
  }));
  owed("a", { request: request("first") });
  await vi.advanceTimersByTimeAsync(1_000);
  const second = owed("b", { request: request("second") });

  expect(captureExecRequestCancellation({ agentId: "main", sessionKey }).cancel()).toBe(true);
  running.resolve({ status: "cancelled", executionStarted: true, delivered: false });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(turns()).toEqual(["a"]);
  expect(withheld).toEqual([
    ["a", "user-stop"],
    ["b", "user-stop"],
  ]);
  await expect(second.settled).resolves.toBe(false);
  expect(captureExecRequestCancellation({ agentId: "main", sessionKey }).owners).toEqual([]);
});

test.each([
  { first: "a Stop", reasons: [undefined, "authority-revoked"], cause: "user-stop" },
  { first: "lost access", reasons: ["authority-revoked", undefined], cause: "revoked" },
  {
    first: "lost access, with its notice taken back,",
    reasons: ["authority-revoked", undefined],
    cause: "revoked",
    takenBack: true,
  },
])("$first decides why a result ends when both come together", async (stop) => {
  const request = createExecRequestOwner({ runId: "first", agentId: "main", sessionKey });
  const result = owed("a", { request });
  const stops = stop.reasons.map((reason) => ({
    reason: reason ? createAgentRunDirectAbortError("authority-revoked") : undefined,
    commands: captureExecRequestCancellation({ agentId: "main", sessionKey }),
  }));
  for (const { reason, commands } of stops) {
    commands.cancel(undefined, reason);
  }
  if (stop.takenBack) {
    expect(result.withdraw()).toBe(true);
  }
  await Promise.all(stops.map(({ commands }) => commands.settle()));
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(result.settled).resolves.toBe(false);
  expect(turns()).toEqual([]);
  expect(new Set(withheld.map(([, cause]) => cause))).toEqual(new Set([stop.cause]));
});

test("a result tells its producer when its turn could not start, but not when it only waits", async () => {
  const onUnread = vi.fn();
  mocks.enqueue.mockImplementationOnce(() =>
    turn({ status: "cancelled", executionStarted: false, admissionDeferred: true }),
  );
  const result = owed("a", { onUnread });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual(["a"]);
  expect(onUnread).not.toHaveBeenCalled();
  mocks.enqueue.mockImplementationOnce(notStarted);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(onUnread.mock.calls).toEqual([[false]]);
  await vi.advanceTimersByTimeAsync(4_000);
  await expect(result.settled).resolves.toBe(true);
  expect(turns()).toEqual(["a", "a", "a"]);
});

test("a result whose queued turn was cleared without a Stop stays owed", async () => {
  mocks.enqueue.mockImplementationOnce(() =>
    turn({ status: "cancelled", executionStarted: false, admissionDeferred: true }),
  );
  const result = owed("a");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(withheld).toEqual([]);
  mocks.enqueue.mockImplementationOnce(readsRow);
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(result.settled).resolves.toBe(true);
  expect(turns()).toEqual(["a", "a"]);
});

test("Stop reaches a turn that already read a recovered result", async () => {
  const running = createDeferredCore<SessionEventOutcome>();
  mocks.enqueue.mockImplementation((_text: string, options: SessionEventOptions) => {
    rows.delete(options.sourceTurnId!);
    options.abortSignal?.addEventListener("abort", () =>
      running.resolve({ status: "cancelled", executionStarted: true, delivered: false }),
    );
    return { ...turn({ status: "completed" }), settled: running.promise };
  });
  const result = owed("a", { sourceRunId: "before-restart" });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual(["a"]);

  const stop = captureExecRequestCancellation({
    runId: "before-restart",
    agentId: "main",
    sessionKey,
    sessionId: "long-task",
  });
  expect(stop.cancel()).toBe(true);
  await stop.settle();
  await expect(result.settled).resolves.toBe(false);
});

test("a restart right after Stop does not bring the result back", async () => {
  const request = createExecRequestOwner({ runId: "first", agentId: "main", sessionKey });
  const admit = async () => {
    throw new Error("not ready");
  };
  const result = owed("a", { admit, request });
  await vi.advanceTimersByTimeAsync(1_000);

  const stop = captureExecRequestCancellation({ agentId: "main", sessionKey });
  stop.cancel();
  await stop.settle();
  gatewayWork.markGatewayRestartDraining();
  await vi.advanceTimersByTimeAsync(0);
  await expect(result.settled).resolves.toBe(false);
  expect(withheld).toEqual([["a", "user-stop"]]);
  expect([...rows.keys()]).toEqual([]);
});

test("Stop also ends the result of a command that is still finishing", async () => {
  const request = createExecRequestOwner({ runId: "first", agentId: "main", sessionKey });
  const finishing = createDeferredCore();
  request.pendingProcesses.set(finishing.promise, finishing.promise);
  owed("a", { request });

  const stop = captureExecRequestCancellation({ agentId: "main", sessionKey });
  stop.cancel();
  const settled = stop.settle();
  await vi.advanceTimersByTimeAsync(0);
  owed("b", { request });
  finishing.resolve();
  await settled;
  expect([...rows.keys()]).toEqual([]);
});

test("a result the agent already read starts no turn", async () => {
  const first = owed("a");
  owed("b");
  expect(first.withdraw()).toBe(true);
  expect(first.withdraw()).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual(["b"]);
  expect(withheld).toEqual([["a", "user-stop"]]);
  await expect(first.settled).resolves.toBe(false);
});

test.each([false, true])(
  "reading one result while the results are combined keeps the other, readBoth=%s",
  async (readBoth) => {
    const saved = createDeferredCore();
    vi.mocked(owedStore.fold).mockImplementationOnce(async (first, others) => {
      rows.set(first.id, first.text);
      others.forEach((other) => rows.delete(other.id));
      await saved.promise;
    });
    const first = owed("a");
    const second = owed("b");
    await vi.advanceTimersByTimeAsync(1_000);
    // The saved row for "a" already holds "b", so it must not be withheld here.
    first.withdraw();
    expect(rows.get("a")).toBe("a\nb");
    if (readBoth) {
      second.withdraw();
    }
    saved.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(turns()).toEqual(readBoth ? [] : ["a\nb"]);
    expect(withheld).toEqual(readBoth ? [["a", "user-stop"]] : []);
    await expect(second.settled).resolves.toBe(!readBoth);
  },
);

test("results stay separate and owed when combining them fails", async () => {
  vi.mocked(owedStore.fold).mockRejectedValueOnce(new Error("storage refused"));
  owed("a");
  owed("b");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual([]);
  expect([...rows.keys()]).toEqual(["a", "b"]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(rows.size).toBe(0);
  expect(withheld).toEqual([]);
});

test("a chat that refuses the turn for good ends the result", async () => {
  mocks.enqueue.mockImplementationOnce(() =>
    turn({ status: "failed", executionStarted: false, error: "archived", retryable: false }),
  );
  const refused = owed("a");
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(refused.settled).resolves.toBe(false);
  expect(withheld).toEqual([["a", "failed"]]);
});

test("results of different models keep their own turns and their order when a wake fails", async () => {
  mocks.enqueue.mockImplementationOnce(notStarted);
  const request = createExecRequestOwner({ runId: "asked" });
  owed("a", { request, model: "primary" });
  owed("b", { request, model: "fallback" });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(turns()).toEqual(["a", "a", "b"]);
});

test("one requester's results keep their order when a wake fails", async () => {
  mocks.enqueue.mockImplementationOnce(() =>
    turn({ status: "failed", executionStarted: false, error: "provider unavailable" }),
  );
  owed("a", { sourceRunId: "first" });
  owed("b", { sourceRunId: "second" });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(turns()).toEqual(["a", "a", "b"]);
});

test("one requester who cannot start does not hold up another", async () => {
  const blocked = owed("blocked", {
    requester: "guest",
    admit: async () => {
      throw new Error("access is temporarily unavailable");
    },
  });
  // By now the guest's result is only tried once a minute.
  await vi.advanceTimersByTimeAsync(200_000);
  owed("ready");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual(["ready"]);
  expect(rows.has("blocked")).toBe(true);
  blocked.withdraw();
  await expect(blocked.settled).resolves.toBe(false);
});

test.each([
  { refusal: new OperatorRefusalError("access-ended"), cause: "revoked" },
  { refusal: new SessionAccessRefusedError("The session needs a sandbox."), cause: "revoked" },
  { refusal: new WorkTurnedOffError("Notifications are disabled"), cause: "policy-refused" },
])("a result that can never start is withheld: $refusal.message", async ({ refusal, cause }) => {
  const result = owed("a", {
    admit: async () => {
      throw refusal;
    },
  });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual([]);
  expect(withheld).toEqual([["a", cause]]);
  await expect(result.settled).resolves.toBe(false);
});

test("waiting results from different runs of one request share a turn", async () => {
  const request = createExecRequestOwner({ runId: "asked" });
  const other = createExecRequestOwner({ runId: "asked-later" });
  owed("a", { request, sourceRunId: "first" });
  owed("x", { request: other, sourceRunId: "elsewhere" });
  owed("b", { request, sourceRunId: "second" });
  owed("c", { request, sourceRunId: "third" });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(turns()).toEqual(["a\nb\nc", "x"]);
});

test("Stop withholds the results of its own request and leaves the others", async () => {
  const request = createExecRequestOwner({ runId: "asked" });
  const other = createExecRequestOwner({ runId: "asked-later" });
  mocks.enqueue.mockImplementationOnce(notStarted);
  owed("a", { request, sourceRunId: "first" });
  owed("x", { request: other, sourceRunId: "elsewhere" });
  owed("b", { request, sourceRunId: "second" });
  await vi.advanceTimersByTimeAsync(1_000);
  request.controller.abort();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(turns()).toEqual(["a\nb", "x"]);
  expect([...rows.keys()]).toEqual([]);
});

test.each([
  { name: "after a restart", request: undefined, sessionKey: undefined },
  {
    name: "in a subagent",
    request: createExecRequestOwner({ runId: "asked" }),
    sessionKey: "agent:main:subagent:helper",
  },
])("results of different runs keep their own turns $name", async ({ request, sessionKey: to }) => {
  owed("a", { request, sessionKey: to, sourceRunId: "first" });
  owed("b", { request, sessionKey: to, sourceRunId: "second" });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(turns()).toEqual(["a", "b"]);
});

test.each(["refused", "stopped"])(
  "a failed turn that was %s brings none of its results back and does not hold up others",
  async (ending) => {
    const request = createExecRequestOwner({ runId: "asked" });
    mocks.enqueue.mockImplementation((text: string, options: SessionEventOptions) => {
      const read = readsRow(text, options);
      if (text === "c") {
        return read;
      }
      if (ending === "refused") {
        withheld.push([options.sourceTurnId!, "revoked"]);
      } else {
        request.controller.abort();
      }
      return turn({ status: "failed", delivered: false, error: "model unavailable" });
    });
    const shared = ["a", "b"].map((id) => owed(id, { request, sourceRunId: id }));
    const other = owed("c", { request: createExecRequestOwner({ runId: "asked again" }) });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(turns()).toEqual(["a\nb", "c"]);
    expect([...rows.keys()]).toEqual([]);
    await expect(Promise.all([...shared, other].map(({ settled }) => settled))).resolves.toEqual([
      false,
      false,
      true,
    ]);
  },
);

test.each([
  { runs: ["first", "first"], shared: undefined },
  { runs: ["first", "second"], shared: true },
])("a turn with results of several runs is marked: $runs", async (testCase) => {
  const request = createExecRequestOwner({ runId: "asked" });
  testCase.runs.forEach((sourceRunId, index) => owed(`${index}`, { request, sourceRunId }));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual(["0\n1"]);
  const options = mocks.enqueue.mock.calls[0]?.[1] as SessionEventOptions;
  expect([options.sourceRunId, options.sharedRuns]).toEqual(["first", testCase.shared]);
});

test("a result handed over twice is read once", async () => {
  const [first, again] = [owed("a"), owed("a")];
  await vi.advanceTimersByTimeAsync(2_000);
  expect(turns()).toEqual(["a"]);
  await expect(Promise.all([first.settled, again.settled])).resolves.toEqual([true, true]);
});

test("results with the same permission share one check", async () => {
  const admit = vi.fn(async () => ({ target }));
  ["a", "b", "c"].forEach((id) => owed(id, { admit }));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(turns()).toEqual(["a\nb\nc"]);
  expect(admit).toHaveBeenCalledTimes(1);
});

test.each([{ sessionId: "replacement" }, { lifecycleRevision: "second" }])(
  "results for different session windows get their own turns: %o",
  async (other) => {
    owed("a");
    owed("b", { admit: async () => ({ target: { ...target, ...other } }) });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(turns()).toEqual(["a", "b"]);
  },
);

test("keeps a marked command separate from private results by the same requester", async () => {
  const execDelivery = { visibility: "parent", reportRoute: "topic" } as const;
  owed("requested", { execDelivery });
  owed("internal", { execDelivery: { visibility: "parent" } });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(turns()).toEqual(["requested", "internal"]);
  expect(mocks.enqueue.mock.calls[0]?.[1].execDelivery).toEqual(execDelivery);
});

test("a finished MCP job gets its own turn beside finished commands", async () => {
  owed("command");
  owed("job", { mcpTask: true });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(mocks.enqueue.mock.calls.map(([text, options]) => [text, options.mcpTask])).toEqual([
    ["command", undefined],
    ["job", true],
  ]);
});

test("a late result joins the one that is still waiting", async () => {
  mocks.enqueue.mockImplementationOnce(notStarted);
  owed("a");
  await vi.advanceTimersByTimeAsync(1_500);
  owed("b");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(turns()).toEqual(["a", "a\nb"]);
});

test("a result whose row is gone does not hold up the others", async () => {
  const [gone] = [owed("a"), owed("b"), owed("c")];
  rows.delete("a");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(turns()).toEqual(["b\nc"]);
  await expect(gone.settled).resolves.toBe(false);
});

const allows = (...toolsAllow: string[]) => ({ target: { ...target, toolsAllow } });
const toolsPerTurn = () =>
  mocks.enqueue.mock.calls.map(([, options]) => options.expectedTarget.toolsAllow);

test.each([
  ["refused", notStarted],
  ["queue full", queueFull],
])("a shared result keeps the narrowest rights when it is tried again: %s", async (_, failure) => {
  mocks.enqueue.mockImplementationOnce(failure);
  const gateway = {} as never;
  const [first, second] = [allows("read", "write"), allows("read")];
  const resolveSecond = vi.fn(() => gateway);
  bindGatewayContextResolver(first.target, () => gateway);
  bindGatewayContextResolver(second.target, resolveSecond);
  owed("a", { admit: async () => first });
  owed("b", { admit: async () => second });
  await vi.advanceTimersByTimeAsync(1_000);
  resolveSecond.mockClear();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(turns()).toEqual(["a\nb", "a\nb"]);
  expect(toolsPerTurn()).toEqual([["read"], ["read"]]);
  getGatewayContextResolver(mocks.enqueue.mock.calls[1]![1].expectedTarget)?.();
  expect(resolveSecond).toHaveBeenCalled();
});

test("every part of a shared result is checked again, once, on every attempt", async () => {
  mocks.enqueue.mockImplementationOnce(notStarted).mockImplementationOnce(queueFull);
  const first = vi.fn(async () => allows("read", "write", "exec"));
  const second = vi
    .fn(async () => allows("read"))
    .mockResolvedValueOnce(allows("read", "write", "exec"))
    .mockResolvedValueOnce(allows("read", "write"));
  owed("a", { admit: first });
  owed("b", { admit: second });
  owed("c", { admit: second });
  owed("d", { admit: async () => allows("read", "exec", "write") });
  await vi.advanceTimersByTimeAsync(7_000);
  expect(turns()).toEqual(["a\nb\nc\nd", "a\nb\nc\nd", "a\nb\nc\nd"]);
  expect(toolsPerTurn()).toEqual([["read", "write", "exec"], ["read", "write"], ["read"]]);
  expect(first).toHaveBeenCalledTimes(3);
  expect(second).toHaveBeenCalledTimes(3);
});

test.each([
  {
    name: "access ended",
    again: async () => {
      throw new OperatorRefusalError("access-ended");
    },
    cause: "revoked",
  },
  {
    name: "its destination changed",
    again: async () => ({ target: { ...target, sessionId: "replacement" } }),
    cause: "failed",
  },
])("a shared result ends when one part can never start again: $name", async ({ again, cause }) => {
  mocks.enqueue.mockImplementationOnce(notStarted);
  const release = vi.fn();
  const results = [
    owed("a", { admit: async () => ({ target, release }) }),
    owed("b", { admit: vi.fn(again).mockResolvedValueOnce({ target }) }),
  ];
  await vi.advanceTimersByTimeAsync(120_000);
  expect(turns()).toEqual(["a\nb"]);
  expect(withheld).toEqual([["a", cause]]);
  // The first part's permission is given back even though the second part's check failed.
  expect(release).toHaveBeenCalledTimes(2);
  await expect(Promise.all(results.map((result) => result.settled))).resolves.toEqual([
    false,
    false,
  ]);
});

test("a result that is already refused does not take the others down", async () => {
  const refuse = async () => {
    throw new OperatorRefusalError("access-ended");
  };
  const [first, refused, last] = [owed("a"), owed("b", { admit: refuse }), owed("c")];
  await vi.advanceTimersByTimeAsync(3_000);
  expect(turns()).toEqual(["a", "c"]);
  expect(withheld).toEqual([["b", "revoked"]]);
  await expect(Promise.all([first.settled, refused.settled, last.settled])).resolves.toEqual([
    true,
    false,
    true,
  ]);
});

test("a shared result waits while one part cannot be checked for now", async () => {
  mocks.enqueue.mockImplementationOnce(notStarted);
  owed("a");
  const unavailable = new GatewayOperatorAccessUnavailableError();
  const admit = vi
    .fn(async () => allows("read"))
    .mockResolvedValueOnce(allows("read"))
    .mockRejectedValueOnce(unavailable);
  owed("b", { admit });
  await vi.advanceTimersByTimeAsync(7_000);
  expect(turns()).toEqual(["a\nb", "a\nb"]);
  expect(toolsPerTurn()).toEqual([["read"], ["read"]]);
  expect(withheld).toEqual([]);
});

test.each([false, true])(
  "reading one part of a shared result that is tried again keeps the other, readBoth=%s",
  async (readBoth) => {
    mocks.enqueue.mockImplementationOnce(notStarted);
    const [first, second] = [owed("a"), owed("b")];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.withdraw()).toBe(false);
    if (readBoth) {
      expect(second.withdraw()).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(turns()).toEqual(readBoth ? ["a\nb"] : ["a\nb", "a\nb"]);
    expect(withheld).toEqual(readBoth ? [["a", "user-stop"]] : []);
    await expect(second.settled).resolves.toBe(!readBoth);
  },
);

test("reading one part while the shared turn runs does not stop that turn", async () => {
  const running = createDeferredCore<SessionEventOutcome>();
  const cancel = vi.fn(() => true);
  mocks.enqueue.mockImplementationOnce((text: string, options: SessionEventOptions) => ({
    ...readsRow(text, options),
    cancel,
    settled: running.promise,
  }));
  const [first, second] = [owed("a"), owed("b")];
  await vi.advanceTimersByTimeAsync(1_000);
  expect(first.withdraw()).toBe(false);
  expect(cancel).not.toHaveBeenCalled();
  running.resolve({ status: "completed", executionStarted: true, delivered: true });
  await expect(second.settled).resolves.toBe(true);
});

test("a result read while combining fails is withheld and the other still arrives", async () => {
  const saved = createDeferredCore();
  vi.mocked(owedStore.fold).mockReturnValueOnce(saved.promise);
  owed("a");
  const second = owed("b");
  await vi.advanceTimersByTimeAsync(1_000);
  second.withdraw();
  saved.reject(new Error("storage refused"));
  await vi.advanceTimersByTimeAsync(3_000);
  expect(turns()).toEqual(["a"]);
  expect(withheld).toEqual([["b", "user-stop"]]);
  await expect(second.settled).resolves.toBe(false);
});

test("a restart during backoff keeps only the unread result after a failed withdrawal", async () => {
  const admitted = createDeferredCore<{ target: SessionEventTarget }>();
  const read = owed("read", { admit: () => admitted.promise });
  const unread = owed("unread", { sourceRunId: "another" });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(read.withdraw()).toBe(true);
  vi.mocked(owedStore.withhold).mockRejectedValueOnce(new Error("storage unavailable"));
  admitted.resolve({ target });
  await vi.advanceTimersByTimeAsync(0);
  gatewayWork.markGatewayRestartDraining();
  await vi.advanceTimersByTimeAsync(0);
  await expect(Promise.all([read.settled, unread.settled])).resolves.toEqual([false, false]);
  expect(turns()).toEqual([]);
  expect([...rows.keys()]).toEqual(["unread"]);
});

test("a restart leaves every result for the next start", async () => {
  const results = ["a", "b", "c"].map((id) => owed(id));
  gatewayWork.markGatewayRestartDraining();
  await vi.advanceTimersByTimeAsync(0);
  await expect(Promise.all(results.map((result) => result.settled))).resolves.toEqual([
    false,
    false,
    false,
  ]);
  expect(turns()).toEqual([]);
  expect([...rows.keys()]).toEqual(["a", "b", "c"]);
  expect(withheld).toEqual([]);
});

test.each([
  { ending: "a restart", kept: ["a", "b"], ended: [] },
  { ending: "a Stop", kept: [], ended: ["a", "b"] },
  { ending: "an admitted Stop after restart", kept: ["other"], ended: ["a", "later"] },
  { ending: "a refused Stop after restart", kept: ["a", "b", "other", "later"], ended: [] },
])("$ending while permission is checked keeps $kept", async ({ ending, kept, ended }) => {
  const request = createExecRequestOwner({ runId: "first", agentId: "main", sessionKey });
  const admit = async () => {
    if (ending !== "a Stop") {
      gatewayWork.markGatewayRestartDraining();
      request.controller.abort(createAgentRunRestartAbortError());
    } else {
      request.controller.abort(createAgentRunDirectAbortError("user-stop"));
    }
    return { target };
  };
  owed("a", { request, admit });
  owed("b", { request, admit });
  const stop = captureExecRequestCancellation({ runId: "first", agentId: "main", sessionKey });
  const delayed =
    ending === "an admitted Stop after restart" || ending === "a refused Stop after restart";
  if (delayed) {
    owed("other");
    owed("later", { request, admit, mcpTask: true });
  }
  await vi.advanceTimersByTimeAsync(10_000);
  if (delayed) {
    expect(rows.get("a")).toBe("a\nb");
    expect(rows.has("b")).toBe(false);
    if (ending === "an admitted Stop after restart") {
      stop.cancel();
    }
    await stop.settle();
  }
  expect(Object.fromEntries(withheld)).toEqual(
    Object.fromEntries(ended.map((id) => [id, "user-stop"])),
  );
  expect([...rows.values()].flatMap((text) => text.split("\n"))).toEqual(kept);
});

test("a new Gateway in the same process does not reuse the old one's retry", async () => {
  const oldAdmit = vi.fn(async () => {
    throw new Error("the old Gateway is gone");
  });
  owed("a", { admit: oldAdmit });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(oldAdmit).toHaveBeenCalledTimes(1);

  gatewayWork.markGatewayRestartDraining();
  gatewayWork.resetGatewayWorkAdmission();
  mocks.enqueue.mockImplementationOnce((text: string, options: SessionEventOptions) => {
    expect(getActiveDiagnosticTraceContext()).toBeUndefined();
    return readsRow(text, options);
  });
  const recovered = runWithDiagnosticTraceContext(createDiagnosticTraceContext(), () => owed("a"));
  await vi.advanceTimersByTimeAsync(60_000);
  await expect(recovered.settled).resolves.toBe(true);
  expect(turns()).toEqual(["a"]);
  expect(oldAdmit).toHaveBeenCalledTimes(1);
});

test("a restart that is turned down only delays the wake", async () => {
  const restart = gatewayWork.beginGatewayRestartSignalAdmission();
  const result = owed("a");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(turns()).toEqual([]);
  restart?.rollback();
  await vi.advanceTimersByTimeAsync(0);
  expect(turns()).toEqual(["a"]);
  await expect(result.settled).resolves.toBe(true);
});
