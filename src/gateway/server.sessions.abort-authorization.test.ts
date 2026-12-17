import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { afterAll, beforeAll, beforeEach, expect, test, vi, type MockInstance } from "vitest";
import type { RawData } from "ws";
import type { HelloOk } from "../../packages/gateway-protocol/src/index.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import type { AgentCommandOpts } from "../agents/command/types.js";
import { resolveActiveEmbeddedRunOwnerByRunId } from "../agents/embedded-agent-runner/runs.js";
import {
  clearTestEmbeddedRun as clearActiveEmbeddedRun,
  createEmbeddedRunHandle,
  registerTestEmbeddedRun as setActiveEmbeddedRun,
} from "../agents/embedded-agent-runner/runs.test-support.js";
import * as subagentControl from "../agents/subagents/registry/subagent-control.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import * as queueCleanup from "../auto-reply/reply/queue/cleanup.js";
import { enqueueFollowupRun } from "../auto-reply/reply/queue/enqueue.js";
import { getExistingFollowupQueue } from "../auto-reply/reply/queue/state.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { DEFAULT_WORKER_PENDING_TASKS } from "../infra/worker-task-capacity.js";
import { getRpcSourceIdentity } from "../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../sessions/session-lifecycle-admission.test-support.js";
import { observeGatewayRunExecution } from "./agent-command.test-helpers.js";
import { callGatewayCli } from "./call.js";
import * as chatAbort from "./chat-abort.js";
import { flushPendingSessionsChangedEvents } from "./server-methods/session-change-event.js";
import {
  agentCommandMock,
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  onceMessage,
  prepareGatewayReplyRuntimeForTest,
  rpcReq,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const gatewayToken = "abort-authorization-test-token";
let harness: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;
let registration: MockInstance<typeof chatAbort.registerChatAbortController>;
let childCancellation: MockInstance<typeof subagentControl.killAllControlledSubagentRuns>;
let queueClearing: MockInstance<typeof queueCleanup.clearSessionQueues>;

beforeAll(async () => {
  harness = await createGatewaySuiteHarness({
    serverOptions: { auth: { mode: "token", token: gatewayToken }, bind: "loopback" },
  });
  registration = vi.spyOn(chatAbort, "registerChatAbortController");
  childCancellation = vi.spyOn(subagentControl, "killAllControlledSubagentRuns");
  queueClearing = vi.spyOn(queueCleanup, "clearSessionQueues");
});

let suiteCasesEntered = 0;
beforeEach(async () => {
  suiteCasesEntered++;
  agentCommandMock.mockReset();
  registration.mockClear();
  childCancellation.mockClear();
  queueClearing.mockClear();
  await prepareGatewayReplyRuntimeForTest();
});

afterAll(async () => {
  registration.mockRestore();
  childCancellation.mockRestore();
  queueClearing.mockRestore();
  await harness.close();
});

async function openOperator(device: string, scopes = ["operator.write"]) {
  const deviceIdentityPath = path.join(
    process.env.OPENCLAW_STATE_DIR!,
    "test-device-identities",
    device,
    "client",
    "credentials.sqlite",
  );
  const ws = await harness.openWs();
  const hello = await connectOk(ws, {
    token: gatewayToken,
    scopes,
    deviceIdentityPath,
    prePairDevice: true,
  });
  expect(hello).toMatchObject({ auth: { role: "operator", scopes } });
  return {
    ws,
    hello: hello as HelloOk,
    deviceId: loadOrCreateDeviceIdentity({ path: deviceIdentityPath }).deviceId,
  };
}

async function startNativeRun(
  owner: Awaited<ReturnType<typeof openOperator>>,
  name: string,
  startDeadline?: AbortSignal,
) {
  const runId = `native-abort-${name}`;
  const execution = await observeGatewayRunExecution({ method: "agent", runId });
  const sessionKey = `agent:main:${name}`;
  const params = (method: string) => ({
    [method === "chat.abort" ? "sessionKey" : "key"]: sessionKey,
    runId,
  });
  const started = createDeferred();
  const finish = createDeferred();
  let requestId: string | undefined;
  let terminal: ReturnType<typeof onceMessage> | undefined;
  const finishCommand = () => {
    terminal ??= onceMessage(
      owner.ws,
      (frame) =>
        frame.type === "res" && frame.id === requestId && frame.payload?.status !== "accepted",
    );
    void terminal.catch(() => {});
    finish.resolve();
  };
  const runController = new AbortController();
  const nativeAbort = vi.fn();
  const abort = () => {
    if (runController.signal.aborted) {
      return;
    }
    nativeAbort();
    runController.abort();
    finishCommand();
  };
  agentCommandMock.mockImplementationOnce(async (input) => {
    const command = input as AgentCommandOpts;
    expect(command.abortSignal).toBeInstanceOf(AbortSignal);
    const handle = {
      ...createEmbeddedRunHandle({ runId, abort }),
      cancel: abort,
      isAborted: () => runController.signal.aborted,
      isStreaming: () => !runController.signal.aborted,
    };
    command.abortSignal!.addEventListener("abort", abort, { once: true });
    setActiveEmbeddedRun(command.sessionId!, handle, sessionKey);
    await command.onExecutionStarted?.();
    started.resolve();
    try {
      await finish.promise;
    } finally {
      command.abortSignal!.removeEventListener("abort", abort);
      clearActiveEmbeddedRun(command.sessionId!, handle, sessionKey);
    }
  });
  try {
    const accepted = await rpcReq(owner.ws, "agent", {
      message: "Keep this native run active",
      sessionKey,
      idempotencyKey: runId,
    });
    requestId = accepted.id;
    expect(accepted).toMatchObject({ ok: true, payload: { runId, status: "accepted" } });
    await (startDeadline ? withinTest(started.promise, startDeadline) : started.promise);
    const admission = registration.mock.calls.find(([input]) => input.runId === runId)?.[0];
    expect(admission).toBeDefined();
    const entry = rpcSourceTesting.get(runId)!;
    expect(entry.adapter).toMatchObject({
      requester: {
        connectionId: owner.hello.server.connId,
        deviceId: owner.deviceId,
      },
      kind: "agent",
    });
    expect(getRpcSourceIdentity(entry).sessionKey).toBe(sessionKey);
    expect(resolveActiveEmbeddedRunOwnerByRunId(runId)).toMatchObject({
      runId,
      sessionKey,
      sessionId: getRpcSourceIdentity(entry).sessionId,
    });
    return {
      runId,
      sessionKey,
      entry,
      nativeAbort,
      params,
      abort: (
        ws: typeof owner.ws,
        method: "sessions.abort" | "chat.abort" = "sessions.abort",
        overrides: { runId?: string; clearQueued?: boolean } = {},
      ) => rpcReq(ws, method, { ...params(method), ...overrides }),
      finish: async () => {
        finishCommand();
        try {
          await terminal;
        } finally {
          await execution.restore();
        }
      },
    };
  } catch (error) {
    finish.resolve();
    try {
      await execution.restore();
    } finally {
      owner.ws.close();
    }
    throw new Error("Native run admission fixture failed", { cause: error });
  }
}

async function subscribe(ws: Awaited<ReturnType<typeof openOperator>>["ws"]) {
  expect(await rpcReq(ws, "sessions.subscribe", {})).toMatchObject({
    ok: true,
    payload: { subscribed: true },
  });
}

async function finishRun(
  run: Awaited<ReturnType<typeof startNativeRun>>,
  ...operators: Awaited<ReturnType<typeof openOperator>>[]
) {
  await runQaGatewayFixture(run.finish, ...operators.map(({ ws }) => ws.close.bind(ws)));
}

test("rejects a foreign write-only device without cancellation effects", async () => {
  const owner = await openOperator("owner", ["operator.read", "operator.write"]);
  const foreign = await openOperator("foreign");
  expect(foreign.hello.server.connId).not.toBe(owner.hello.server.connId);
  expect(foreign.deviceId).not.toBe(owner.deviceId);
  const run = await startNativeRun(owner, "foreign");
  await subscribe(owner.ws);
  const events: string[] = [];
  const record = (data: RawData) => {
    const frame = JSON.parse(rawDataToString(data)) as {
      type?: string;
      event?: string;
      payload?: { sessionKey?: string; state?: string; reason?: string };
    };
    if (
      frame.type === "event" &&
      frame.payload?.sessionKey === run.sessionKey &&
      ((frame.event === "chat" && frame.payload.state === "aborted") ||
        (frame.event === "sessions.changed" && frame.payload.reason === "abort"))
    ) {
      events.push(frame.event);
    }
  };
  owner.ws.on("message", record);
  const queued = createQueueTestRun({ prompt: "preserve queued followup" });
  const target = run.entry.input.target!;
  queued.run = {
    ...queued.run,
    agentId: target.agentId!,
    sessionId: target.incarnation!,
    config: { session: { store: target.storeScope } },
  };
  enqueueFollowupRun(run.sessionKey, queued, { mode: "collect" });
  const queue = getExistingFollowupQueue(run.sessionKey)!;
  try {
    expect(
      await run.abort(foreign.ws, "sessions.abort", { runId: "no-such-native-run" }),
    ).toMatchObject({ ok: true, payload: { status: "no-active-run" } });
    expect(await run.abort(foreign.ws, "chat.abort")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "unauthorized" },
    });
    const result = await run.abort(foreign.ws, "sessions.abort", { clearQueued: true });
    await flushPendingSessionsChangedEvents();
    await subscribe(owner.ws);
    expect
      .soft(result)
      .toMatchObject({ ok: false, error: { code: "INVALID_REQUEST", message: "unauthorized" } });
    expect.soft(run.entry.input.abortSignal.aborted).toBe(false);
    expect.soft(run.nativeAbort).not.toHaveBeenCalled();
    expect.soft(childCancellation).not.toHaveBeenCalled();
    expect.soft(queueClearing).not.toHaveBeenCalled();
    expect.soft(getExistingFollowupQueue(run.sessionKey)).toBe(queue);
    expect.soft(queue.items).toEqual([queued]);
    expect.soft(queue.abortController.signal.aborted).toBe(false);
    expect.soft(events).toEqual([]);
    expect(await run.abort(owner.ws)).toMatchObject({
      ok: true,
      payload: { status: "aborted", abortedRunId: run.runId },
    });
    await flushPendingSessionsChangedEvents();
    await subscribe(owner.ws);
    expect(events).toContain("sessions.changed");
  } finally {
    owner.ws.off("message", record);
    queueCleanup.clearSessionQueues([run.sessionKey], "reset");
    await finishRun(run, owner, foreign);
  }
});

test("checks ownership and stops a run while unrelated store reads are held", async () => {
  const owner = await openOperator("stop-under-load");
  const foreign = await openOperator("foreign-under-load");
  const run = await startNativeRun(owner, "stop-under-load");
  const held = createDeferred<never>();
  const { pool } = sessionStoreLane;
  const bulk = Promise.allSettled(
    Array.from({ length: DEFAULT_WORKER_PENDING_TASKS }, () => pool.run(() => held.promise, {})),
  );
  try {
    expect(pool.getSnapshot().pendingTasks).toBe(DEFAULT_WORKER_PENDING_TASKS);
    expect(await run.abort(foreign.ws, "chat.abort")).toMatchObject({
      ok: false,
      error: { message: "unauthorized" },
    });
    expect(run.nativeAbort).not.toHaveBeenCalled();
    expect(await run.abort(owner.ws, "chat.abort")).toMatchObject({
      ok: true,
      payload: { aborted: true, runIds: [run.runId] },
    });
    expect(run.nativeAbort).toHaveBeenCalledOnce();
    expect(await rpcReq(owner.ws, "sessions.abort", { key: run.sessionKey })).toMatchObject({
      ok: true,
      payload: { status: "no-active-run" },
    });
    expect(pool.getSnapshot().pendingTasks).toBe(DEFAULT_WORKER_PENDING_TASKS);
  } finally {
    held.reject(new Error("Released held store reads"));
    await bulk;
    await finishRun(run, owner, foreign);
  }
});

test.each(["same-device", "admin"])("preserves Stop by %s", async (requester) => {
  const owner = await openOperator(`owner-${requester}`);
  const stopper = await openOperator(
    requester === "same-device" ? `owner-${requester}` : "admin",
    requester === "admin" ? ["operator.admin"] : ["operator.write"],
  );
  expect(stopper.hello.server.connId).not.toBe(owner.hello.server.connId);
  if (requester === "same-device") {
    expect(stopper.deviceId).toBe(owner.deviceId);
  }
  const run = await startNativeRun(owner, requester);
  try {
    expect(await run.abort(stopper.ws)).toMatchObject({
      ok: true,
      payload: { status: "aborted", abortedRunId: run.runId },
    });
    expect(run.entry.input.abortSignal.aborted).toBe(true);
    expect(run.nativeAbort).toHaveBeenCalledTimes(1);
  } finally {
    await finishRun(run, owner, stopper);
  }
});

test.each(["chat.abort", "sessions.abort"])(
  "lets a local shared-token CLI cancel another connection's native run with %s",
  async (method) => {
    const owner = await openOperator(`cli-owner-${method}`);
    const run = await startNativeRun(owner, `cli-${method}`);
    const options = {
      url: `ws://127.0.0.1:${harness.port}`,
      token: gatewayToken,
      method,
      params: run.params(method),
    };
    try {
      await expect(callGatewayCli({ ...options, scopes: ["operator.write"] })).rejects.toThrow(
        "unauthorized",
      );
      expect(run.entry.input.abortSignal.aborted).toBe(false);
      expect(run.nativeAbort).not.toHaveBeenCalled();

      await expect(callGatewayCli(options)).resolves.toMatchObject(
        method === "chat.abort"
          ? { aborted: true, runIds: [run.runId] }
          : { status: "aborted", abortedRunId: run.runId },
      );
      expect(run.entry.input.abortSignal.aborted).toBe(true);
      expect(run.nativeAbort).toHaveBeenCalledTimes(1);
    } finally {
      await finishRun(run, owner);
    }
  },
);

test("preserves controller-less native Stop", async () => {
  const owner = await openOperator("recovered-owner");
  const sessionKey = "agent:main:recovered";
  const runId = "native-recovered";
  const stopped = createDeferred();
  const abort = vi.fn(() => stopped.resolve());
  const handle = createEmbeddedRunHandle({ runId, abort });
  setActiveEmbeddedRun("recovered-session", handle, sessionKey);
  const request = rpcReq(owner.ws, "sessions.abort", { key: sessionKey, runId });
  try {
    const first = await Promise.race([
      stopped.promise.then(() => "stopped"),
      request.then((result) => ({ result })),
    ]);
    expect(first).toBe("stopped");
    expect(abort).toHaveBeenCalledTimes(1);
    clearActiveEmbeddedRun("recovered-session", handle, sessionKey);
    expect(await request).toMatchObject({
      ok: true,
      payload: { status: "aborted", abortedRunId: runId },
    });
  } finally {
    clearActiveEmbeddedRun("recovered-session", handle, sessionKey);
    owner.ws.close();
    await request.catch(() => {});
  }
});

const activeStopProof = process.env.OPENCLAW_TEST_ACTIVE_STOP;
const activeStopHoldMs = 1_000;

async function activeStopMemory() {
  const { sampleTrackedWorkerMemory } = await import("../infra/worker-cpu.js");
  const { getHeapSpaceStatistics } = await import("node:v8");
  const requested = performance.now();
  sampleTrackedWorkerMemory();
  await delay(250);
  const freshAgeLimit = Math.min(1_000, performance.now() - requested - 0.5);
  const workers = sampleTrackedWorkerMemory({ refresh: false });
  const processSample = process.memoryUsage();
  const heapGroup = (script: string) => {
    const sampled = workers.workerHeaps.filter((w) => w.script === script);
    const fresh = sampled.filter(
      (w) => w.sampleAgeMs !== undefined && w.sampleAgeMs <= freshAgeLimit,
    );
    const missing = workers.workerMemoryMissing.filter((w) => w.script === script).length;
    const count = sampled.length + missing;
    return {
      count,
      freshCount: fresh.length,
      heapBytes:
        fresh.length === count ? fresh.map((w) => w.heapUsed).toSorted((a, b) => a - b) : null,
    };
  };
  return {
    rssBytes: processSample.rss,
    isolateHeapBytes: processSample.heapUsed,
    isolateOldBytes: getHeapSpaceStatistics()
      .filter((s) => ["old_space", "large_object_space"].includes(s.space_name))
      .reduce((sum, s) => sum + s.space_used_size, 0),
    trackedWorkerCount: workers.workerCount,
    transcript: heapGroup("session-transcript.worker.js"),
    sharedReader: heapGroup("openclaw-state-read.worker.js"),
  };
}

test.runIf(activeStopProof === "check" || activeStopProof === "measure")(
  "records the active Stop proof fixture",
  async () => {
    expect(suiteCasesEntered, "run only the active Stop fixture in a fresh process").toBe(1);
    const arm = process.env.OPENCLAW_TEST_ACTIVE_STOP_ARM;
    expect(["control", "candidate"]).toContain(arm);
    const measured = activeStopProof === "measure";
    const memory = () => (measured ? activeStopMemory() : Promise.resolve(null));
    const owner = await openOperator("active-stop-proof");
    try {
      for (const phase of ["first-use", "primed"] as const) {
        const run = await startNativeRun(owner, phase, AbortSignal.timeout(15_000)).catch(() => {
          console.info(
            "ACTIVE_STOP_RECEIPT",
            JSON.stringify({ schema: 1, mode: activeStopProof, phase, outcome: "setup-failed" }),
          );
          throw new Error("active Stop setup did not complete");
        });
        const held = createDeferred<never>();
        void held.promise.catch(() => {});
        const { pool } = sessionStoreLane;
        const bulk = Promise.allSettled(
          Array.from({ length: DEFAULT_WORKER_PENDING_TASKS }, () =>
            pool.run(() => held.promise, {}),
          ),
        );
        const signal = run.entry.input.abortSignal;
        const events: string[] = [];
        let started: number | undefined;
        const elapsed = () => (started === undefined ? null : performance.now() - started);
        let signalMs: number | null = null,
          replyMs: number | null = null,
          releaseMs: number | null = null;
        const onSignal = () => {
          events.push("signal");
          signalMs = elapsed();
        };
        let released = false;
        const release = (boundary: "timer-release" | "cleanup-release") => {
          if (released) {
            return;
          }
          released = true;
          events.push(boundary);
          releaseMs = elapsed();
          held.reject(new Error("Released proof fixture reads"));
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        let outcome = "setup-failed";
        let before: Awaited<ReturnType<typeof memory>> = null;
        let after: Awaited<ReturnType<typeof memory>> = null;
        const admitted = pool.getSnapshot().pendingTasks;
        try {
          if (admitted !== DEFAULT_WORKER_PENDING_TASKS || signal.aborted) {
            throw new Error("invalid setup");
          }
          before = await memory();
          signal.addEventListener("abort", onSignal, { once: true });
          const id = crypto.randomUUID();
          const frame = JSON.stringify({
            type: "req",
            id,
            method: "chat.abort",
            params: run.params("chat.abort"),
          });
          const response = onceMessage(
            owner.ws,
            (msg) => msg.type === "res" && msg.id === id,
            10_000,
          );
          void response.catch(() => {});
          const window = createDeferred();
          events.push("send");
          if (measured) {
            started = performance.now();
          }
          timer = setTimeout(() => {
            release("timer-release");
            window.resolve();
          }, activeStopHoldMs);
          outcome = "transport-failed";
          owner.ws.send(frame);
          const reply = await response;
          replyMs = elapsed();
          events.push("reply");
          outcome = "invalid-response";
          const ids = reply.payload?.runIds;
          if (
            !reply.ok ||
            reply.payload?.aborted !== true ||
            !Array.isArray(ids) ||
            ids.length !== 1 ||
            ids[0] !== run.runId ||
            !signal.aborted ||
            run.nativeAbort.mock.calls.length !== 1
          ) {
            throw new Error("invalid response");
          }
          await window.promise;
          outcome = "ok";
        } catch (error) {
          if (error instanceof Error && error.message === "timeout") {
            outcome = "timeout";
          }
        } finally {
          clearTimeout(timer);
          release("cleanup-release");
          signal.removeEventListener("abort", onSignal);
          await bulk;
          try {
            await run.finish();
            after = await memory();
          } catch {
            outcome = "cleanup-failed";
          }
          console.info(
            "ACTIVE_STOP_RECEIPT",
            JSON.stringify({
              schema: 1,
              mode: activeStopProof,
              phase,
              admitted,
              outcome,
              events,
              signalMs,
              replyMs,
              releaseMs,
              nativeCalls: run.nativeAbort.mock.calls.length,
              before,
              after,
            }),
          );
        }
        expect(outcome).toBe("ok");
        expect(events.filter((event) => event === "signal")).toHaveLength(1);
        if (!measured && arm === "candidate" && phase === "primed") {
          const releaseIndex = events.indexOf("timer-release");
          expect(events.indexOf("signal"), "signal before scheduled release").toBeLessThan(
            releaseIndex,
          );
          expect(events.indexOf("reply"), "ACK before scheduled release").toBeLessThan(
            releaseIndex,
          );
        }
      }
      if (measured) {
        await delay(100_000);
        console.info("ACTIVE_STOP_IDLE_MEMORY", JSON.stringify(await memory()));
      }
    } finally {
      owner.ws.close();
    }
  },
  180_000,
);
