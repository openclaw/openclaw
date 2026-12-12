import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { expectDefined, isRecord } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  areDiagnosticsEnabledForProcess as diagnosticsEnabled,
  setDiagnosticsEnabledForProcess as setDiagnostics,
} from "../infra/diagnostic-events.js";
import {
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext as withTrace,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { controllerGate as gate } from "./controller-core.test-support.js";
import { logSessionControllerPhase as logPhase } from "./session-controller.diagnostics.js";
import { createLifecycleDiagnosticWaitRecorder } from "./session-controller.lifecycle-diagnostics.js";
import {
  beginSessionEffect as beginEffect,
  runSessionMutation as runMutation,
} from "./session-controller.lifecycle.js";
import {
  claimSessionControllerTask,
  holdSessionControllerSourceWithdrawal,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
} from "./session-controller.mailbox.js";

const traces = {
  first: { traceId: "1".repeat(32), spanId: "1".repeat(16) },
  second: { traceId: "2".repeat(32), spanId: "2".repeat(16) },
  waiter: {
    traceId: "3".repeat(32),
    spanId: "3".repeat(16),
    parentSpanId: "4".repeat(16),
    traceFlags: "01",
  },
} satisfies Record<string, DiagnosticTraceContext>;
let clock = 120_000;
let directory: string;
let logFile: string;
let diagnosticsWereEnabled: boolean;
const messages = {
  waiting: "session lifecycle queue waiting",
  slow: "slow session lifecycle operation",
  phase: "session controller phase",
};
type RecordKind = keyof typeof messages;
type Target = { scope: string; identities: string[] };
const targetFor = (scope: string): Target => ({ scope, identities: [`${scope}-session`] });

async function records(kind: RecordKind): Promise<Record<string, unknown>[]> {
  await flushLogger();
  return fs
    .readFileSync(logFile, "utf8")
    .split("\n")
    .flatMap((line) => {
      if (!line) {
        return [];
      }
      const record: unknown = JSON.parse(line);
      if (!isRecord(record) || record.message !== messages[kind]) {
        return [];
      }
      const fields = Object.values(record).find(
        (value): value is Record<string, unknown> => isRecord(value) && "diagnosticEpoch" in value,
      );
      const { traceId, spanId, parentSpanId, traceFlags } = record;
      return [{ ...fields, traceId, spanId, parentSpanId, traceFlags }];
    });
}

async function advance(ms: number) {
  clock += ms;
  await vi.advanceTimersByTimeAsync(ms);
}

async function finish(releases: (() => void)[], ...work: Promise<unknown>[]) {
  releases.forEach((release) => release());
  await Promise.allSettled(work);
}

async function finishHolds(...holds: ReturnType<typeof hold>[]) {
  await finish(
    holds.map(({ release }) => release),
    ...holds.map(({ promise }) => promise),
  );
}

async function expectRecords(kind: RecordKind, rows: Record<string, unknown>[], unordered = false) {
  const actual = await records(kind);
  const expected = rows.map((row) => expect.objectContaining(row));
  expect(actual).toEqual(unordered ? expect.arrayContaining(expected) : expected);
  return actual;
}

async function expectRecord(kind: RecordKind, row: Record<string, unknown>) {
  return (await expectRecords(kind, [row]))[0]!;
}

function expectPrivate(rows: unknown, target: Target) {
  const json = JSON.stringify(rows);
  for (const value of [target.scope, ...target.identities]) {
    expect(json).not.toContain(value);
  }
}

function mutate<T>(
  target: Target,
  trace: DiagnosticTraceContext | undefined,
  options: Pick<
    Parameters<typeof runMutation<T>>[0],
    "run" | "prepare" | "finalize" | "diagnosticLabel" | "diagnosticSubphaseDurationsMs"
  >,
) {
  return withTrace(trace, () => runMutation({ ...target, policy: "wait", ...options }));
}

function hold(
  kind: "lifecycle" | "mutation",
  target: Target,
  trace?: DiagnosticTraceContext,
  owner?: symbol,
) {
  const held = gate();
  const promise = withTrace(trace, () =>
    kind === "lifecycle"
      ? beginEffect({
          ...target,
          owner,
          serializeOwner: owner !== undefined,
          assertAllowed: held.run,
          revalidateAllowed: () => {},
        }).then((lease) => lease.release())
      : runMutation({ ...target, run: held.run, policy: "wait", diagnosticLabel: "sharing" }),
  );
  return { ...held, promise };
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-lifecycle-diagnostics-"));
  logFile = path.join(directory, "runtime.log");
  fs.writeFileSync(logFile, "");
  diagnosticsWereEnabled = diagnosticsEnabled();
  setDiagnostics(true);
  resetLogger();
  setLoggerOverride({ level: "warn", consoleLevel: "silent", file: logFile });
  clock += 120_000;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});

afterEach(async () => {
  try {
    await flushLogger();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    // A failed leak assertion must still release this fixture's process-wide state.
    vi.useRealTimers();
    vi.restoreAllMocks();
    setDiagnostics(diagnosticsWereEnabled);
    setLoggerOverride(null);
    resetLogger();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it("reports the current holder after turnover and preserves the waiter's trace and FIFO order", async () => {
  const target = targetFor("private-store-path");
  const order: string[] = [];
  const firstGate = gate(() => order.push("first"));
  const secondGate = gate(() => order.push("second"));
  const first = mutate(target, traces.first, { diagnosticLabel: "create", run: firstGate.run });
  await firstGate.entered;
  const second = mutate(target, traces.second, { diagnosticLabel: "delete", run: secondGate.run });
  const waiter = mutate(target, traces.waiter, {
    diagnosticLabel: "sharing",
    run: async () => {
      order.push("waiter");
    },
  });
  try {
    await advance(500);
    firstGate.release();
    await secondGate.entered;
    await advance(500);
    const row = await expectRecord("waiting", {
      operationTraceId: traces.waiter.traceId,
      holderTraceId: traces.second.traceId,
      traceId: traces.waiter.traceId,
      parentSpanId: traces.waiter.parentSpanId,
      traceFlags: traces.waiter.traceFlags,
      queueKind: "mutation",
      holderPhase: "run",
      holderObserved: true,
      waitMs: 1_000,
      mutationKind: "sharing",
      holderMutationKind: "delete",
      identityCount: 1,
    });
    expect(row.identityHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row).toMatchObject({
      sessionScopeHash: row.identityHash,
      holderSessionScopeHash: row.identityHash,
    });
    expectPrivate([row], target);
    expect(order).toEqual(["first", "second"]);
  } finally {
    await finish([firstGate.release, secondGate.release], first, second, waiter);
  }
  expect(order).toEqual(["first", "second", "waiter"]);
  const completed = await expectRecords(
    "slow",
    ["delete", "sharing"].map((mutationKind) => ({
      mutationKind,
      sessionScopeHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      identityCount: 1,
    })),
  );
  expectPrivate(completed, target);
});

it("measures prepare and finalize separately while successors wait for real finalization", async () => {
  const target = targetFor("phase-store");
  const [prepare, finalize] = [gate(), gate()];
  let phase: "prepare" | "run" = "prepare";
  const { subphaseDurationsMs, observeWait } = createLifecycleDiagnosticWaitRecorder(() => phase);
  const first = mutate(target, traces.first, {
    diagnosticLabel: "subagent-kill",
    diagnosticSubphaseDurationsMs: subphaseDurationsMs,
    prepare: () => observeWait("descendants", prepare.run()),
    run: () => {
      phase = "run";
      return observeWait(
        "registry-settlement",
        Promise.resolve().then(() => {
          clock += 29.6;
        }),
      );
    },
    finalize: finalize.run,
  });
  await prepare.entered;
  await advance(200);
  prepare.release();
  await finalize.entered;
  const runWaiter = vi.fn(async () => {});
  const waiter = mutate(target, traces.waiter, { run: runWaiter });
  try {
    await advance(1_000);
    expect(runWaiter).not.toHaveBeenCalled();
    await expectRecord("waiting", {
      operationTraceId: traces.waiter.traceId,
      holderTraceId: traces.first.traceId,
      holderPhase: "finalize",
    });
  } finally {
    await finish([prepare.release, finalize.release], first, waiter);
  }
  expect(runWaiter).toHaveBeenCalledOnce();
  const rows = await expectRecords(
    "slow",
    [
      {
        operationTraceId: traces.first.traceId,
        phaseDurationsMs: { prepare: 200, run: 30, finalize: 1_000 },
        subphaseDurationsMs: { "prepare.descendants": 200, "run.registry-settlement": 30 },
        mutationQueueWaitMs: 0,
        lifecycleQueueWaitMs: 0,
      },
      { operationTraceId: traces.waiter.traceId, mutationQueueWaitMs: 1_000 },
    ],
    true,
  );
  expect(
    rows.find((row) => row.operationTraceId === traces.waiter.traceId)?.subphaseDurationsMs,
  ).toBeUndefined();
});

it("creates a trace scope for untraced mutations and propagates it through owned work", async () => {
  const target = targetFor("untraced-create-store");
  let nestedTrace: DiagnosticTraceContext | undefined;
  const mutation = mutate(target, undefined, {
    diagnosticLabel: "create",
    run: async () => {
      nestedTrace = getActiveDiagnosticTraceContext();
      await advance(1_000);
    },
  });
  await mutation;
  expect(nestedTrace).toMatchObject({
    traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
    spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
  });
  await expectRecord("slow", {
    operationTraceId: nestedTrace?.traceId,
    operationSpanId: nestedTrace?.spanId,
    traceId: nestedTrace?.traceId,
    spanId: nestedTrace?.spanId,
    mutationKind: "create",
    elapsedMs: 1_000,
  });
});

it("keeps canceled validator custody visible until the real callback returns", async () => {
  const target = targetFor("cancelled-validator-store");
  const controller = new AbortController();
  const validator = gate();
  const error = new Error("cancel validator");
  const effect = withTrace(traces.first, () =>
    beginEffect({
      ...target,
      signal: controller.signal,
      assertAllowed: validator.run,
      revalidateAllowed: () => {},
    }),
  );
  await validator.entered;
  controller.abort(error);
  await expect(effect).rejects.toBe(error);
  const waiter = hold("mutation", target, traces.waiter);
  try {
    await advance(1_000);
    await expectRecord("waiting", {
      operationTraceId: traces.waiter.traceId,
      holderTraceId: traces.first.traceId,
      holderPhase: "prepare",
      holderSignalAborted: true,
      queueKind: "lifecycle",
    });
  } finally {
    await finish([validator.release, waiter.release], effect, waiter.promise);
  }
  await expectRecords(
    "slow",
    [{ operationTraceId: traces.first.traceId, signalAborted: true, elapsedMs: 1_000 }],
    true,
  );
});

it("stops pending and terminal emissions when diagnostics are disabled without changing results", async () => {
  const target = targetFor("disabled-store");
  const holder = hold("mutation", target, traces.first);
  await holder.entered;
  const waiter = hold("mutation", target, traces.waiter);
  try {
    setDiagnostics(false);
    await advance(1_000);
  } finally {
    holder.release();
    waiter.release();
    await Promise.all([holder.promise, waiter.promise]);
  }
  expect(await records("waiting")).toEqual([]);
  expect(await records("slow")).toEqual([]);
  await expect(
    runMutation({
      diagnosticLabel: "sharing",
      policy: "wait",
      ...target,
      run: async () => "disabled-fast-path",
    }),
  ).resolves.toBe("disabled-fast-path");
});

it("bounds holder, timer and warning state without inventing a holder", async () => {
  const holders = Array.from({ length: 128 }, (_, index) =>
    hold("lifecycle", targetFor(`bounded-holder-${index}`)),
  );
  await Promise.all(holders.map((holder) => holder.entered));
  const target = targetFor("sensitive-capacity-store");
  const owner = Symbol("bounded-effect-producer");
  const unobserved = hold("lifecycle", target, traces.first, owner);
  await unobserved.entered;
  holders[0]!.release();
  await holders[0]!.promise;
  const waiters = Array.from({ length: 33 }, () => hold("lifecycle", target, undefined, owner));
  try {
    await advance(0);
    expect(vi.getTimerCount()).toBe(32);
    await advance(1_000);
    const waiting = await records("waiting");
    expect(waiting).toHaveLength(32);
    expect(waiting.every((row) => row.holderObserved === false)).toBe(true);
    expect(waiting.every((row) => row.holderTraceId === undefined)).toBe(true);
    expect(new Set(waiting.map((row) => row.identityHash)).size).toBe(1);
    expectPrivate(waiting, target);
    expect(
      waiting.some(
        (row) => typeof row.omittedObservations === "number" && row.omittedObservations > 0,
      ),
    ).toBe(true);
  } finally {
    await finishHolds(unobserved, ...holders, ...waiters);
  }
  const waiting = await records("waiting");
  const completed = await records("slow");
  expect(waiting.length + completed.length).toBe(60);
  await advance(60_000);
  const later = hold("mutation", targetFor("after-budget"));
  await later.entered;
  await advance(1_000);
  later.release();
  await later.promise;
  expect((await records("slow")).at(-1)?.omittedObservations).toBeGreaterThan(0);
});

describe("source claim diagnostics", () => {
  const reserveSource = () =>
    reserveSessionControllerSource("agent:test:source-claim", { policy: { mode: "followup" } });
  const statuses = async () =>
    (await records("phase"))
      .filter((record) => record.phase === "source-claim")
      .map((record) => record.status);

  beforeEach(() => {
    setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile });
  });

  it.each([
    ["after start", false],
    ["during start", true],
  ] as const)("logs a successful source claim released %s", async (_when, releaseDuringStart) => {
    const input = reserveSource();
    const claim = await claimSessionControllerTask(
      input,
      releaseDuringStart ? releaseSessionControllerClaim : () => {},
    );
    if (!releaseDuringStart) {
      releaseSessionControllerClaim(claim);
    }
    await claim.settlement.promise;
    expect(await statuses()).toEqual(["waiting", "selected"]);
  });

  it("logs one failure and rejects with the start error", async () => {
    const input = reserveSource();
    const error = new Error("source start failed");
    await expect(
      claimSessionControllerTask(input, () => {
        throw error;
      }),
    ).rejects.toBe(error);
    await input.settlement.promise;
    expect(await statuses()).toEqual(["waiting", "selected", "failed"]);
  });

  it("logs one failure and rejects on cancellation before selection", async () => {
    const input = reserveSource();
    const withdrawal = holdSessionControllerSourceWithdrawal(input);
    const start = vi.fn();
    const error = new Error("source cancelled");
    const pending = claimSessionControllerTask(input, start);
    withdrawal.commit(error);
    await expect(pending).rejects.toBe(error);
    expect(start).not.toHaveBeenCalled();
    expect(await statuses()).toEqual(["waiting", "failed"]);
  });
});

it("gates and hashes phase events without consuming the slow-warning budget", async () => {
  setLoggerOverride({ level: "info", consoleLevel: "info", consoleStyle: "pretty", file: logFile });
  const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
  const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const fields = {
    phase: "source-claim" as const,
    status: "waiting" as const,
    sessionKey: "sensitive-phase-session-key",
    sessionId: "sensitive-phase-session-id",
    sourceId: "sensitive-phase-source-id",
    prioritySourceId: "sensitive-phase-priority-id",
  };
  setDiagnostics(false);
  logPhase(fields);
  expect(await records("phase")).toEqual([]);
  setDiagnostics(true);
  for (let index = 0; index < 65; index++) {
    logPhase(fields);
  }
  const phases = await records("phase");
  expect(phases).toHaveLength(60);
  expect(phases[0]).toMatchObject({
    sessionScopeHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    sessionIdHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    sourceIdHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    prioritySourceIdHash: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(JSON.stringify(phases)).not.toContain("sensitive-phase-");
  expect(consoleLog).not.toHaveBeenCalled();
  const holder = hold("mutation", targetFor("phase-budget-store"));
  await holder.entered;
  try {
    await advance(1_000);
  } finally {
    holder.release();
    await holder.promise;
  }
  expect(await records("slow")).toHaveLength(1);
  expect(consoleWarn).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("slow session lifecycle operation"),
  );
  expect(consoleWarn.mock.calls[0]?.[0]).toContain("elapsedMs=1000");
});
it("preserves operation errors and queue release when the native logging sink throws", async () => {
  vi.resetModules();
  const logging = await import("../logging/logger.js");
  const diagnostics = await import("../infra/diagnostic-events.js");
  logging.setLoggerOverride({ level: "warn", consoleLevel: "silent", file: logFile });
  diagnostics.setDiagnosticsEnabledForProcess(true);
  const logger = logging.getLogger();
  const transport = expectDefined(logger.settings.attachedTransports[0], "native logger transport");
  const previousWrite = expectDefined(
    Object.getOwnPropertyDescriptor(transport, "write"),
    "native logger write descriptor",
  );
  const failedSink = vi.fn(() => {
    throw new Error("diagnostic sink unavailable");
  });
  transport.write = failedSink;
  const lifecycle = await import("./session-controller.lifecycle.js");
  const held = gate();
  const operationError = new Error("original operation failure");
  const finalize = vi.fn(async () => {});
  const target = targetFor("failed-sink-store");
  const first = lifecycle.runSessionMutation({
    diagnosticLabel: "delete",
    policy: "wait",
    ...target,
    finalize,
    run: async () => {
      await held.run();
      throw operationError;
    },
  });
  const firstOutcome = first.catch((error: unknown) => error);
  await held.entered;
  const second = lifecycle.runSessionMutation({
    diagnosticLabel: "sharing",
    policy: "wait",
    ...target,
    run: async () => "next operation",
  });
  try {
    await advance(1_000);
    expect(failedSink).toHaveBeenCalled();
    held.release();
    await expect(firstOutcome).resolves.toBe(operationError);
    expect(finalize).toHaveBeenCalledOnce();
    await expect(second).resolves.toBe("next operation");
    expect(lifecycle.getSessionMutationCount()).toBe(0);
  } finally {
    held.release();
    await Promise.allSettled([first, second]);
    Object.defineProperty(transport, "write", previousWrite);
    await logging.flushLogger();
    diagnostics.setDiagnosticsEnabledForProcess(diagnosticsWereEnabled);
    logging.setLoggerOverride(null);
    logging.resetLogger();
  }
});
