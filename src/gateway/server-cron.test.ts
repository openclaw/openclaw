import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createRequireRecord } from "../../test/helpers/record.js";
import { AgentDeletionCommitUncertainError } from "../agents/agent-deletion-errors.js";
import { addSession, getSession, markExited } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import {
  abortAndDrainEmbeddedAgentRunByRunId,
  detachActiveEmbeddedRun,
  isEmbeddedAgentRunHandleActive,
  attachActiveEmbeddedRun,
} from "../agents/embedded-agent-runner/runs.js";
import {
  createEmbeddedRunHandle,
  testing as embeddedRunsTesting,
} from "../agents/embedded-agent-runner/runs.test-support.js";
import type { CliDeps } from "../cli/deps.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "../config/config.js";
import type * as deliveryTarget from "../cron/isolated-agent/delivery-target.js";
import { CronService } from "../cron/service.js";
import { waitForCronJobRun, waitForCronRunQueue } from "../cron/service/run-queue.js";
import { onTimer as onCronTimer } from "../cron/service/timer.test-support.js";
import { resolveCronJobsStorePath, resolveDefaultCronStorePath } from "../cron/store/paths.js";
import { makeCronStreamSandboxTarget } from "../cron/stream-sandbox.test-support.js";
import {
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
} from "../infra/outbound/deliver-types.js";
import {
  beginGatewayRestartSignalAdmission,
  getActiveGatewayRootWorkCount,
  isGatewayWorkAdmissionClosed,
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../process/gateway-work-admission.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import * as stateWorkerStore from "../state/openclaw-state-worker-store.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { registerGatewayCronCompletionTests } from "./server-cron-completion.test-support.js";
import { registerGatewayCronContextTests } from "./server-cron.context.test-support.js";
import { registerGatewayCronMutationAuthorityTests } from "./server-cron.mutation-lifecycle.test-support.js";
import { createWatchedRun, runExit } from "./server-cron.process.test-support.js";
import { registerGatewayCronPublicationTests } from "./server-cron.publication.test-support.js";
import { registerGatewayCronQueueTests } from "./server-cron.queue.test-support.js";
import { registerGatewayCronSystemJobTests } from "./server-cron.system-jobs.test-support.js";

type RunCronIsolatedAgentTurnMock = (params: {
  abortSignal?: AbortSignal;
}) => Promise<import("../cron/isolated-agent/run.types.js").RunCronAgentTurnResult>;

const mocks = vi.hoisted(() => {
  const changed = vi.fn(async (_event: unknown, _context?: unknown) => {});
  return {
    enqueue: vi.fn(),
    removeEvent: vi.fn(() => true),
    config: vi.fn(),
    fetch: vi.fn(),
    announce: vi.fn<typeof import("../cron/delivery.js").sendCronAnnouncePayloadStrict>(
      async ({ payload }) => ({
        status: "sent",
        payloads: Array.isArray(payload) ? payload : [payload],
        results: [{ channel: "telegram", messageId: "cron-message" }],
        receipt: {
          primaryPlatformMessageId: "cron-message",
          platformMessageIds: ["cron-message"],
          parts: [{ platformMessageId: "cron-message", kind: "text", index: 0 }],
          sentAt: 0,
        },
      }),
    ),
    target: vi.fn<typeof deliveryTarget.resolveDeliveryTarget>(async (...args) => {
      const { resolveCronTestDeliveryTarget } =
        await import("./server-cron.delivery.test-support.js");
      return resolveCronTestDeliveryTarget(...args);
    }),
    runSession: vi.fn<typeof import("../cron/session-run.js").runCronSessionTurn>(),
    sessionEvent: vi.fn<
      typeof import("../auto-reply/reply/session-event-handoff.js").enqueueSessionEventForHost
    >(() => ({
      id: "gateway-cron-fixture-event",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true as const }),
      settled: Promise.resolve({
        status: "completed" as const,
        executionStarted: true,
        delivered: false,
      }),
    })),
    runAgent: vi.fn<RunCronIsolatedAgentTurnMock>(async () => ({
      status: "ok",
      summary: "ok",
    })),
    changed,
    hooks: vi.fn(() => ({
      hasHooks: (hookName: string) => hookName === "cron_changed",
      runCronChanged: changed,
    })),
    captureMcp:
      vi.fn<
        typeof import("../agents/agent-bundle-mcp-manager-api.js").captureSessionMcpRuntimeRetirement
      >(),
    retireMcp: vi.fn(async (assertCurrent: () => void) => assertCurrent()),
    restart: vi.fn(() => {
      throw new Error("Cron must back off without restarting the Gateway");
    }),
    supervisor: vi.fn(() => ({
      acquireScopeCleanup: vi.fn(() => async () => {}),
      spawn: vi.fn(),
      cancel: vi.fn(),
      cancelScope: vi.fn(),
    })),
    scriptRuntime: vi.fn(),
    trigger: vi.fn(),
    script: vi.fn(),
  };
});

// mock-isolation: Legacy enqueue wiring is synthetic; automation notice preparation stays real.
vi.mock("../infra/system-events.js", async (importOriginal) => {
  const { createCronSystemEventMocks } =
    await import("./server-cron.system-event-receipt.test-support.js");
  return {
    ...(await importOriginal<typeof import("../infra/system-events.js")>()),
    ...createCronSystemEventMocks(mocks.enqueue, mocks.removeEvent),
  };
});

vi.mock("../infra/restart-coordinator.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/restart-coordinator.js")>()),
  scheduleSafeGatewayRestart: mocks.restart,
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  getRuntimeConfig: () => mocks.config(),
}));

vi.mock("../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.js")>()),
  getRuntimeConfig: () => mocks.config(),
}));

// mock-isolation: Cron callback cases supply network responses without external requests.
vi.mock("../infra/net/fetch-guard.js", () => ({ fetchWithSsrFGuard: mocks.fetch }));

vi.mock("../cron/delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cron/delivery.js")>()),
  sendCronAnnouncePayloadStrict: mocks.announce,
}));

vi.mock("../cron/isolated-agent/delivery-target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof deliveryTarget>()),
  resolveDeliveryTarget: mocks.target,
}));

// mock-isolation: Fixed downstream execution leaves Gateway target resolution and Cron settlement real.
vi.mock("../cron/session-run.js", () => ({
  runCronSessionTurn: mocks.runSession,
}));

// mock-isolation: Wake routing stops at host admission; controller custody has real-owner proof.
vi.mock("../auto-reply/reply/session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-handoff.js")>()),
  enqueueSessionEventForHost: mocks.sessionEvent,
}));

// mock-isolation: Scripted agent outcomes isolate cron scheduling from model execution.
vi.mock("../cron/isolated-agent.js", () => ({
  runCronIsolatedAgentTurn: mocks.runAgent,
}));

// mock-isolation: Each cron case owns its hooks instead of sharing the active plugin registry.
vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: mocks.hooks,
}));

// mock-isolation: Timeout cleanup cases make the real embedded-run drain fail on demand.
vi.mock("../agents/embedded-agent-runner/runs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/embedded-agent-runner/runs.js")>();
  return {
    ...actual,
    abortAndDrainEmbeddedAgentRunByRunId: vi.fn(actual.abortAndDrainEmbeddedAgentRunByRunId),
  };
});

vi.mock("../agents/agent-bundle-mcp-manager-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-bundle-mcp-manager-api.js")>()),
  captureSessionMcpRuntimeRetirement: mocks.captureMcp,
}));

// mock-isolation: Cron command fixtures control child settlement without spawning processes.
vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: mocks.supervisor,
}));

// mock-isolation: Cron trigger cases provide script outcomes without executing user scripts.
vi.mock("../cron/trigger-script.js", () => ({
  createCronScriptRuntime: mocks.scriptRuntime,
}));

import { listenLoopback } from "../../test/helpers/gateway-integration-fixtures.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import {
  abortActiveCronTaskRuns,
  registerActiveCronTaskRun,
  trackActiveCronTaskRunSettlement,
  getSuspensionVisibleCronTaskRunCount,
} from "../cron/service/active-run-cancellation.js";
import { resetActiveCronTaskRunsForTests } from "../cron/service/active-run-cancellation.test-support.js";
import type { CronServiceState } from "../cron/service/state.js";
import type { CronJobCreate } from "../cron/types.js";
import { createLazyGatewayCronState } from "./server-cron-lazy.js";
import { buildGatewayCronService as buildGatewayCronServiceRuntime } from "./server-cron.js";

function buildGatewayCronService(
  params: Omit<Parameters<typeof buildGatewayCronServiceRuntime>[0], "storePath">,
) {
  const legacyStore = (params.cfg.cron as { store?: unknown } | undefined)?.store;
  const env =
    typeof legacyStore === "string"
      ? {
          ...process.env,
          ...params.env,
          OPENCLAW_SKIP_CRON: "0",
          OPENCLAW_STATE_DIR: path.dirname(legacyStore),
        }
      : (params.env ?? process.env);
  return buildGatewayCronServiceRuntime({
    ...params,
    env,
    storePath:
      typeof legacyStore === "string"
        ? resolveCronJobsStorePath(legacyStore, env, env)
        : resolveDefaultCronStorePath(env),
  });
}

function createCronConfig(name: string, overrides: OpenClawConfig = {}): OpenClawConfig {
  const tmpDir = path.join(os.tmpdir(), `${name}-${Date.now()}`);
  return {
    session: { mainKey: "main" },
    cron: { store: path.join(tmpDir, "cron.json") },
    ...overrides,
  } as OpenClawConfig;
}

function createTriggerConfig(name: string) {
  const cfg = createCronConfig(name);
  cfg.cron = { ...cfg.cron, triggers: { enabled: true } };
  return cfg;
}

function createMultiAgentConfig(name: string) {
  return createCronConfig(name, {
    agents: { entries: { primary: { model: "test/primary" }, ops: { model: "test/ops" } } },
  });
}

type CronServiceOverrides = Partial<
  Omit<Parameters<typeof buildGatewayCronService>[0], "cfg" | "deps">
>;

function createCronService(cfg: OpenClawConfig, overrides: CronServiceOverrides = {}) {
  setRuntimeConfigSnapshot(cfg);
  return buildGatewayCronService({
    cfg,
    deps: {} as CliDeps,
    broadcast: () => {},
    ...overrides,
    scheduler: overrides.scheduler ?? createTestGatewayScheduler(),
  });
}

function loadCronService(cfg: OpenClawConfig, overrides: CronServiceOverrides = {}) {
  mocks.config.mockReturnValue(cfg);
  return createCronService(cfg, overrides);
}

type CronJobOverrides = Partial<Omit<CronJobCreate, "name" | "payload">>;

function cronJob(
  name: string,
  payload: CronJobCreate["payload"],
  overrides: CronJobOverrides = {},
): CronJobCreate {
  return {
    name,
    enabled: true,
    schedule: { kind: "at", at: new Date(1).toISOString() },
    sessionTarget: "isolated",
    wakeMode: "next-heartbeat",
    payload,
    ...overrides,
  };
}

type CronServiceFixture = ReturnType<typeof createCronService>;

function getConcreteCron(service: CronServiceFixture): CronService {
  if (!(service.cron instanceof CronService)) {
    throw new Error("expected the concrete Gateway cron owner");
  }
  return service.cron;
}

async function withCronService(
  cfg: OpenClawConfig,
  run: (state: CronServiceFixture) => void | Promise<void>,
  overrides: CronServiceOverrides = {},
) {
  const state = loadCronService(cfg, overrides);
  try {
    await run(state);
  } finally {
    state.cron.stop();
  }
}

function getCronState(service: CronServiceFixture): CronServiceState {
  return (service.cron as unknown as { state: CronServiceState }).state;
}

type CronTestDeps = Omit<CronServiceState["deps"], "enqueueSystemEvent"> & {
  enqueueSystemEvent?: (
    text: string,
    opts?: Partial<Parameters<NonNullable<CronServiceState["deps"]["enqueueSystemEvent"]>>[1]>,
  ) => unknown;
};

function getCronDeps(service: CronServiceFixture): CronTestDeps {
  return getCronState(service).deps as CronTestDeps;
}

function addCronJob(
  service: CronServiceFixture,
  name: string,
  payload: CronJobCreate["payload"],
  overrides: CronJobOverrides = {},
) {
  return service.cron.add(cronJob(name, payload, overrides));
}

function createJobAdder(payload: (text: string) => CronJobCreate["payload"]) {
  return (
    service: CronServiceFixture,
    name: string,
    text: string,
    overrides: CronJobOverrides = {},
  ) => addCronJob(service, name, payload(text), overrides);
}
const addSystemEventJob = createJobAdder((text) => ({ kind: "systemEvent", text }));
const addAgentTurnJob = createJobAdder((message) => ({ kind: "agentTurn", message }));
const addCommandJob = createJobAdder((source) => ({
  kind: "command",
  argv: [process.execPath, "-e", source],
}));
const addScriptJob = createJobAdder((script) => ({ kind: "script", script }));

function holdFirstCronList(service: CronServiceFixture) {
  const entered = createDeferred();
  const release = createDeferred();
  const read = service.cron.list.bind(service.cron);
  let first = true;
  service.cron.list = async (options?: Parameters<typeof read>[0]) => {
    if (!first) {
      return await read(options);
    }
    first = false;
    const snapshot = await read(options);
    entered.resolve();
    await release.promise;
    return snapshot;
  };
  return { entered, release };
}

function mockCronSupervisor(...runs: ReturnType<typeof createWatchedRun>[]) {
  let nextRun = 0;
  const activeRuns = new Map<number, ReturnType<typeof createWatchedRun>>();
  const spawn = vi.fn(async () => {
    const index = nextRun++;
    const run = runs.length ? expectDefined(runs[index], "watched process") : createWatchedRun();
    activeRuns.set(index, run);
    void run.exit.promise.then(() => activeRuns.delete(index));
    return { ...run, runId: `cron-watch-${index}` };
  });
  const cancelScope = vi.fn();
  const acquireScopeCleanup = vi.fn(() => {
    const index = nextRun;
    let closing: Promise<void> | undefined;
    return () => {
      if (!closing) {
        const run = activeRuns.get(index);
        run?.cancel();
        closing = run ? run.wait().then(() => undefined) : Promise.resolve();
      }
      return closing;
    };
  });
  mocks.supervisor.mockReturnValue({ acquireScopeCleanup, spawn, cancel: vi.fn(), cancelScope });
  return { spawn, cancelScope };
}

const requireRecord = createRequireRecord("object", "expected-label");

function callArg(
  mock: { mock: { calls: Array<Array<unknown>> } },
  callIndex: number,
  argIndex: number,
  label: string,
) {
  const call = mock.mock.calls[callIndex];
  if (!call || argIndex >= call.length) {
    throw new Error(`Expected mock call argument ${argIndex}: ${label}`);
  }
  return call[argIndex];
}

function lastCallRecord(mock: Parameters<typeof callArg>[0], argIndex: number) {
  return callRecord(mock, mock.mock.calls.length - 1, argIndex);
}

function callRecord(mock: Parameters<typeof callArg>[0], callIndex = 0, argIndex = 0) {
  return requireRecord(callArg(mock, callIndex, argIndex, "mock argument"), "mock argument");
}

function finishedEvent(jobId?: string) {
  return mocks.changed.mock.calls
    .map((_, index) => callRecord(mocks.changed, index))
    .find((event) => event.action === "finished" && (jobId === undefined || event.jobId === jobId));
}

function mockScriptResult(notify?: string) {
  mocks.script.mockResolvedValueOnce({
    kind: "completed",
    ...(notify === undefined ? {} : { notify }),
    stateChanged: false,
  });
}

function expectIsolatedRunFields(fields: Record<string, unknown>) {
  const options = callRecord(mocks.runAgent);
  expect(options).toMatchObject({ trigger: "cron", ...fields });
  return options;
}

describe("buildGatewayCronService", () => {
  beforeEach(() => {
    resetActiveCronTaskRunsForTests();
    for (const mock of Object.values(mocks)) {
      mock.mockClear();
    }
    mocks.announce.mockReset();
    mocks.fetch.mockReset();
    mocks.runSession.mockReset().mockResolvedValue({ status: "ok" });
    mocks.captureMcp
      .mockReset()
      .mockImplementation(({ sessionId }) =>
        sessionId ? { sessionId, retire: mocks.retireMcp } : undefined,
      );
    mocks.supervisor.mockReset().mockReturnValue({
      acquireScopeCleanup: vi.fn(() => async () => {}),
      spawn: vi.fn(),
      cancel: vi.fn(),
      cancelScope: vi.fn(),
    });
    mocks.trigger.mockReset().mockResolvedValue({ kind: "evaluated", fire: false });
    mocks.script.mockReset().mockResolvedValue({ kind: "completed", stateChanged: false });
    mocks.scriptRuntime.mockReset().mockReturnValue({
      evaluateTrigger: mocks.trigger,
      executePayload: mocks.script,
    });
    mocks.hooks.mockReturnValue({
      hasHooks: (hookName: string) => hookName === "cron_changed",
      runCronChanged: mocks.changed,
    });
  });

  afterEach(clearRuntimeConfigSnapshot);

  it.each(["run", "enqueueRun"] as const)(
    "admits a lazy manual %s from a startup catch-up script",
    async (operation) => {
      vi.useFakeTimers();
      const now = Date.parse("2026-08-14T12:00:00.000Z");
      vi.setSystemTime(now);
      const cfg = createCronConfig("server-cron-startup-manual");
      cfg.agents = { entries: { main: {} } };
      const previous = loadCronService(cfg);
      const inner = await addAgentTurnJob(previous, "inner", "run manually", {
        enabled: false,
        deleteAfterRun: false,
        delivery: { mode: "none" },
      });
      const outer = await addScriptJob(previous, "outer", "return {};", {
        schedule: { kind: "every", everyMs: 60_000, anchorMs: now },
        delivery: { mode: "none" },
      });
      await previous.cron.stopAndDrain?.();
      vi.setSystemTime(now + 120_000);
      const lazy = createLazyGatewayCronState({
        cfg,
        deps: {} as CliDeps,
        broadcast: () => {},
        storePath: previous.storePath,
        env: { ...process.env, OPENCLAW_SKIP_CRON: "0" },
        scheduler: createTestGatewayScheduler(),
      });
      const entered = createDeferred();
      const release = createDeferred();
      let innerCompleted = false;
      mocks.script.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        const result = await lazy.cron[operation](inner.id, "force");
        if (operation === "enqueueRun") {
          expect(result).toMatchObject({ ok: true, enqueued: true });
          if (!("runId" in result) || typeof result.runId !== "string") {
            throw new Error("Expected a manual run receipt");
          }
          expect(await lazy.cron.waitForManualRun(result.runId, 10_000)).toBe(true);
        } else {
          expect(result).toMatchObject({ ok: true, ran: true });
        }
        innerCompleted = true;
        return { kind: "completed", stateChanged: false };
      });
      const starting = lazy.cron.start();
      try {
        await entered.promise;
        release.resolve();
        await vi.waitFor(() => expect(innerCompleted).toBe(true), { timeout: 10_000 });
        await starting;
        await vi.waitFor(async () =>
          expect((await lazy.cron.readJob(outer.id))?.state.lastRunStatus).toBe("ok"),
        );
        expect(mocks.runAgent).toHaveBeenCalledOnce();
        expect(mocks.script).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        lazy.cron.stop();
        await starting;
        await lazy.cron.stopAndDrain?.();
        vi.useRealTimers();
      }
    },
  );

  registerGatewayCronSystemJobTests({
    createCronConfig,
    withCronService,
    setRuntimeConfig: (cfg) => mocks.config.mockReturnValue(cfg),
  });

  registerGatewayCronMutationAuthorityTests({
    createCronConfig,
    loadCronService,
    createCronService,
    addCronJob,
  });

  it("disables Gateway-hosted automation execution while preserving timed agent turns", async () => {
    const cfg = createCronConfig("server-cron-disabled-host-execution");
    cfg.agents = { entries: { main: {} } };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-14T12:00:00.000Z"));
    const clock = createGatewaySchedulerClock(Date.now());
    const previous = loadCronService({ ...cfg, cron: { ...cfg.cron, enabled: false } });
    let restricted: CronServiceFixture | undefined;
    const { spawn } = mockCronSupervisor();
    const spawnSandbox = vi.fn(async () => ({
      ...createWatchedRun(),
      activity: { resultSettled: false, lastOutputAtMs: Date.now() },
      runId: "sandbox-stream",
    }));
    vi.doMock("./cron-stream-sandbox.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./cron-stream-sandbox.js")>()),
      createCronStreamSandboxExecutor: () => ({ spawn: spawnSandbox, recover: async () => {} }),
    }));
    try {
      const command = await addCommandJob(previous, "persisted command", "process.exit(0)", {
        schedule: { kind: "every", everyMs: 60_000, anchorMs: Date.now() },
      });
      const processJob = await addSystemEventJob(previous, "persisted process", "done", {
        schedule: { kind: "on-exit", command: "sleep 60" },
        sessionTarget: "main",
      });
      const streamJob = await addSystemEventJob(previous, "persisted stream", "event", {
        schedule: { kind: "stream", command: ["source"] },
        sessionTarget: "main",
      });
      await previous.cron.stopAndDrain?.();

      restricted = loadCronService(cfg, {
        env: { OPENCLAW_DISABLE_CRON_HOST_EXECUTION: "1" },
        scheduler: createTestGatewayScheduler(clock.clock),
      });
      await restricted.cron.start();
      await restricted.reconcileExitWatchers();
      await restricted.reconcileStreamWatchers();
      expect(restricted.cron.getJob(streamJob.id)).toMatchObject({
        enabled: true,
        state: {
          streamStatus: "disabled",
          streamError: expect.stringContaining("OPENCLAW_DISABLE_CRON_HOST_EXECUTION"),
        },
      });
      await expect(restricted.cron.run(command.id, "force")).rejects.toThrow(
        "OPENCLAW_DISABLE_CRON_HOST_EXECUTION",
      );
      await expect(addCommandJob(restricted, "new command", "process.exit(0)")).rejects.toThrow(
        "OPENCLAW_DISABLE_CRON_HOST_EXECUTION",
      );
      const sandbox = await restricted.cron.add(
        cronJob(
          "sandbox stream",
          { kind: "agentTurn", message: "handle event" },
          {
            schedule: { kind: "stream", command: ["source"] },
          },
        ),
        { streamSandbox: makeCronStreamSandboxTarget() },
      );
      expect(sandbox.state.streamStatus).toBe("running");
      expect(spawnSandbox).toHaveBeenCalledOnce();
      const agent = await addAgentTurnJob(restricted, "scheduled agent", "run on schedule", {
        schedule: { kind: "every", everyMs: 60_000, anchorMs: Date.now() },
      });
      await expect(
        restricted.cron.update(agent.id, { payload: { kind: "command", argv: ["true"] } }),
      ).rejects.toThrow("OPENCLAW_DISABLE_CRON_HOST_EXECUTION");

      vi.setSystemTime(Date.now() + 60_000);
      clock.setTime(Date.now());
      await onCronTimer(getCronState(restricted));
      await waitForCronRunQueue(getCronState(restricted));
      expect(restricted.cron.getJob(command.id)?.state).toMatchObject({ lastStatus: "skipped" });
      expect(restricted.cron.getJob(agent.id)?.state).toMatchObject({ lastStatus: "ok" });
      expect(spawn).not.toHaveBeenCalled();
      await expect(restricted.cron.update(command.id, { enabled: false })).resolves.toMatchObject({
        enabled: false,
      });
      await expect(restricted.cron.remove(processJob.id)).resolves.toMatchObject({
        ok: true,
        removed: true,
      });
    } finally {
      vi.doUnmock("./cron-stream-sandbox.js");
      await (restricted ?? previous).cron.stopAndDrain?.();
      vi.useRealTimers();
    }
  });

  it("keeps sole-agent ownerless jobs dynamic across a restart and roster rename", async () => {
    const opsCfg = createCronConfig("server-cron-sole-owner", {
      agents: { entries: { ops: {} } },
    });
    const initial = loadCronService(opsCfg);
    await initial.cron.start();
    const job = await addAgentTurnJob(initial, "dynamic sole owner", "follow the live owner", {
      schedule: { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
    });
    expect(job.agentId).toBeUndefined();
    initial.cron.stop();

    const restarted = createCronService(opsCfg);
    try {
      await restarted.cron.start();
      expect((await restarted.cron.readJob(job.id))?.agentId).toBeUndefined();

      mocks.config.mockReturnValue({
        ...opsCfg,
        agents: { entries: { research: {} } },
      });
      await expect(restarted.cron.run(job.id, "force")).resolves.toEqual({ ok: true, ran: true });
      expectIsolatedRunFields({ agentId: "research", sessionKey: `cron:${job.id}` });
    } finally {
      restarted.cron.stop();
    }
  });

  it("fires scheduled ownerless jobs as the configured system agent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-14T12:00:00.000Z"));
    const clock = createGatewaySchedulerClock(Date.now());
    const cfg = createCronConfig("server-cron-system-agent-owner");
    cfg.agents = { entries: { main: {} } };
    const state = loadCronService(cfg, { scheduler: createTestGatewayScheduler(clock.clock) });

    try {
      await state.cron.start();
      const job = await addAgentTurnJob(state, "scheduled system owner", "run on schedule", {
        schedule: { kind: "every", everyMs: 60_000 },
      });
      expect(job.agentId).toBeUndefined();
      mocks.config.mockReturnValue({
        ...cfg,
        agents: {
          ownership: "explicit",
          defaults: { systemAgent: { agentId: "main" } },
          entries: { main: {}, helper: {} },
        },
      } satisfies OpenClawConfig);

      vi.setSystemTime(new Date("2026-08-14T12:01:00.000Z"));
      clock.setTime(Date.now());
      await onCronTimer(getCronState(state));
      await waitForCronRunQueue(getCronState(state));

      expect(state.cron.getJob(job.id)?.state).toMatchObject({
        lastStatus: "ok",
        consecutiveErrors: 0,
      });
      expect(state.cron.getJob(job.id)?.state.lastError).toBeUndefined();
      expectIsolatedRunFields({ agentId: "main", cronStorePath: state.storePath });
    } finally {
      state.cron.stop();
      vi.useRealTimers();
    }
  });

  it("passes the persisted payload tool cap to trigger evaluation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-14T12:00:00.000Z"));
    const clock = createGatewaySchedulerClock(Date.now());
    const cfg = createTriggerConfig("server-cron-trigger-tool-cap");
    const state = loadCronService(cfg, { scheduler: createTestGatewayScheduler(clock.clock) });

    try {
      const job = await addCronJob(
        state,
        "restricted trigger",
        { kind: "systemEvent", text: "wake", toolsAllow: ["read", "cron"] },
        {
          schedule: { kind: "every", everyMs: 60_000, anchorMs: Date.now() },
          trigger: { script: "json({ fire: false })" },
          sessionTarget: "main",
          wakeMode: "now",
        },
      );
      vi.setSystemTime(job.state.nextRunAtMs ?? 0);
      clock.setTime(Date.now());

      expect(await state.cron.run(job.id, "due")).toEqual({ ok: true, ran: true });
      const result = state.cron.getJob(job.id)?.state;
      expect(result).toMatchObject({ lastTriggerEvalAtMs: Date.now(), triggerEvalCount: 1 });
      expect(result?.lastRunStatus).toBeUndefined();
      expect(result?.lastError).toBeUndefined();
      expect(mocks.trigger).toHaveBeenCalledWith(
        expect.objectContaining({
          job: expect.objectContaining({
            id: job.id,
            payload: expect.objectContaining({ toolsAllow: ["read", "cron"] }),
          }),
        }),
      );
    } finally {
      state.cron.stop();
      vi.useRealTimers();
    }
  });

  it("restarts on-exit watchers only after their scheduler successfully restarts", async () => {
    const { spawn } = mockCronSupervisor();
    const cfg = createCronConfig("server-cron-restart-exit-watchers");
    await withCronService(cfg, async (state) => {
      await addSystemEventJob(state, "restart watched build", "done", {
        schedule: { kind: "on-exit", command: "sleep 60" },
        sessionTarget: "main",
      });
      await state.reconcileExitWatchers?.();
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());

      state.cron.stop();
      await state.reconcileExitWatchers?.();
      expect(spawn).toHaveBeenCalledOnce();

      await state.cron.start();
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    });
  });

  it.each(["start", "start failure", "stop"] as const)(
    "holds adopted on-exit work until the previous scheduler drains (%s)",
    async (outcome) => {
      const watched = [createWatchedRun(false), createWatchedRun(false)] as const;
      const exits = [watched[0].exit, watched[1].exit] as const;
      const { spawn } = mockCronSupervisor(...watched);
      const sessionTurn = () => {
        const entered = createDeferred();
        const release = createDeferred();
        const run = async () => {
          entered.resolve();
          await release.promise;
          return { status: "ok" as const };
        };
        return { entered, release, run };
      };
      const first = sessionTurn();
      const second = sessionTurn();
      const runSessionEvent = vi
        .fn<NonNullable<CronServiceState["deps"]["runSessionEvent"]>>()
        .mockImplementationOnce(first.run)
        .mockImplementationOnce(second.run);
      const cfg = createCronConfig("server-cron-on-exit-handoff");
      const previous = loadCronService(cfg);
      getCronDeps(previous).runSessionEvent = runSessionEvent;
      const start =
        outcome === "start failure"
          ? vi
              .spyOn(CronService.prototype, "start")
              .mockRejectedValueOnce(new Error("start failed"))
          : undefined;
      const next = loadCronService(cfg);
      getCronDeps(next).runSessionEvent = runSessionEvent;
      const nextRun = vi.spyOn(getConcreteCron(next), "runOnExit");
      let adoption: void | Promise<void> = undefined;
      try {
        const addJob = (name: string) =>
          addSystemEventJob(previous, name, "done", {
            schedule: { kind: "on-exit", command: "true" },
            sessionTarget: "main",
            wakeMode: "now",
          });
        await addJob("first");
        const secondJob = await addJob("second");
        await previous.reconcileExitWatchers();
        expect(spawn).toHaveBeenCalledTimes(2);
        exits[0].resolve(runExit({ reason: "exit", exitCode: 0 }));
        await first.entered.promise;
        expect(runSessionEvent).toHaveBeenCalledOnce();
        const oldHandoff = expectDefined(
          await previous.prepareExitWatcherHandoff?.(),
          "previous handoff",
        );
        const nextHandoff = expectDefined(await next.prepareExitWatcherHandoff?.(), "next handoff");
        adoption = nextHandoff.adopt(oldHandoff.current());
        exits[1].resolve(
          runExit({ reason: "exit", exitCode: 7, stdout: "completed before reload" }),
        );
        await waitForImmediate();
        expect(nextRun).not.toHaveBeenCalled();
        expect(runSessionEvent).toHaveBeenCalledOnce();

        first.release.resolve();
        await adoption;
        await oldHandoff.stopOwner();
        expect(nextRun).not.toHaveBeenCalled();
        expect(runSessionEvent).toHaveBeenCalledOnce();
        const secondId = secondJob.id;
        if (outcome !== "stop") {
          if (outcome === "start failure") {
            await expect(next.cron.start()).rejects.toThrow("start failed");
            expect(runSessionEvent).toHaveBeenCalledOnce();
          }
          await next.cron.start();
          await second.entered.promise;
          expect(runSessionEvent).toHaveBeenCalledTimes(2);
          expect(nextRun).toHaveBeenCalledOnce();
          expect(runSessionEvent).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
              job: expect.objectContaining({ id: secondId }),
              text: expect.stringContaining("completed before reload"),
            }),
          );
          second.release.resolve();
          expect(nextRun.mock.results[0]?.type).toBe("return");
          await nextRun.mock.results[0]?.value;
          expect(next.cron.getJob(secondId)?.state.lastRunStatus).toBe("ok");
          expect(spawn).toHaveBeenCalledTimes(2);
        } else {
          await next.cron.stopAndDrain?.();
          expect(runSessionEvent).toHaveBeenCalledOnce();
          expect(
            (await next.cron.list({ includeDisabled: true })).find((job) => job.id === secondId)
              ?.enabled,
          ).toBe(true);
          expect(nextHandoff.current().activeJobIds()).toEqual([]);
        }
      } finally {
        first.release.resolve();
        second.release.resolve();
        for (const exit of exits) {
          exit.resolve(runExit());
        }
        try {
          await adoption;
          await next.cron.stopAndDrain?.();
          await previous.cron.stopAndDrain?.();
        } finally {
          nextRun.mockRestore();
          start?.mockRestore();
        }
      }
    },
  );

  it.each(["disable", "handoff"] as const)(
    "settles an on-exit %s while the Gateway restart fence remains closed",
    async (action) => {
      resetGatewayWorkAdmission();
      const watched = createWatchedRun(false);
      const watchedExit = watched.exit;
      const waitingForExit = createDeferred();
      watched.wait.mockImplementation(() => {
        waitingForExit.resolve();
        return watchedExit.promise;
      });
      mockCronSupervisor(watched);
      const cfg = createCronConfig("server-cron-on-exit-closed-admission");
      const previous = loadCronService(cfg);
      const next = loadCronService(cfg);
      let fence: ReturnType<typeof beginGatewayRestartSignalAdmission> = null;
      let settled: Promise<void> | undefined;
      try {
        const job = await addSystemEventJob(previous, "watch before restart", "done", {
          schedule: { kind: "on-exit", command: "true" },
          sessionTarget: "main",
          wakeMode: "now",
        });
        await previous.reconcileExitWatchers();
        await waitingForExit.promise;
        fence = beginGatewayRestartSignalAdmission();
        expect(fence).not.toBeNull();
        watchedExit.resolve(runExit({ reason: "exit", exitCode: 0 }));
        await waitForImmediate();
        const oldHandoff = expectDefined(
          await previous.prepareExitWatcherHandoff?.(),
          "previous handoff",
        );
        let finished = false;
        if (action === "disable") {
          await previous.cron.update(job.id, { enabled: false });
          settled = oldHandoff.current().cancelAll();
        } else {
          const nextHandoff = expectDefined(
            await next.prepareExitWatcherHandoff?.(),
            "next handoff",
          );
          settled = Promise.resolve(nextHandoff.adopt(oldHandoff.current()));
        }
        settled = settled.then(() => {
          finished = true;
        });
        await vi.waitFor(() => expect(finished).toBe(true));
        expect(isGatewayWorkAdmissionClosed()).toBe(true);
        expect(mocks.runSession).not.toHaveBeenCalled();
      } finally {
        previous.cron.stop();
        next.cron.stop();
        fence?.rollback();
        watchedExit.resolve(runExit());
        await settled;
        await next.cron.stopAndDrain?.();
        await previous.cron.stopAndDrain?.();
        resetGatewayWorkAdmission();
      }
    },
  );

  it.each(["add", "remove"] as const)(
    "does not apply a stale on-exit watcher snapshot after a concurrent %s",
    async (mutation) => {
      const watched = createWatchedRun();
      const { cancel } = watched;
      const { spawn, cancelScope } = mockCronSupervisor(watched);
      const cfg = createCronConfig(`server-cron-on-exit-${mutation}-race`);
      const state = loadCronService(cfg);
      let heldList: ReturnType<typeof holdFirstCronList> | undefined;

      try {
        const addJob = async () =>
          await addSystemEventJob(state, "Watch concurrent mutation", "done", {
            schedule: { kind: "on-exit", command: "sleep 60" },
            sessionTarget: "main",
          });
        const existing = mutation === "remove" ? await addJob() : undefined;
        if (existing) {
          await state.reconcileExitWatchers?.();
          await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
        }

        heldList = holdFirstCronList(state);
        const staleReconciliation = state.reconcileExitWatchers?.();
        await heldList.entered.promise;
        if (mutation === "remove") {
          if (!existing) {
            throw new Error("expected an existing exit-watcher job");
          }
          await state.cron.remove(existing.id);
          await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        } else {
          await addJob();
          await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
        }
        heldList.release.resolve();
        await staleReconciliation;

        expect(spawn).toHaveBeenCalledOnce();
        if (mutation === "add") {
          expect(cancel).not.toHaveBeenCalled();
          expect(cancelScope).not.toHaveBeenCalled();
        }
      } finally {
        heldList?.release.resolve();
        state.cron.stop();
      }
    },
  );

  it.each([
    { command: "true", exitTiming: "after" },
    { command: "echo rearmed", exitTiming: "after" },
    { command: "true", exitTiming: "before" },
    { command: "echo rearmed", exitTiming: "before" },
  ])(
    "re-arms on-exit $command when its next exit arrives $exitTiming the previous payload finishes",
    async ({ command, exitTiming }) => {
      const first = createWatchedRun(false);
      const second = createWatchedRun(false);
      const firstExit = first.exit;
      const secondExit = second.exit;
      const releasePayload = createDeferred();
      const payloadFinished = createDeferred();
      const receiptFinalizationStarted = createDeferred();
      const releaseReceiptFinalization = createDeferred();
      let restoreReceiptFinalization: (() => void) | undefined;
      const { spawn } = mockCronSupervisor(first, second);
      const runSessionEvent = vi
        .fn<NonNullable<CronServiceState["deps"]["runSessionEvent"]>>()
        .mockResolvedValue({ status: "ok" })
        .mockImplementationOnce(async () => {
          await releasePayload.promise;
          return { status: "ok" };
        });
      const state = loadCronService(createCronConfig("server-cron-on-exit-rearm"));
      getCronDeps(state).runSessionEvent = runSessionEvent;
      let nowMs = 1_700_000_000_000;
      getCronDeps(state).nowMs = () => nowMs;
      const cron = getConcreteCron(state);
      const run = cron.runOnExit.bind(cron);
      vi.spyOn(cron, "runOnExit").mockImplementationOnce(async (...args) => {
        try {
          return await run(...args);
        } finally {
          payloadFinished.resolve();
        }
      });

      try {
        const job = await addSystemEventJob(state, "watch and rearm", "done", {
          schedule: { kind: "on-exit", command: "true" },
          sessionTarget: "main",
          wakeMode: "now",
        });
        await state.reconcileExitWatchers();
        firstExit.resolve(runExit({ reason: "exit", exitCode: 0 }));
        await vi.waitFor(() => expect(runSessionEvent).toHaveBeenCalledOnce());
        expect(state.cron.getJob(job.id)?.enabled).toBe(false);
        await state.reconcileExitWatchers();
        expect(spawn).toHaveBeenCalledOnce();

        const rearmed = await state.cron.update(job.id, {
          enabled: true,
          schedule: { kind: "on-exit", command },
        });
        expect(rearmed.updatedAtMs).toBe(job.updatedAtMs);
        await state.reconcileExitWatchers();
        await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));

        if (exitTiming === "before") {
          secondExit.resolve(runExit({ reason: "exit", exitCode: 0 }));
          await waitForImmediate();
          expect(state.cron.getJob(job.id)?.enabled).toBe(true);
        }
        if (command === "echo rearmed" && exitTiming === "before") {
          await payloadFinished.promise;
          const execute = stateWorkerStore.executeOpenClawStateWorker;
          let heldReceipt = false;
          const finalization = vi
            .spyOn(stateWorkerStore, "executeOpenClawStateWorker")
            .mockImplementation(async (context, workerCommand) => {
              if (!heldReceipt && workerCommand.type === "cron.finalizeRuns") {
                heldReceipt = true;
                receiptFinalizationStarted.resolve();
                await releaseReceiptFinalization.promise;
              }
              return execute(context, workerCommand);
            });
          restoreReceiptFinalization = () => finalization.mockRestore();
        }
        nowMs += 1;
        releasePayload.resolve();
        await payloadFinished.promise;
        if (restoreReceiptFinalization) {
          await receiptFinalizationStarted.promise;
          const receiptSettled = vi.fn();
          const receiptWait = waitForCronJobRun(getCronState(state), job.id).then(receiptSettled);
          const queueIdle = vi.fn();
          const queueWait = waitForCronRunQueue(getCronState(state)).then(queueIdle);
          await waitForImmediate();
          expect(receiptSettled).not.toHaveBeenCalled();
          expect(queueIdle).toHaveBeenCalledOnce();
          expect(runSessionEvent).toHaveBeenCalledOnce();
          releaseReceiptFinalization.resolve();
          await receiptWait;
          await queueWait;
        }
        if (exitTiming === "after") {
          await state.reconcileExitWatchers();
          expect(state.cron.getJob(job.id)?.enabled).toBe(true);
          secondExit.resolve(runExit({ reason: "exit", exitCode: 0 }));
        }
        await vi.waitFor(() => expect(runSessionEvent).toHaveBeenCalledTimes(2));
        expect(spawn).toHaveBeenCalledTimes(2);
        expect(state.cron.getJob(job.id)?.enabled).toBe(false);
      } finally {
        releasePayload.resolve();
        releaseReceiptFinalization.resolve();
        firstExit.resolve(runExit());
        secondExit.resolve(runExit());
        await state.cron.stopAndDrain?.();
        restoreReceiptFinalization?.();
      }
    },
  );

  it("persists an existing watcher exit during drain but fences its new scheduled run", async () => {
    resetGatewayWorkAdmission();
    const watched = createWatchedRun(false);
    const commandExit = watched.exit;
    const { spawn } = mockCronSupervisor(watched);
    const state = loadCronService(createCronConfig("server-cron-on-exit-draining"));
    let suspensionAdmission: ReturnType<typeof tryBeginGatewaySuspendAdmission> | undefined;

    try {
      const job = await addSystemEventJob(state, "watch and drain naturally", "done", {
        schedule: { kind: "on-exit", command: "true" },
        sessionTarget: "main",
        wakeMode: "now",
      });
      await state.reconcileExitWatchers();
      await vi.waitFor(() => {
        expect(spawn).toHaveBeenCalledOnce();
        expect(getActiveGatewayRootWorkCount()).toBe(0);
      });

      state.cron.pauseScheduling();
      suspensionAdmission = tryBeginGatewaySuspendAdmission(() => {});
      expect(suspensionAdmission?.drain()).toBe(true);
      commandExit.resolve(runExit({ reason: "exit", exitCode: 0 }));

      await vi.waitFor(() =>
        expect(state.cron.getJob(job.id)).toMatchObject({
          enabled: false,
          state: { oneShotEnded: true },
        }),
      );
      expect(tryBeginGatewayRootWorkAdmission()).toBeNull();
      expect(mocks.runSession).not.toHaveBeenCalled();

      state.cron.resumeScheduling();
      expect(suspensionAdmission?.release()).toBe(true);
    } finally {
      commandExit.resolve(runExit());
      state.cron.resumeScheduling();
      suspensionAdmission?.release();
      await state.cron.stopAndDrain?.();
      resetGatewayWorkAdmission();
    }
  });

  it.each(["main", "isolated"] as const)(
    "retains a watched exit behind an active %s run",
    async (sessionTarget) => {
      const watched = createWatchedRun(false);
      const commandExit = watched.exit;
      const predecessorStartedGate = createEnteredGate();
      const holdPredecessor = predecessorStartedGate.wait;
      const runSessionEvent = vi
        .fn<NonNullable<CronServiceState["deps"]["runSessionEvent"]>>()
        .mockResolvedValue({ status: "ok" });
      if (sessionTarget === "main") {
        runSessionEvent.mockImplementationOnce(async () => {
          await holdPredecessor();
          return { status: "ok" };
        });
      } else {
        mocks.runAgent.mockImplementationOnce(async () => {
          await holdPredecessor();
          return { status: "ok", summary: "manual run finished" };
        });
      }
      const { spawn } = mockCronSupervisor(watched);
      const clock = createGatewaySchedulerClock(Date.now());
      const state = loadCronService(createCronConfig(`cron-exit-admission-${sessionTarget}`), {
        scheduler: createTestGatewayScheduler(clock.clock),
      });
      getCronDeps(state).runSessionEvent = runSessionEvent;
      const watcherRuns = vi.spyOn(getConcreteCron(state), "runOnExit");
      let predecessor: ReturnType<typeof state.cron.run> | undefined;

      try {
        const job = await addCronJob(
          state,
          "watch command while manually running",
          sessionTarget === "main"
            ? { kind: "systemEvent", text: "manual prompt" }
            : { kind: "agentTurn", message: "manual prompt" },
          {
            schedule: { kind: "on-exit", command: "true" },
            sessionTarget,
            wakeMode: "now",
            deleteAfterRun: false,
          },
        );
        await state.reconcileExitWatchers();
        predecessor = state.cron.run(job.id, "force");
        await predecessorStartedGate.entered;
        commandExit.resolve(runExit({ reason: "exit", exitCode: 3, stdout: "watched result" }));

        await waitForImmediate();
        expect(state.cron.getJob(job.id)?.enabled).toBe(true);
        predecessorStartedGate.release();
        await expect(predecessor).resolves.toEqual({ ok: true, ran: true });
        await clock.advanceBy(2_000);
        const completion = watcherRuns.mock.results[0];
        if (completion?.type !== "return") {
          throw new Error("Expected the watched exit's cron run");
        }
        await completion.value;
        const payloadRunner = sessionTarget === "main" ? runSessionEvent : mocks.runAgent;
        expect(payloadRunner).toHaveBeenCalledTimes(2);
        expect(state.cron.getJob(job.id)?.state.lastRunStatus).toBe("ok");
        expect(state.cron.getJob(job.id)?.enabled).toBe(false);
        expect(spawn).toHaveBeenCalledOnce();
      } finally {
        predecessorStartedGate.release();
        commandExit.resolve(runExit());
        await predecessor;
        await state.cron.stopAndDrain?.();
        watcherRuns.mockRestore();
      }
    },
  );

  it.each(["update", "updateWithPrecondition", "add"] as const)(
    "honors an explicit %s disable while terminal persistence is settling",
    async (mutation) => {
      resetGatewayWorkAdmission();
      let suspensionAdmission: ReturnType<typeof tryBeginGatewaySuspendAdmission> | undefined;
      const watched = createWatchedRun(false);
      const { exit: commandExit, cancel } = watched;
      const completionPersistCommitted = createDeferred();
      const allowCompletionPersist = createDeferred();
      const { spawn, cancelScope } = mockCronSupervisor(watched);
      const state = loadCronService(
        createCronConfig(`server-cron-on-exit-explicit-disable-${mutation}`),
      );
      const originalUpdateWithPrecondition = state.cron.updateWithPrecondition.bind(state.cron);
      let gateTerminalCompletion = true;
      vi.spyOn(state.cron, "updateWithPrecondition").mockImplementation(async (...args) => {
        if (!gateTerminalCompletion) {
          return await originalUpdateWithPrecondition(...args);
        }
        gateTerminalCompletion = false;
        const result = await originalUpdateWithPrecondition(...args);
        completionPersistCommitted.resolve();
        await allowCompletionPersist.promise;
        return result;
      });
      const run = vi.spyOn(getConcreteCron(state), "runOnExit");

      try {
        const input = {
          name: "watch and honor explicit disable",
          declarationKey: "agent:main:watch-and-honor-explicit-disable",
          enabled: true,
          schedule: { kind: "on-exit" as const, command: "true" },
          payload: { kind: "systemEvent" as const, text: "must not fire" },
          sessionTarget: "main" as const,
          wakeMode: "now" as const,
        };
        const job = await state.cron.add(input);
        await state.reconcileExitWatchers();
        await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());

        state.cron.pauseScheduling();
        suspensionAdmission = tryBeginGatewaySuspendAdmission(() => {});
        expect(suspensionAdmission?.drain()).toBe(true);
        commandExit.resolve(runExit());
        await completionPersistCommitted.promise;

        if (mutation === "updateWithPrecondition") {
          await state.cron.updateWithPrecondition(job.id, { enabled: false }, () => {});
        } else if (mutation === "add") {
          await state.cron.add({ ...input, enabled: false }, { enabledExplicit: true });
        } else {
          await state.cron.update(job.id, { enabled: false });
        }
        expect(cancel).toHaveBeenCalledWith("manual-cancel");
        expect(cancelScope).toHaveBeenCalledWith(`cron-exit:${job.id}`, "manual-cancel");
        allowCompletionPersist.resolve();

        await vi.waitFor(async () => {
          const handoff = await state.prepareExitWatcherHandoff?.();
          expect(handoff?.current().activeJobIds()).toEqual([]);
        });
        expect(run).not.toHaveBeenCalled();
      } finally {
        allowCompletionPersist.resolve();
        commandExit.resolve(runExit());
        state.cron.resumeScheduling();
        suspensionAdmission?.release();
        await state.cron.stopAndDrain?.();
        resetGatewayWorkAdmission();
      }
    },
  );

  it("aborts and drains active cron runs during shutdown", async () => {
    const controller = new AbortController();
    const coreRun = createDeferred();
    controller.signal.addEventListener("abort", () => coreRun.resolve(), { once: true });
    const release = registerActiveCronTaskRun({ runId: "run-shutdown", controller });
    const trackedRun = coreRun.promise.finally(() => release?.());
    trackActiveCronTaskRunSettlement(trackedRun);

    const cfg = createCronConfig("server-cron-active-run-shutdown");
    const state = loadCronService(cfg);

    try {
      await state.cron.stopAndDrain?.();
      expect(controller.signal.aborted).toBe(true);
      await expect(trackedRun).resolves.toBeUndefined();
    } finally {
      state.cron.stop();
      coreRun.resolve();
      await trackedRun;
      await vi.waitFor(() => expect(getSuspensionVisibleCronTaskRunCount()).toBe(0));
      resetActiveCronTaskRunsForTests();
    }
  });

  describe("timed-out agent run cleanup", () => {
    const sessionId = "shared-main-session";
    const sessionKey = "agent:main:main";

    async function cleanupTimedOutCronRun(state: CronServiceFixture) {
      const job = await addAgentTurnJob(state, "shared session turn", "work");
      await getCronDeps(state).cleanupTimedOutAgentRun?.({
        job,
        timeoutMs: 600_000,
        execution: { jobId: job.id, sessionId, sessionKey, runId: "cron-run" },
      });
    }

    async function registerRun(runId: string, storePath?: string) {
      const registered = createDeferred<ReturnType<typeof createEmbeddedRunHandle>>();
      const release = createDeferred();
      const turn = withSessionTurn({ sessionKey, sessionId, storePath }, async (operation) => {
        const handle = createEmbeddedRunHandle({
          runId,
          abort: vi.fn(() => {
            detachActiveEmbeddedRun(sessionId, handle, sessionKey);
            release.resolve();
          }),
        });
        attachActiveEmbeddedRun(sessionId, handle, sessionKey, undefined, undefined, operation);
        registered.resolve(handle);
        await release.promise;
      });
      void turn.catch(registered.reject);
      return {
        handle: await registered.promise,
        async release() {
          release.resolve();
          await turn;
        },
      };
    }

    afterEach(() => {
      embeddedRunsTesting.resetActiveEmbeddedRuns();
    });

    it.each(["replacement-run", "cron-run"])(
      "cleans up only the owning cron run (%s)",
      async (runId) => {
        await withCronService(createCronConfig("server-cron-timeout-owner"), async (state) => {
          const registered = await registerRun(runId);
          const ownsSession = runId === "cron-run";
          try {
            await cleanupTimedOutCronRun(state);
            expect(registered.handle.abort).toHaveBeenCalledTimes(ownsSession ? 1 : 0);
            expect(isEmbeddedAgentRunHandleActive(sessionId)).toBe(!ownsSession);
            expect(mocks.retireMcp).toHaveBeenCalledTimes(ownsSession ? 1 : 0);
          } finally {
            if (!ownsSession) {
              detachActiveEmbeddedRun(sessionId, registered.handle, sessionKey);
            }
            await registered.release();
          }
        });
      },
    );

    it.each([
      ["the drain settles", false],
      ["forced cleanup fails", true],
    ])(
      "stops the timed-out run's commands but not a shared chat's when %s",
      async (_, drainFails) => {
        const cancel = vi.fn((id: string) => {
          const session = getSession(id);
          if (session) {
            markExited(session, null, "SIGTERM", "killed", "manual-cancel");
          }
        });
        mocks.supervisor.mockReturnValue({
          acquireScopeCleanup: vi.fn(() => async () => {}),
          spawn: vi.fn(),
          cancelScope: vi.fn(),
          cancel,
        });
        const runCommand = (id: string, scopeKey: string) => {
          const session = createProcessSessionFixture({ id, backgrounded: true });
          session.scopeKey = scopeKey;
          addSession(session);
          return session;
        };
        await withCronService(createCronConfig("server-cron-timeout-commands"), async (state) => {
          const job = await addAgentTurnJob(state, "timed-out writer", "work");
          const runSessionKey = `agent:main:cron:${job.id}:run:cron-session`;
          const timedOut = runCommand("timed-out-run-command", runSessionKey);
          const chat = runCommand("chat-command", sessionKey);
          try {
            const cleanup = getCronDeps(state).cleanupTimedOutAgentRun;
            await cleanup?.({
              job,
              timeoutMs: 600_000,
              execution: { jobId: job.id, sessionId, sessionKey, runId: "chat-run" },
            });
            const drainFailure = new Error("forced cleanup failed");
            const drain = createDeferred<never>();
            if (drainFails) {
              vi.mocked(abortAndDrainEmbeddedAgentRunByRunId).mockReturnValueOnce(drain.promise);
            }
            const timedOutCleanup = cleanup?.({
              job,
              timeoutMs: 600_000,
              execution: {
                jobId: job.id,
                sessionId: "cron-session",
                sessionKey: runSessionKey,
                runId: "cron-run",
              },
            });
            if (drainFails) {
              expect(cancel).toHaveBeenCalledExactlyOnceWith(timedOut.id, "manual-cancel");
              drain.reject(drainFailure);
              await expect(timedOutCleanup).rejects.toBe(drainFailure);
            } else {
              await timedOutCleanup;
            }

            expect(cancel).toHaveBeenCalledExactlyOnceWith(timedOut.id, "manual-cancel");
            expect(timedOut.exited).toBe(true);
            expect(chat.exited).toBe(false);
          } finally {
            resetProcessRegistryForTests();
          }
        });
      },
    );

    it("aborts only the timed-out cron run when physical stores share a session ID", async () => {
      await withCronService(
        createCronConfig("server-cron-timeout-physical-owner"),
        async (state) => {
          const original = await registerRun(
            "cron-run",
            path.join(os.tmpdir(), "server-cron-timeout-original", "sessions.json"),
          );
          const other = await registerRun(
            "other-run",
            path.join(os.tmpdir(), "server-cron-timeout-other", "sessions.json"),
          );
          try {
            await cleanupTimedOutCronRun(state);

            expect(original.handle.abort).toHaveBeenCalledOnce();
            expect(other.handle.abort).not.toHaveBeenCalled();
            expect(isEmbeddedAgentRunHandleActive(sessionId)).toBe(true);
          } finally {
            detachActiveEmbeddedRun(sessionId, original.handle, sessionKey);
            detachActiveEmbeddedRun(sessionId, other.handle, sessionKey);
            await Promise.all([original.release(), other.release()]);
          }
        },
      );
    });
  });

  it("backs off isolated cron setup timeout without gateway restart", async () => {
    vi.useFakeTimers();
    const runnerEntered = createDeferred();
    const runnerResult = createDeferred<{ status: "ok"; summary: string }>();
    const cfg = createCronConfig("server-cron-isolated-setup-timeout");
    const state = loadCronService(cfg);
    let runPromise: ReturnType<typeof state.cron.run> | undefined;
    try {
      const job = await addCronJob(
        state,
        "isolated setup timeout",
        { kind: "agentTurn", message: "work", timeoutSeconds: 120 },
        { schedule: { kind: "at", at: new Date(Date.now()).toISOString() } },
      );
      mocks.runAgent.mockImplementationOnce(async () => {
        runnerEntered.resolve();
        return await runnerResult.promise;
      });

      runPromise = state.cron.run(job.id, "force");
      await runnerEntered.promise;
      await vi.advanceTimersByTimeAsync(60_100);
      const runResult = await runPromise;

      expect(runResult).toEqual({ ok: true, ran: true });
      expect(mocks.restart).not.toHaveBeenCalled();
    } finally {
      state.cron.stop();
      runnerResult.resolve({ status: "ok", summary: "done" });
      await Promise.allSettled([runnerResult.promise, ...(runPromise ? [runPromise] : [])]);
      await vi.waitFor(() => expect(getSuspensionVisibleCronTaskRunCount()).toBe(0));
      vi.useRealTimers();
    }
  });

  it("forwards durable recurring wake changes through the finished cron_changed hook", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T12:00:00.000Z"));
    const clock = createGatewaySchedulerClock(Date.now());
    const cfg = createCronConfig("server-cron-hook-scheduled");
    const state = loadCronService(cfg, { scheduler: createTestGatewayScheduler(clock.clock) });
    const runtimeCfg = { ...cfg };
    mocks.config.mockReturnValue(runtimeCfg);
    try {
      const job = await addSystemEventJob(state, "scheduled-hook", "advance external wake", {
        agentId: "main",
        schedule: { kind: "every", everyMs: 60_000, anchorMs: Date.now() },
        sessionTarget: "main",
      });
      const dueAtMs = job.state.nextRunAtMs;
      if (dueAtMs === undefined) {
        throw new Error("expected recurring job to have a next run");
      }

      mocks.changed.mockClear();
      vi.setSystemTime(dueAtMs);
      clock.setTime(Date.now());
      expect(await state.cron.run(job.id, "due")).toEqual({ ok: true, ran: true });
      expect(state.cron.getJob(job.id)?.state.lastRunStatus).toBe("ok");

      const finishedCallIndex = mocks.changed.mock.calls.findIndex(([candidate]) => {
        return requireRecord(candidate, "cron_changed event").action === "finished";
      });
      expect(finishedCallIndex).toBeGreaterThanOrEqual(0);
      const event = callRecord(mocks.changed, finishedCallIndex);
      const persistedNextRunAtMs = state.cron.getJob(job.id)?.state.nextRunAtMs;
      expect(persistedNextRunAtMs).toBeGreaterThan(dueAtMs);
      expect(event).toMatchObject({
        action: "finished",
        jobId: job.id,
        nextRunAtMs: persistedNextRunAtMs,
        sessionTarget: "main",
        agentId: "main",
        job: { agentId: "main", state: { nextRunAtMs: persistedNextRunAtMs } },
      });
      const context = callRecord(mocks.changed, finishedCallIndex, 1);
      expect(context.config).toBe(runtimeCfg);
      expect(context.getCron).toBeTypeOf("function");
    } finally {
      state.cron.stop();
      vi.useRealTimers();
    }
  });

  it("keeps detached cron_changed hooks root-admitted until they settle", async () => {
    resetGatewayWorkAdmission();
    const deferred = createDeferred();
    mocks.changed.mockImplementationOnce(async () => await deferred.promise);
    const cfg = createCronConfig("server-cron-hook-admission");
    const state = loadCronService(cfg);

    try {
      await addSystemEventJob(state, "held hook", "hello", {
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "main",
      });
      await vi.waitFor(() => expect(mocks.changed).toHaveBeenCalledTimes(1));
      expect(getActiveGatewayRootWorkCount()).toBe(1);

      deferred.resolve();
      await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
    } finally {
      deferred.resolve();
      state.cron.stop();
      resetGatewayWorkAdmission();
    }
  });

  it.each([
    { exitCode: 0, stderr: "", status: "ok" },
    { exitCode: 0, stderr: "boom", status: "ok" },
    { exitCode: 1, stderr: "", status: "error" },
    { exitCode: 1, stderr: "boom", status: "error" },
  ])(
    "posts at most a failure alert for command output NO_REPLY (exit $exitCode, stderr '$stderr')",
    async ({ exitCode, stderr, status }) => {
      const cfg = createCronConfig("server-cron-command-no-reply");
      await withCronService(cfg, async (state) => {
        const job = await addCommandJob(
          state,
          "silent-command",
          `process.stderr.write(${JSON.stringify(stderr)}, () => {
            process.stdout.write('NO_REPLY\\n', () => process.exit(${exitCode}));
          })`,
          {
            deleteAfterRun: false,
            delivery: { mode: "announce", channel: "telegram", to: "123" },
          },
        );

        await state.cron.run(job.id, "force");

        expect(state.cron.getJob(job.id)?.state).toMatchObject({
          lastRunStatus: status,
          lastDeliveryStatus: "not-delivered",
          deliverySuppressionReason: "silent",
        });
        if (status === "ok") {
          expect(mocks.announce).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() => expect(mocks.announce).toHaveBeenCalledOnce());
          const alert = JSON.stringify(callRecord(mocks.announce).payload);
          expect(alert).toContain("silent-command");
          expect(alert).toContain("failed");
          expect(alert).not.toContain("NO_REPLY");
        }
        expect(mocks.changed.mock.calls.map(([event]) => event)).toContainEqual(
          expect.objectContaining({
            jobId: job.id,
            action: "finished",
            ...(stderr ? { summary: `stdout:\nNO_REPLY\n\nstderr:\n${stderr}` } : {}),
          }),
        );
      });
    },
  );
  it("posts command output no_reply with its stderr", async () => {
    const cfg = createCronConfig("server-cron-command-lowercase-no-reply");
    await withCronService(cfg, async (state) => {
      const job = await addCommandJob(
        state,
        "lowercase-command",
        "process.stderr.write('boom', () => process.stdout.write('no_reply\\n'))",
        {
          deleteAfterRun: false,
          delivery: { mode: "announce", channel: "telegram", to: "123" },
        },
      );

      await state.cron.run(job.id, "force");

      expect(mocks.announce).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          payload: [{ text: "stdout:\nno_reply\n\nstderr:\nboom" }],
        }),
      );
    });
  });

  registerGatewayCronCompletionTests({
    createCronConfig,
    createCronService,
    getCronDeps,
    loadConfigMock: mocks.config,
    sendCronAnnouncePayloadStrictMock: mocks.announce,
    cronScriptExecutorMock: mocks.script,
  });

  it.each([
    ["no_visible_result", false, "command", "default"],
    ["no_visible_payload", false, "script", "required"],
    ["cancelled_by_message_sending_hook", false, "command", "optional"],
    ["adapter_returned_no_identity", true, "command", "default"],
    ["adapter_returned_no_identity", true, "script", "required"],
    ["adapter_returned_no_identity", true, "script", "optional"],
  ] as const)(
    "records %s suppression (recipientReached=%s, payload=%s, policy=%s) without retry",
    async (reason, recipientReached, payloadKind, policy) => {
      const cfg = createTriggerConfig(`cron-${payloadKind}-${reason}-${policy}`);

      mockScriptResult("scheduled result");
      mocks.announce.mockImplementationOnce(async (...args: unknown[]) => {
        const attempt = requireRecord(args[0], "suppressed cron announcement");
        if (typeof attempt.onDeliveryState === "function") {
          attempt.onDeliveryState(recipientReached ? "unknown" : "not-delivered");
        }
        return {
          status: "suppressed",
          reason,
          results: [],
          receipt: { platformMessageIds: [], parts: [], sentAt: 0 },
        };
      });

      await withCronService(cfg, async (state) => {
        const job = await addCronJob(
          state,
          `${payloadKind} ${reason} ${policy}`,
          payloadKind === "command"
            ? {
                kind: "command" as const,
                argv: [process.execPath, "-e", "process.stdout.write('scheduled result')"],
              }
            : { kind: "script" as const, script: "return { notify: 'scheduled result' }" },
          {
            deleteAfterRun: true,
            delivery: {
              mode: "announce",
              channel: "telegram",
              to: "123",
              ...(policy === "default" ? {} : { bestEffort: policy === "optional" }),
            },
          },
        );

        await state.cron.run(job.id, "force");

        expect(mocks.announce).toHaveBeenCalledOnce();
        const expectedDeliveryStatus = recipientReached ? "unknown" : "not-delivered";
        const required = policy !== "optional";
        const deliveryError = `cron delivery ${recipientReached ? "outcome is unknown" : "was suppressed"}: ${reason}`;
        const updated = state.cron.getJob(job.id);
        if (required) {
          expect(updated?.state).toMatchObject({
            lastDeliveryStatus: expectedDeliveryStatus,
            lastDeliveryError: deliveryError,
          });
        } else {
          expect(updated).toBeUndefined();
        }
        const finished = finishedEvent(job.id);
        expect(finished).toMatchObject({
          status: "ok",
          completionStatus: required ? (recipientReached ? "unknown" : "failed") : "succeeded",
          deliveryStatus: expectedDeliveryStatus,
          deliveryError,
        });
        if (recipientReached) {
          expect(finished).not.toHaveProperty("delivered");
        } else {
          expect(finished).toHaveProperty("delivered", false);
        }
      });
    },
  );

  it("never resends accepted script output after a wrapped partial-delivery failure", async () => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "1");
    const cfg = createTriggerConfig("server-cron-script-wrapped-partial");
    mocks.config.mockReturnValue(cfg);
    mockScriptResult("scheduled result");
    const rejectedChunk = new PlatformMessageNotDispatchedError(
      "second chunk was never dispatched",
      {
        cause: Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ECONNREFUSED",
          syscall: "connect",
        }),
      },
    );
    const deliveryError = new OutboundDeliveryError("delivery failed after the first chunk", {
      cause: rejectedChunk,
      results: [{ channel: "telegram", messageId: "already-delivered" }],
      stage: "platform_send",
    });
    mocks.announce.mockImplementationOnce(async (...args: unknown[]) => {
      const attempt = requireRecord(args[0], "partial cron announcement");
      if (typeof attempt.onDeliveryState === "function") {
        attempt.onDeliveryState("unknown");
      }
      throw deliveryError;
    });

    const state = createCronService(cfg);
    try {
      const job = await addScriptJob(
        state,
        "script partial announcement",
        "return { notify: 'scheduled result' }",
        {
          deleteAfterRun: false,
          delivery: { mode: "announce", channel: "telegram", to: "123" },
        },
      );

      await state.cron.run(job.id, "force");

      expect(mocks.announce).toHaveBeenCalledOnce();
      expect(state.cron.getJob(job.id)?.state.lastDeliveryStatus).toBe("unknown");
    } finally {
      state.cron.stop();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    {
      name: "permanent typed rejection",
      error: new PlatformMessageNotDispatchedError("platform rejected this message", {
        cause: new Error("invalid payload"),
        retryable: false,
      }),
    },
    {
      name: "ambiguous transport failure",
      error: Object.assign(new Error("read ECONNRESET after sending"), { code: "ECONNRESET" }),
    },
  ])("does not duplicate a command announcement after $name", async ({ error }) => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "1");
    const cfg = createCronConfig("server-cron-command-no-unsafe-retry");
    mocks.config.mockReturnValue(cfg);
    mocks.announce.mockRejectedValueOnce(error);

    const state = createCronService(cfg);
    try {
      const job = await addCommandJob(
        state,
        "command no unsafe retry",
        "process.stdout.write('scheduled result')",
        {
          deleteAfterRun: false,
          delivery: { mode: "announce", channel: "telegram", to: "123" },
        },
      );

      await state.cron.run(job.id, "force");

      expect(mocks.announce).toHaveBeenCalledOnce();
      expect(state.cron.getJob(job.id)?.state).toMatchObject({
        lastRunStatus: "ok",
        lastDeliveryStatus: "not-delivered",
        lastDeliveryError: expect.stringContaining(error.message),
      });
    } finally {
      state.cron.stop();
      vi.unstubAllEnvs();
    }
  });

  it("does not retry or alert after an operator cancels command output delivery", async () => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "1");
    let deliverySignal: AbortSignal | undefined;
    mocks.announce.mockImplementationOnce(async (request) => {
      deliverySignal = request.abortSignal;
      expect(abortActiveCronTaskRuns("Cancelled by operator.")).toBe(1);
      throw new PlatformMessageNotDispatchedError("platform unavailable before dispatch", {
        cause: new Error("connect ECONNREFUSED"),
      });
    });

    try {
      await withCronService(createCronConfig("cron-cancelled-retry"), async (state) => {
        const job = await addCommandJob(state, "cancelled", "console.log('scheduled result')", {
          deleteAfterRun: false,
          delivery: { mode: "announce", channel: "telegram", to: "123" },
        });
        await state.cron.run(job.id, "force");

        expect(mocks.announce).toHaveBeenCalledOnce();
        const completion = mocks.announce.mock.calls[0]?.[0];
        expect(completion?.completion).toBeDefined();
        expect(completion?.payload).toEqual([
          expect.objectContaining({ text: "scheduled result" }),
        ]);
        expect(deliverySignal?.aborted).toBe(true);
        await vi.waitFor(() =>
          expect(state.cron.getJob(job.id)?.state.lastRunStatus).toBe("error"),
        );
        const stored = state.cron.getJob(job.id);
        expect(stored).toMatchObject({
          enabled: false,
          state: { lastRunStatus: "error", lastError: "Cancelled by operator." },
        });
        expect(stored?.state.autoDisabled).toBeUndefined();
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps command execution errors on backoff when announce delivery also fails", async () => {
    const cfg = createCronConfig("server-cron-command-execution-failure");

    const deliveryError = "Channel is required (no configured channels detected)";
    mocks.announce.mockRejectedValueOnce(new Error(deliveryError));

    const clock = createGatewaySchedulerClock(Date.now());
    await withCronService(
      cfg,
      async (state) => {
        const job = await addCommandJob(
          state,
          "failed-headless-command",
          "process.stderr.write('failed'); process.exit(7)",
          {
            deleteAfterRun: false,
            schedule: { kind: "every", everyMs: 20_000, anchorMs: Date.now() },
          },
        );

        const dueAtMs = job.state.nextRunAtMs;
        expect(dueAtMs).toBeTypeOf("number");
        clock.setTime(dueAtMs ?? 0);
        await expect(state.cron.run(job.id, "due")).resolves.toEqual({ ok: true, ran: true });

        const updated = state.cron.getJob(job.id);
        expect(updated?.state).toMatchObject({
          lastRunStatus: "error",
          lastError: "command exited with code 7",
          consecutiveErrors: 1,
          lastDeliveryStatus: "not-delivered",
          lastDeliveryError: deliveryError,
        });
        expect(updated?.state.nextRunAtMs).toBeGreaterThanOrEqual(
          (updated?.updatedAtMs ?? 0) + 30_000,
        );
      },
      { scheduler: createTestGatewayScheduler(clock.clock) },
    );
  });

  it("retains a one-shot command without changing execution status when required delivery fails", async () => {
    const cfg = createCronConfig("server-cron-command-required-delivery-failure");

    const deliveryError = "network unavailable while delivering command output";
    mocks.announce.mockRejectedValueOnce(new Error(deliveryError));

    await withCronService(cfg, async (state) => {
      const job = await addCommandJob(
        state,
        "successful-command-required-delivery",
        "process.stdout.write('ok')",
        { deleteAfterRun: true, delivery: { mode: "announce", bestEffort: false } },
      );

      await state.cron.run(job.id, "force");

      const updated = state.cron.getJob(job.id);
      expect(updated).toMatchObject({
        enabled: false,
        state: {
          lastRunStatus: "ok",
          consecutiveErrors: 0,
          lastDeliveryStatus: "not-delivered",
          lastDeliveryError: deliveryError,
        },
      });
      expect(updated?.state.lastError).toBeUndefined();
      expect(updated?.state.nextRunAtMs).toBeUndefined();
      expect(finishedEvent(job.id)).toMatchObject({ status: "ok", completionStatus: "failed" });
    });
  });

  it.each([
    { notify: "queue changed", expected: "queue changed" },
    { notify: "NO_REPLY", expected: undefined },
  ])(
    "prepares isolated script notify $notify before announcement",
    async ({ notify, expected }) => {
      const cfg = createTriggerConfig("server-cron-script-announce");
      cfg.gateway = {
        publicOrigin: "https://gateway.example",
        controlUi: { basePath: "/control" },
      };

      mocks.script.mockResolvedValueOnce({
        kind: "completed",
        notify,
        stateChanged: false,
      });

      await withCronService(cfg, async (state) => {
        const job = await addScriptJob(
          state,
          "script-announce",
          "return { notify: 'queue changed' }",
          {
            deleteAfterRun: false,
            delivery: { mode: "announce", channel: "telegram", to: "123", threadId: 456 },
          },
        );

        await state.cron.run(job.id, "force");

        if (expected === undefined) {
          expect(mocks.announce).not.toHaveBeenCalled();
          expect(state.cron.getJob(job.id)?.state.deliverySuppressionReason).toBe("silent");
        } else {
          expect(mocks.announce).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              jobId: job.id,
              payload: [{ text: expected }],
              inspectionUrl: `https://gateway.example/control/automations?job=${job.id}&run=cron%3A${job.id}%3A${state.cron.getJob(job.id)?.state.lastRunAtMs}`,
              target: expect.objectContaining({ threadId: 456 }),
            }),
          );
          expect(state.cron.getJob(job.id)?.state.deliverySuppressionReason).toBeUndefined();
        }
        expect(state.cron.getJob(job.id)?.state.lastRunStatus).toBe("ok");
      });
    },
  );

  it("keeps script failure detail transient while preserving structured error payloads", async () => {
    const cfg = createTriggerConfig("server-cron-script-failure-detail");

    const rawError =
      "TOKEN=opaque-secret /private/script.sh https://internal.example.test/run provider-body Error: stack";
    mocks.script.mockResolvedValueOnce({
      kind: "error",
      code: "internal_error",
      error: rawError,
    });
    mocks.fetch.mockResolvedValueOnce({
      response: new Response(null, { status: 204 }),
      finalUrl: "https://example.invalid/cron",
      release: vi.fn(async () => {}),
    });
    const broadcast = vi.fn();
    await withCronService(
      cfg,
      async (state) => {
        const job = await addScriptJob(state, "script failure detail", "return invalid", {
          deleteAfterRun: false,
          failureAlert: { after: 1 },
          delivery: {
            mode: "announce",
            channel: "telegram",
            to: "123",
            completionDestination: {
              mode: "webhook",
              to: "https://example.invalid/cron-finished",
            },
            failureDestination: { mode: "announce", channel: "telegram", to: "456" },
          },
        });
        broadcast.mockClear();
        mocks.changed.mockClear();

        await state.cron.run(job.id, "force");
        await vi.waitFor(() => expect(mocks.announce).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());

        const announceRequest = callRecord(mocks.announce);
        const announce = requireRecord(announceRequest.payload, "script failure announce");
        expect(announce.text).toContain(
          'Automation "script failure detail" failed\nCause: automation script failed internally',
        );
        expect(announce.text).not.toContain(rawError);

        const broadcastEvent = broadcast.mock.calls
          .filter(([name]) => name === "cron")
          .map(([, event]) => requireRecord(event, "cron broadcast event"))
          .find((event) => event.action === "finished" && event.jobId === job.id);
        expect(broadcastEvent).not.toHaveProperty("failureNotificationDetail");
        expect(JSON.stringify(broadcastEvent)).not.toContain("failureNotificationDetail");

        const hookEvent = finishedEvent(job.id);
        expect(hookEvent).not.toHaveProperty("failureNotificationDetail");
        expect(JSON.stringify(hookEvent)).not.toContain("failureNotificationDetail");

        const webhookRequest = callRecord(mocks.fetch);
        const webhookBody = JSON.parse(
          String(requireRecord(webhookRequest.init, "script failure webhook init").body),
        ) as Record<string, unknown>;
        expect(webhookBody.error).toContain(rawError);
        expect(webhookBody).not.toHaveProperty("failureNotificationDetail");
      },
      { broadcast },
    );
  });

  it.each([
    {
      name: "default required",
      bestEffort: undefined,
      retained: true,
      completion: "failed",
    },
    { name: "explicit required", bestEffort: false, retained: true, completion: "failed" },
    { name: "explicit best-effort", bestEffort: true, retained: false, completion: "succeeded" },
  ])(
    "keeps script execution successful after $name announce failure",
    async ({ name, bestEffort, retained, completion }) => {
      const cfg = createTriggerConfig(`server-cron-script-${name}`);

      mockScriptResult("queue changed");
      mocks.announce.mockRejectedValueOnce(new Error("delivery rejected"));

      await withCronService(cfg, async (state) => {
        const job = await addScriptJob(
          state,
          `script ${name}`,
          "return { notify: 'queue changed' }",
          {
            deleteAfterRun: true,
            delivery: {
              mode: "announce",
              channel: "telegram",
              to: "123",
              ...(bestEffort === undefined ? {} : { bestEffort }),
            },
          },
        );

        await state.cron.run(job.id, "force");

        const updated = state.cron.getJob(job.id);
        expect(Boolean(updated)).toBe(retained);
        if (updated) {
          expect(updated).toMatchObject({
            enabled: false,
            state: {
              lastRunStatus: "ok",
              lastDeliveryStatus: "not-delivered",
              consecutiveErrors: 0,
            },
          });
          expect(updated.state.lastError).toBeUndefined();
        }
        expect(finishedEvent(job.id)).toMatchObject({ status: "ok", completionStatus: completion });
      });
    },
  );

  it("settles an empty script announcement and removes its one-shot job", async () => {
    const cfg = createTriggerConfig("server-cron-script-notify");
    mockScriptResult(undefined);
    await withCronService(cfg, async (state) => {
      const job = await addScriptJob(state, "script-notify", "return {}", {
        deleteAfterRun: true,
        delivery: { mode: "announce", channel: "telegram", to: "123" },
      });
      await state.cron.run(job.id, "force");
      expect(mocks.announce).not.toHaveBeenCalled();
      expect(state.cron.getJob(job.id)).toBeUndefined();
      expect(mocks.changed.mock.calls.map(([event]) => event)).toContainEqual(
        expect.objectContaining({
          jobId: job.id,
          action: "finished",
          status: "ok",
          completionStatus: "succeeded",
          deliveryStatus: "not-delivered",
          delivered: false,
          deliverySuppressionReason: "empty",
        }),
      );
    });
  });

  it.each([
    {
      destination: "hook",
      source:
        "process.stdout.write('Visit www.example.com/device and enter code 123456; Log in with token=opaque-secret-value\\n')",
      redacted: ["[redacted-url]", "[redacted-code]", "token=***"],
      privateText: ["www.example.com/device", "123456", "opaque-secret-value"],
    },
    {
      destination: "announce",
      source:
        "process.stdout.write('Visit https://private.example/device and log in with token=opaque-secret-value\\n')",
      redacted: ["token=***", "[redacted-url]"],
      privateText: ["opaque-secret-value", "https://private.example/device"],
    },
  ])(
    "redacts command output for $destination delivery",
    async ({ destination, source, redacted, privateText }) => {
      const cfg = createCronConfig("server-cron-command-redaction");
      if (destination === "announce") {
        cfg.gateway = {
          publicOrigin: "https://gateway.example",
          controlUi: { basePath: "/control" },
        };
      }
      await withCronService(cfg, async (state) => {
        const job = await addCommandJob(state, "redacted-command", source, {
          deleteAfterRun: false,
          ...(destination === "announce"
            ? { delivery: { mode: "announce", channel: "telegram", to: "123" } }
            : {}),
        });
        if (destination === "hook") {
          mocks.changed.mockClear();
        }
        await state.cron.run(job.id, "force");
        let text: unknown;
        if (destination === "hook") {
          text = finishedEvent()?.summary;
        } else {
          const announce = callRecord(mocks.announce);
          expect(announce.payload).toHaveLength(1);
          text = requireRecord(
            Array.isArray(announce.payload) ? announce.payload[0] : undefined,
            "cron reply",
          ).text;
          expect(announce.inspectionUrl).toBe(
            `https://gateway.example/control/automations?job=${job.id}&run=cron%3A${job.id}%3A${state.cron.getJob(job.id)?.state.lastRunAtMs}`,
          );
          expect(state.cron.getJob(job.id)?.state).toMatchObject({
            lastRunStatus: "ok",
            lastDeliveryStatus: "delivered",
          });
        }
        for (const expected of redacted) {
          expect(text).toContain(expected);
        }
        for (const secret of privateText) {
          expect(text).not.toContain(secret);
        }
      });
    },
  );

  it("routes relative cron wake session keys to the configured default agent", async () => {
    const cfg = createCronConfig("server-cron-relative-default");
    cfg.agents = { entries: { primary: { model: "test/primary" } } };
    await withCronService(cfg, async (state) => {
      const cronDeps = getCronDeps(state);

      cronDeps?.enqueueSystemEvent?.("hello", {
        sessionKey: "discord:channel:ops",
        contextKey: "cron:test",
      });

      expect(lastCallRecord(mocks.enqueue, 1)).toMatchObject({
        contextKey: "cron:test",
        sessionKey: "agent:primary:discord:channel:ops",
      });
    });
  });

  it("rejects unknown agent-prefixed keys instead of rebinding them to the default agent", async () => {
    const cfg = createCronConfig("server-cron-unknown-agent");
    cfg.agents = { entries: { primary: { model: "test/primary" }, ops: { model: "test/ops" } } };
    await withCronService(cfg, async (state) => {
      const cronDeps = getCronDeps(state);

      expect(() =>
        cronDeps?.enqueueSystemEvent?.("hello", { sessionKey: "agent:ghost:discord:channel:ops" }),
      ).toThrow("cron job agent is unavailable: ghost");
      expect(mocks.enqueue).not.toHaveBeenCalled();
    });
  });

  it.each<
    [
      string,
      NonNullable<OpenClawConfig["cron"]>["webhookSsrfPolicy"],
      0 | 1,
      "not-delivered" | "delivered",
    ]
  >([
    ["blocks loopback by default", undefined, 0, "not-delivered"],
    ["allows private-network opt-in", { dangerouslyAllowPrivateNetwork: true }, 1, "delivered"],
    ["allows configured loopback hostnames", { allowedHostnames: ["127.0.0.1"] }, 1, "delivered"],
  ])("%s", async (_name, ssrfPolicy, expectedRequests, expectedDeliveryStatus) => {
    const receivedMethods: string[] = [];
    const server = createServer((req, res) => {
      receivedMethods.push(req.method ?? "");
      req.resume();
      res.writeHead(204).end();
    });
    const origin = await listenLoopback(server);

    const cfg = createCronConfig(`server-cron-ssrf-${expectedDeliveryStatus}`);
    if (ssrfPolicy) {
      cfg.cron = { ...cfg.cron, webhookSsrfPolicy: ssrfPolicy };
    }
    mocks.config.mockReturnValue(cfg);
    const actualFetchGuard = await vi.importActual<typeof import("../infra/net/fetch-guard.js")>(
      "../infra/net/fetch-guard.js",
    );
    mocks.fetch.mockImplementationOnce(actualFetchGuard.fetchWithSsrFGuard);
    mocks.runSession.mockResolvedValueOnce({ status: "ok", summary: "Webhook fixture result" });

    const state = createCronService(cfg);
    try {
      const job = await addSystemEventJob(state, "ssrf-webhook-blocked", "hello", {
        deleteAfterRun: false,
        sessionTarget: "main",
        delivery: {
          mode: "webhook",
          to: `${origin}/cron-finished`,
        },
      });

      await state.cron.run(job.id, "force");

      expect(mocks.fetch).toHaveBeenCalledOnce();
      expect(receivedMethods).toEqual(Array.from({ length: expectedRequests }, () => "POST"));
      const updatedState = state.cron.getJob(job.id)?.state;
      expect(updatedState).toMatchObject({
        lastRunStatus: "ok",
        lastDelivered: expectedRequests === 1,
        lastDeliveryStatus: expectedDeliveryStatus,
      });
      if (expectedRequests === 0) {
        expect(updatedState?.lastDeliveryError).toMatch(/blocked.*private|private.*blocked/i);
      } else {
        expect(updatedState?.lastDeliveryError).toBeUndefined();
      }
    } finally {
      state.cron.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it.each([false, true])("handles roster commit failure (uncertain=%s)", async (uncertain) => {
    const tmpDir = path.join(os.tmpdir(), `server-cron-agent-delete-${Date.now()}`);
    const cfg = {
      cron: { store: path.join(tmpDir, "cron.json") },
      agents: {
        ...(uncertain ? {} : { defaults: { workspace: path.join(tmpDir, "workspace") } }),
        entries: { main: {}, yinze: {}, other: {} },
      },
    } as OpenClawConfig;
    await withCronService(cfg, async (state) => {
      const removedNames = uncertain ? ["deleted"] : ["deleted-one", "deleted-two"];
      for (const name of [...removedNames, "kept"]) {
        await addAgentTurnJob(state, name, name, {
          schedule: { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
          agentId: name === "kept" ? "other" : "yinze",
        });
      }
      const error = uncertain
        ? new AgentDeletionCommitUncertainError(new Error("config outcome unknown"))
        : new Error("config commit failed");
      await expect(
        state.cron.removeAgentJobsTransactional("yinze", async () => {
          throw error;
        }),
      ).rejects.toThrow(error.message);
      const names = async () =>
        (await state.cron.list({ includeDisabled: true })).map((job) => job.name);
      if (!uncertain) {
        expect(await names()).toEqual(expect.arrayContaining([...removedNames, "kept"]));
        await state.cron.removeAgentJobsTransactional("yinze", async () => "committed");
      }
      expect(await names()).toEqual(["kept"]);
    });
  });

  it("keeps agent-less jobs owned by the current runtime default", async () => {
    const tmpDir = path.join(os.tmpdir(), `server-cron-default-change-${Date.now()}`);
    const startupCfg = {
      cron: { store: path.join(tmpDir, "cron.json") },
      agents: { entries: { yinze: {} } },
    } as OpenClawConfig;
    const runtimeCfg = {
      ...startupCfg,
      agents: { entries: { other: {} } },
    } as OpenClawConfig;
    await withCronService(startupCfg, async (state) => {
      await addAgentTurnJob(state, "follows-runtime-default", "keep", {
        schedule: { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
      });
      mocks.config.mockReturnValue(runtimeCfg);

      await state.cron.removeAgentJobsTransactional("yinze", async () => {});
      await expect(
        state.cron.add({
          name: "new-runtime-default",
          enabled: true,
          schedule: { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
          sessionTarget: "isolated",
          wakeMode: "next-heartbeat",
          payload: { kind: "agentTurn", message: "keep too" },
        }),
      ).resolves.toBeDefined();
      expect((await state.cron.list({ includeDisabled: true })).map((job) => job.name)).toEqual([
        "follows-runtime-default",
        "new-runtime-default",
      ]);
    });
  });

  it("rejects an agent job queued while that agent is removed from the roster", async () => {
    const tmpDir = path.join(os.tmpdir(), `server-cron-agent-delete-race-${Date.now()}`);
    const cfg = {
      cron: { store: path.join(tmpDir, "cron.json") },
      agents: {
        defaults: { workspace: path.join(tmpDir, "workspace") },
        entries: { main: {}, yinze: {} },
      },
    } as OpenClawConfig;
    const deletedCfg = {
      ...cfg,
      agents: { ...cfg.agents, entries: { main: {} } },
    } as OpenClawConfig;
    const state = loadCronService(cfg);
    const commitStartedGate = createEnteredGate();
    try {
      await addAgentTurnJob(state, "old-job", "old", {
        schedule: { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
        agentId: "yinze",
      });
      const retained = await addAgentTurnJob(state, "retained-job", "retained", {
        schedule: { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
        agentId: "main",
      });
      const removal = state.cron.removeAgentJobsTransactional("yinze", commitStartedGate.wait);
      await commitStartedGate.entered;
      mocks.config.mockReturnValue(deletedCfg);
      const lateAdd = addAgentTurnJob(state, "late-job", "late", {
        schedule: { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
        agentId: "yinze",
      });
      const lateUpdate = state.cron.update(retained.id, { agentId: "yinze" });
      commitStartedGate.release();

      await removal;
      await expect(lateAdd).rejects.toThrow("cron job agent is unavailable: yinze");
      await expect(lateUpdate).rejects.toThrow("cron job agent is unavailable: yinze");
      expect((await state.cron.list({ includeDisabled: true })).map((job) => job.name)).toEqual([
        "retained-job",
      ]);
    } finally {
      commitStartedGate.release();
      state.cron.stop();
    }
  });

  registerGatewayCronPublicationTests({
    createCronConfig,
    withCronService,
    addAgentTurnJob,
    getCronDeps,
  });

  registerGatewayCronContextTests({
    createCronConfig,
    createMultiAgentConfig,
    withCronService,
    finishedEvent,
    legacyEventMocks: mocks,
    createCronService,
    getCronState,
    addAgentTurnJob,
    addSystemEventJob,
    loadConfigMock: mocks.config,
    runCronIsolatedAgentTurnMock: mocks.runAgent,
    runCronSessionTurnMock: mocks.runSession,
    enqueueSessionEventMock: mocks.sessionEvent,
  });

  registerGatewayCronQueueTests({
    createCronConfig,
    loadCronService,
    withCronService,
    getCronState,
    addAgentTurnJob,
    loadConfigMock: mocks.config,
    runCronIsolatedAgentTurnMock: mocks.runAgent,
    expectIsolatedRunFields,
  });

  it("does not skip due cron-expression siblings after an execution failure", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-08-13T18:15:00.000Z");
    vi.setSystemTime(now);
    const clock = createGatewaySchedulerClock(now);
    const cfg = createCronConfig("server-cron-batch-sibling-failure");
    const state = loadCronService(cfg, { scheduler: createTestGatewayScheduler(clock.clock) });
    try {
      await state.cron.start();
      const jobIds: string[] = [];
      for (const name of ["batch-job-a", "batch-job-b", "batch-job-c"]) {
        const job = await addAgentTurnJob(state, name, `run ${name}`, {
          agentId: "main",
          delivery: { mode: "none" },
          schedule: { kind: "cron", expr: "* * * * *", staggerMs: 0 },
        });
        jobIds.push(job.id);
      }
      mocks.runAgent.mockImplementationOnce(async () => {
        throw new Error("first sibling execution failure");
      });
      vi.setSystemTime(now + 60_000);
      clock.setTime(Date.now());
      await onCronTimer(getCronState(state));
      expect(mocks.runAgent).toHaveBeenCalledTimes(3);
      const attemptedIds = mocks.runAgent.mock.calls.map(
        (_, index) =>
          requireRecord(callRecord(mocks.runAgent, index).job, "scheduled sibling job").id,
      );
      expect(new Set(attemptedIds)).toEqual(new Set(jobIds));
    } finally {
      state.cron.stop();
      vi.useRealTimers();
    }
  });

  it("forwards confirmed cronNotification facts without restart bookkeeping or raw output", async () => {
    const broadcasts: Array<{ event: string; payload: unknown; opts: unknown }> = [];
    const cfg = createCronConfig("server-cron-notification-facts");
    await withCronService(
      cfg,
      async (state) => {
        await state.cron.start();
        const deliveredJob = await addAgentTurnJob(state, "daily-briefing", "briefing", {
          agentId: "main",
          deleteAfterRun: false,
          delivery: { mode: "none" },
        });
        mocks.runAgent.mockResolvedValueOnce({
          status: "ok",
          summary: "Daily briefing ready.",
          delivered: true,
          hasFinalOutput: true,
          delivery: {
            resolved: {
              channel: "telegram",
              accountId: "default",
              to: "42",
              threadId: 77,
              source: "explicit",
              ok: true,
            },
            receipts: [
              {
                channel: "telegram",
                accountId: "default",
                to: "42",
                threadId: 77,
                messageId: "msg-1",
              },
            ],
          },
        });
        await state.cron.run(deliveredJob.id, "force");

        const unconfirmedResolved = await addAgentTurnJob(state, "unconfirmed-route", "briefing", {
          agentId: "main",
          deleteAfterRun: false,
          delivery: { mode: "none" },
        });
        mocks.runAgent.mockResolvedValueOnce({
          status: "ok",
          summary: "Internal-only digest.",
          delivered: false,
          hasFinalOutput: true,
          delivery: {
            resolved: {
              channel: "telegram",
              accountId: "default",
              to: "42",
              source: "explicit",
              ok: true,
            },
          },
        });
        await state.cron.run(unconfirmedResolved.id, "force");

        const commandJob = await addCommandJob(
          state,
          "secret-command",
          'console.log("API_KEY=sk-proj-secretcommandoutput1234567890")',
          {
            deleteAfterRun: false,
            delivery: { mode: "none" },
          },
        );
        await state.cron.run(commandJob.id, "force");

        const heartbeatCommandJob = await addCommandJob(
          state,
          "heartbeat-command",
          'console.log("HEARTBEAT_OK")',
          {
            agentId: "main",
            deleteAfterRun: false,
            delivery: { mode: "none" },
          },
        );
        await state.cron.run(heartbeatCommandJob.id, "force");

        const silentCommandJob = await addCommandJob(
          state,
          "silent-command",
          'console.log("NO_REPLY")',
          {
            agentId: "main",
            deleteAfterRun: false,
            delivery: { mode: "none" },
          },
        );
        await state.cron.run(silentCommandJob.id, "force");

        const scratchSkipped = await addAgentTurnJob(state, "empty-scratch", "check", {
          agentId: "main",
          deleteAfterRun: false,
          delivery: { mode: "none" },
        });
        mocks.runAgent.mockResolvedValueOnce({
          status: "ok",
          summary: "Automation scratch is explicitly empty",
          executionStarted: false,
          delivered: false,
          deliveryAttempted: false,
          deliverySuppressionReason: "empty",
        });
        await state.cron.run(scratchSkipped.id, "force");

        const oneShotJob = await addAgentTurnJob(state, "one-shot-reminder", "remind", {
          agentId: "main",
          deleteAfterRun: true,
          delivery: { mode: "none" },
        });
        mocks.runAgent.mockResolvedValueOnce({
          status: "ok",
          summary: "Reminder delivered.",
          delivered: false,
          hasFinalOutput: true,
        });
        await state.cron.run(oneShotJob.id, "force");

        const systemEventJob = await addSystemEventJob(state, "main-system-event", "ping", {
          sessionTarget: "main",
          deleteAfterRun: false,
        });
        mocks.runSession.mockResolvedValueOnce({
          status: "ok",
          summary: "Main session reply delivered to DM.",
          executionStarted: true,
          delivered: true,
          hasFinalOutput: true,
          finalDeliveredRoutes: [{ channel: "telegram", accountId: "default", to: "42" }],
        });
        await state.cron.run(systemEventJob.id, "force");

        const failedKeylessCommand = await addCommandJob(
          state,
          "failed-keyless-command",
          "process.exit(1)",
          {
            deleteAfterRun: false,
            delivery: { mode: "none" },
          },
        );
        await state.cron.run(failedKeylessCommand.id, "force");

        const childAdoptedJob = await addAgentTurnJob(state, "silent-parent-child", "spawn", {
          agentId: "main",
          deleteAfterRun: false,
          delivery: { mode: "announce", channel: "slack", accountId: "work", to: "U1" },
        });
        mocks.runAgent.mockResolvedValueOnce({
          status: "ok",
          summary: "QA-SUBAGENT-DIRECT-FALLBACK-OK",
          replyDisposition: "silent",
          delivered: true,
          hasFinalOutput: true,
          delivery: {
            intended: { channel: "slack", accountId: "work", to: "U1", source: "explicit" },
            resolved: {
              ok: true,
              channel: "slack",
              accountId: "work",
              to: "U1",
              source: "explicit",
            },
            receipts: [{ channel: "slack", accountId: "work", to: "U1", messageId: "sl-child-1" }],
            fallbackUsed: true,
            delivered: true,
          },
        });
        await state.cron.run(childAdoptedJob.id, "force");

        const progressOnlyDeliveredJob = await addAgentTurnJob(
          state,
          "progress-only-delivered",
          "check",
          {
            agentId: "main",
            deleteAfterRun: false,
            delivery: { mode: "none" },
          },
        );
        mocks.runAgent.mockResolvedValueOnce({
          status: "ok",
          replyDisposition: "silent",
          delivered: true,
          hasFinalOutput: false,
          delivery: {
            intended: { channel: "last", to: null, source: "last" },
            messageToolSentTo: [{ channel: "telegram", accountId: "default", to: "42" }],
            fallbackUsed: false,
            delivered: true,
          },
          finalMessageToolSentTo: [],
        });
        await state.cron.run(progressOnlyDeliveredJob.id, "force");

        const missingFinalOutputFact = await addAgentTurnJob(
          state,
          "missing-final-output-fact",
          "check",
          {
            agentId: "main",
            deleteAfterRun: false,
            delivery: { mode: "none" },
          },
        );
        mocks.runAgent.mockResolvedValueOnce({
          status: "ok",
          summary: "Output without scheduler final-output fact.",
          delivered: true,
          delivery: {
            resolved: {
              channel: "telegram",
              accountId: "default",
              to: "42",
              source: "explicit",
              ok: true,
            },
            receipts: [
              {
                channel: "telegram",
                accountId: "default",
                to: "42",
                messageId: "msg-missing-fact",
              },
            ],
          },
        });
        await state.cron.run(missingFinalOutputFact.id, "force");

        const makeSentAnnounce = (text: string, messageId: string) => ({
          status: "sent" as const,
          payloads: [{ text }],
          results: [{ channel: "telegram", messageId }],
          receipt: {
            primaryPlatformMessageId: messageId,
            platformMessageIds: [messageId],
            parts: [{ platformMessageId: messageId, kind: "text" as const, index: 0 }],
            sentAt: 0,
          },
        });

        const announcedHeartbeatCommand = await addCommandJob(
          state,
          "announced-heartbeat-command",
          'console.log("HEARTBEAT_OK")',
          {
            agentId: "main",
            deleteAfterRun: false,
            delivery: { mode: "announce", channel: "telegram", accountId: "default", to: "42" },
          },
        );
        mocks.announce.mockResolvedValueOnce(makeSentAnnounce("HEARTBEAT_OK", "cmd-hb-1"));
        await state.cron.run(announcedHeartbeatCommand.id, "force");

        const announcedOutputCommand = await addCommandJob(
          state,
          "announced-output-command",
          'console.log("Backup completed")',
          {
            agentId: "main",
            deleteAfterRun: false,
            delivery: { mode: "announce", channel: "telegram", accountId: "default", to: "42" },
          },
        );
        mocks.announce.mockResolvedValueOnce(makeSentAnnounce("Backup completed", "cmd-ok-1"));
        await state.cron.run(announcedOutputCommand.id, "force");

        const announcedHeartbeatScript = await addScriptJob(
          state,
          "announced-heartbeat-script",
          'return { notify: "HEARTBEAT_OK" };',
          {
            agentId: "main",
            deleteAfterRun: false,
            delivery: { mode: "announce", channel: "telegram", accountId: "default", to: "42" },
          },
        );
        mocks.script.mockResolvedValueOnce({
          kind: "completed",
          notify: "HEARTBEAT_OK",
          stateChanged: false,
        });
        mocks.announce.mockResolvedValueOnce(makeSentAnnounce("HEARTBEAT_OK", "script-hb-1"));
        await state.cron.run(announcedHeartbeatScript.id, "force");

        const announcedOutputScript = await addScriptJob(
          state,
          "announced-output-script",
          'return { notify: "Script digest ready" };',
          {
            agentId: "main",
            deleteAfterRun: false,
            delivery: { mode: "announce", channel: "telegram", accountId: "default", to: "42" },
          },
        );
        mocks.script.mockResolvedValueOnce({
          kind: "completed",
          notify: "Script digest ready",
          stateChanged: false,
        });
        mocks.announce.mockResolvedValueOnce(
          makeSentAnnounce("Script digest ready", "script-ok-1"),
        );
        await state.cron.run(announcedOutputScript.id, "force");

        const dualStreamHeartbeatCommand = await addCommandJob(
          state,
          "dual-stream-heartbeat-command",
          'process.stdout.write("HEARTBEAT_OK\\n"); process.stderr.write("HEARTBEAT_OK\\n");',
          {
            agentId: "main",
            deleteAfterRun: false,
            delivery: { mode: "none" },
          },
        );
        await state.cron.run(dualStreamHeartbeatCommand.id, "force");

        const dualStreamReportCommand = await addCommandJob(
          state,
          "dual-stream-report-command",
          'process.stdout.write("HEARTBEAT_OK\\n"); process.stderr.write("Backup completed\\n");',
          {
            agentId: "main",
            deleteAfterRun: false,
            delivery: { mode: "none" },
          },
        );
        await state.cron.run(dualStreamReportCommand.id, "force");

        const clippedWhitespaceCommand = await state.cron.add({
          name: "clipped-whitespace-command",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [process.execPath, "-e", 'process.stdout.write(" ".repeat(128))'],
            outputMaxBytes: 64,
          },
          delivery: { mode: "none" },
        });
        await state.cron.run(clippedWhitespaceCommand.id, "force");

        const clippedHeartbeatCommand = await state.cron.add({
          name: "clipped-heartbeat-command",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [process.execPath, "-e", 'process.stdout.write("HEARTBEAT_OK\\n".repeat(8))'],
            outputMaxBytes: 64,
          },
          delivery: { mode: "none" },
        });
        await state.cron.run(clippedHeartbeatCommand.id, "force");

        const clippedBlankLinesTableCommand = await state.cron.add({
          name: "clipped-blank-lines-heartbeat-table-command",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [
              process.execPath,
              "-e",
              'process.stdout.write("\\n".repeat(70000) + "| HEARTBEAT_OK |\\n| --- |\\n")',
            ],
            outputMaxBytes: 64,
          },
          delivery: { mode: "none" },
        });
        await state.cron.run(clippedBlankLinesTableCommand.id, "force");

        const clippedForwardRefHeartbeatCommand = await state.cron.add({
          name: "clipped-forward-ref-heartbeat-command",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [
              process.execPath,
              "-e",
              'process.stdout.write("[HEARTBEAT_OK][status]\\n\\n[status]: https://example.test/status\\n")',
            ],
            outputMaxBytes: 32,
          },
          delivery: { mode: "none" },
        });
        await state.cron.run(clippedForwardRefHeartbeatCommand.id, "force");

        const clippedReportSilentPreviewNoneCommand = await state.cron.add({
          name: "clipped-report-silent-preview-none",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [
              process.execPath,
              "-e",
              'process.stdout.write("Backup complete\\n" + " ".repeat(128) + "\\nNO_REPLY\\n")',
            ],
            outputMaxBytes: 24,
          },
          delivery: { mode: "none" },
        });
        await state.cron.run(clippedReportSilentPreviewNoneCommand.id, "force");

        const announceCallsBeforeSilentPreview = mocks.announce.mock.calls.length;
        const clippedReportSilentPreviewAnnounceCommand = await state.cron.add({
          name: "clipped-report-silent-preview-announce",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [
              process.execPath,
              "-e",
              'process.stdout.write("Backup complete\\n" + " ".repeat(128) + "\\nNO_REPLY\\n")',
            ],
            outputMaxBytes: 24,
          },
          delivery: { mode: "announce", channel: "telegram", accountId: "default", to: "42" },
        });
        await state.cron.run(clippedReportSilentPreviewAnnounceCommand.id, "force");
        expect(mocks.announce.mock.calls.length).toBe(announceCallsBeforeSilentPreview);

        const clippedLoginRefCommand = await state.cron.add({
          name: "clipped-login-ref-heartbeat-command",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [
              process.execPath,
              "-e",
              'process.stdout.write("[HEARTBEAT_OK][auth]\\n\\n[auth]:\\n  https://example.test/login\\n" + " ".repeat(64))',
            ],
            outputMaxBytes: 32,
          },
          delivery: { mode: "none" },
        });
        await state.cron.run(clippedLoginRefCommand.id, "force");

        const directiveOnlyAnnounceCommand = await state.cron.add({
          name: "directive-only-announce-command",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [process.execPath, "-e", 'process.stdout.write("[[reply_to_current]]\\n")'],
          },
          delivery: { mode: "announce", channel: "telegram", accountId: "default", to: "42" },
        });
        await state.cron.run(directiveOnlyAnnounceCommand.id, "force");

        const clippedDirectiveOnlyAnnounceCommand = await state.cron.add({
          name: "clipped-directive-only-announce-command",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [
              process.execPath,
              "-e",
              'process.stdout.write(" ".repeat(128) + "\\n[[reply_to_current]]\\n")',
            ],
            outputMaxBytes: 24,
          },
          delivery: { mode: "announce", channel: "telegram", accountId: "default", to: "42" },
        });
        await state.cron.run(clippedDirectiveOnlyAnnounceCommand.id, "force");

        const clippedReportWhitespacePreviewAnnounceCommand = await state.cron.add({
          name: "clipped-report-whitespace-preview-announce",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [
              process.execPath,
              "-e",
              'process.stdout.write("Backup complete\\n" + " ".repeat(128))',
            ],
            outputMaxBytes: 24,
          },
          delivery: { mode: "announce", channel: "telegram", accountId: "default", to: "42" },
        });
        await state.cron.run(clippedReportWhitespacePreviewAnnounceCommand.id, "force");

        const directiveOnlyNoneCommand = await state.cron.add({
          name: "directive-only-none-command",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [process.execPath, "-e", 'process.stdout.write("[[reply_to_current]]\\n")'],
          },
          delivery: { mode: "none" },
        });
        await state.cron.run(directiveOnlyNoneCommand.id, "force");

        const clippedReportDirectivePreviewAnnounceCommand = await state.cron.add({
          name: "clipped-report-directive-preview-announce",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [
              process.execPath,
              "-e",
              'process.stdout.write("Backup complete\\n" + " ".repeat(128) + "\\n[[reply_to_current]]\\n")',
            ],
            outputMaxBytes: 24,
          },
          delivery: { mode: "announce", channel: "telegram", accountId: "default", to: "42" },
        });
        await state.cron.run(clippedReportDirectivePreviewAnnounceCommand.id, "force");

        const streamedRefOverflowQuietCommand = await state.cron.add({
          name: "streamed-ref-overflow-quiet-command",
          agentId: "main",
          enabled: true,
          deleteAfterRun: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: {
            kind: "command",
            argv: [
              process.execPath,
              "-e",
              'const defs = Array.from({ length: 64 }, (_, i) => `[d${i}]: https://example.test/${i}`).join("\\n"); process.stdout.write("[HEARTBEAT_OK][target]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n" + defs + "\\n[target]: https://example.test/target\\n");',
            ],
            outputMaxBytes: 32,
          },
          delivery: { mode: "none" },
        });
        await state.cron.run(streamedRefOverflowQuietCommand.id, "force");
        expect(mocks.announce.mock.calls.length).toBe(announceCallsBeforeSilentPreview);
      },
      {
        broadcast: (event, payload, opts) => {
          broadcasts.push({ event, payload, opts });
        },
      },
    );

    const finished = broadcasts.filter(
      (entry) =>
        entry.event === "cron" &&
        typeof entry.payload === "object" &&
        entry.payload !== null &&
        (entry.payload as { action?: string }).action === "finished",
    );
    expect(finished).toHaveLength(31);
    expect(finished[0]?.payload).not.toHaveProperty("summary");
    expect(finished[0]?.opts).toMatchObject({
      cronNotification: {
        hasOutput: true,
        effectiveAgentId: "main",
        replyOrigins: [{ channel: "telegram", accountId: "default", to: "42", threadId: "77" }],
      },
    });
    expect(
      (finished[0]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("summary");
    expect(finished[1]?.opts).toMatchObject({
      cronNotification: {
        hasOutput: true,
        effectiveAgentId: "main",
      },
    });
    expect(
      (finished[1]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("replyOrigins");
    expect(finished[2]?.opts).not.toHaveProperty("agentId");
    expect(finished[2]?.opts).toMatchObject({
      cronNotification: { hasOutput: true, effectiveAgentId: "main" },
    });
    expect(
      (finished[2]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("summary");
    expect(finished[3]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(finished[4]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(finished[5]?.opts).toMatchObject({
      cronNotification: { runNotStarted: true },
    });
    expect(finished[6]?.opts).toMatchObject({
      cronNotification: { hasOutput: true, jobDeleted: true, effectiveAgentId: "main" },
    });
    expect(finished[7]?.opts).toMatchObject({
      cronNotification: {
        hasOutput: true,
        effectiveAgentId: "main",
        replyOrigins: [{ channel: "telegram", accountId: "default", to: "42" }],
      },
    });
    expect(finished[8]?.opts).not.toHaveProperty("agentId");
    expect((finished[8]?.opts as { cronNotification?: unknown })?.cronNotification).toBeUndefined();
    expect(finished[9]?.opts).toMatchObject({
      cronNotification: {
        hasOutput: true,
        effectiveAgentId: "main",
        replyOrigins: [{ channel: "slack", accountId: "work", to: "U1" }],
      },
    });
    expect(finished[10]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(finished[11]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      (finished[11]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("hasOutput");
    expect(
      (finished[11]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("replyOrigins");
    expect(finished[12]?.payload).toMatchObject({ deliveryStatus: "delivered" });
    expect(finished[12]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      (finished[12]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("hasOutput");
    expect(finished[13]?.payload).toMatchObject({ deliveryStatus: "delivered" });
    expect(finished[13]?.opts).toMatchObject({
      cronNotification: {
        hasOutput: true,
        effectiveAgentId: "main",
        replyOrigins: [{ channel: "telegram", accountId: "default", to: "42" }],
      },
    });
    expect(finished[14]?.payload).toMatchObject({ deliveryStatus: "delivered" });
    expect(finished[14]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      (finished[14]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("hasOutput");
    expect(finished[15]?.payload).toMatchObject({ deliveryStatus: "delivered" });
    expect(finished[15]?.opts).toMatchObject({
      cronNotification: {
        hasOutput: true,
        effectiveAgentId: "main",
        replyOrigins: [{ channel: "telegram", accountId: "default", to: "42" }],
      },
    });
    expect(finished[16]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      (finished[16]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("hasOutput");
    expect(finished[17]?.opts).toMatchObject({
      cronNotification: {
        hasOutput: true,
        effectiveAgentId: "main",
      },
    });
    expect(finished[18]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      (finished[18]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("hasOutput");
    expect(finished[19]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      (finished[19]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("hasOutput");
    expect(finished[20]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      (finished[20]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("hasOutput");
    expect(finished[21]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      (finished[21]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("hasOutput");
    expect(finished[22]?.opts).toMatchObject({
      cronNotification: { hasOutput: true, effectiveAgentId: "main" },
    });
    expect(finished[23]?.payload).toMatchObject({
      deliveryStatus: "not-delivered",
      deliverySuppressionReason: "silent",
      completionStatus: "succeeded",
    });
    expect(finished[23]?.opts).toMatchObject({
      cronNotification: { hasOutput: true, effectiveAgentId: "main" },
    });
    const { resolveEventNotificationIntent } = await import("./notification-intent.js");
    expect(
      resolveEventNotificationIntent(
        "cron",
        finished[21]?.payload,
        finished[21]?.opts as import("./server-broadcast-types.js").GatewayBroadcastOpts,
      ),
    ).toBeNull();
    expect(
      resolveEventNotificationIntent(
        "cron",
        finished[22]?.payload,
        finished[22]?.opts as import("./server-broadcast-types.js").GatewayBroadcastOpts,
      ),
    ).toMatchObject({ category: "scheduled-task-finished" });
    expect(
      resolveEventNotificationIntent(
        "cron",
        finished[23]?.payload,
        finished[23]?.opts as import("./server-broadcast-types.js").GatewayBroadcastOpts,
      ),
    ).toMatchObject({ category: "scheduled-task-finished" });
    expect(finished[24]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      resolveEventNotificationIntent(
        "cron",
        finished[24]?.payload,
        finished[24]?.opts as import("./server-broadcast-types.js").GatewayBroadcastOpts,
      ),
    ).toBeNull();
    expect(finished[25]?.payload).toMatchObject({
      deliveryStatus: "not-delivered",
      deliverySuppressionReason: "empty",
    });
    expect(finished[25]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      resolveEventNotificationIntent(
        "cron",
        finished[25]?.payload,
        finished[25]?.opts as import("./server-broadcast-types.js").GatewayBroadcastOpts,
      ),
    ).toBeNull();
    expect(finished[26]?.payload).toMatchObject({
      deliveryStatus: "not-delivered",
      deliverySuppressionReason: "empty",
    });
    expect(finished[26]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      resolveEventNotificationIntent(
        "cron",
        finished[26]?.payload,
        finished[26]?.opts as import("./server-broadcast-types.js").GatewayBroadcastOpts,
      ),
    ).toBeNull();
    expect(finished[27]?.payload).toMatchObject({
      deliveryStatus: "not-delivered",
      deliverySuppressionReason: "empty",
      completionStatus: "succeeded",
    });
    expect(finished[27]?.opts).toMatchObject({
      cronNotification: { hasOutput: true, effectiveAgentId: "main" },
    });
    expect(
      resolveEventNotificationIntent(
        "cron",
        finished[27]?.payload,
        finished[27]?.opts as import("./server-broadcast-types.js").GatewayBroadcastOpts,
      ),
    ).toMatchObject({ category: "scheduled-task-finished" });
    expect(finished[28]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      resolveEventNotificationIntent(
        "cron",
        finished[28]?.payload,
        finished[28]?.opts as import("./server-broadcast-types.js").GatewayBroadcastOpts,
      ),
    ).toBeNull();
    expect(finished[29]?.payload).toMatchObject({
      deliveryStatus: "not-delivered",
      deliverySuppressionReason: "empty",
      completionStatus: "succeeded",
    });
    expect(finished[29]?.opts).toMatchObject({
      cronNotification: { hasOutput: true, effectiveAgentId: "main" },
    });
    expect(
      resolveEventNotificationIntent(
        "cron",
        finished[29]?.payload,
        finished[29]?.opts as import("./server-broadcast-types.js").GatewayBroadcastOpts,
      ),
    ).toMatchObject({ category: "scheduled-task-finished" });
    expect(finished[30]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
    expect(
      resolveEventNotificationIntent(
        "cron",
        finished[30]?.payload,
        finished[30]?.opts as import("./server-broadcast-types.js").GatewayBroadcastOpts,
      ),
    ).toBeNull();
  });

  it("keeps restart-resume history bookkeeping out of cronNotification eligibility", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-08-13T18:15:00.000Z");
    vi.setSystemTime(now);
    const broadcasts: Array<{ event: string; payload: unknown; opts: unknown }> = [];
    const cfg = createCronConfig("server-cron-quiet-restart-resume");
    const firstClock = createGatewaySchedulerClock(now);
    const first = loadCronService(cfg, {
      scheduler: createTestGatewayScheduler(firstClock.clock),
    });
    let jobId = "";
    try {
      await first.cron.start();
      const job = await addAgentTurnJob(first, "quiet-resumed", "check", {
        agentId: "main",
        delivery: { mode: "none" },
        schedule: { kind: "every", everyMs: 60_000, anchorMs: now },
      });
      jobId = job.id;
      vi.setSystemTime(now + 60_000);
      firstClock.setTime(Date.now());
      mocks.runAgent.mockResolvedValueOnce({
        status: "error",
        error: "agent run aborted for restart | OPENCLAW_RESTART_ABORT",
        interruptedByRestart: true,
        sessionId: "sess-resume",
        delivered: false,
        deliveryAttempted: false,
      });
      await onCronTimer(getCronState(first));
    } finally {
      await first.cron.stopAndDrain?.();
    }

    const resumedClock = createGatewaySchedulerClock(Date.now());
    const resumed = loadCronService(cfg, {
      scheduler: createTestGatewayScheduler(resumedClock.clock),
      broadcast: (event, payload, opts) => {
        broadcasts.push({ event, payload, opts });
      },
    });
    try {
      mocks.runAgent.mockResolvedValueOnce({
        status: "ok",
        sessionId: "sess-resume",
        delivered: false,
        deliveryAttempted: false,
        replyDisposition: "empty",
      });
      await resumed.cron.start();
      await onCronTimer(getCronState(resumed));
    } finally {
      await resumed.cron.stopAndDrain?.();
      vi.useRealTimers();
    }

    expect(finishedEvent(jobId)?.summary).toBe("Resumed after restart.");
    const finished = broadcasts.filter(
      (entry) =>
        entry.event === "cron" &&
        typeof entry.payload === "object" &&
        entry.payload !== null &&
        (entry.payload as { action?: string }).action === "finished",
    );
    expect(finished).toHaveLength(1);
    expect(finished[0]?.opts).toMatchObject({
      cronNotification: { suppressed: true },
    });
  });

  it("keeps progress-only message-tool sends out of cronNotification.replyOrigins", async () => {
    const { progressSendMark } =
      await import("../agents/embedded-agent-helpers/messaging-dedupe.js");
    const { collectFinalCronMessageToolTargets } =
      await import("../cron/isolated-agent/run-delivery-trace.js");
    const finalTargets = collectFinalCronMessageToolTargets({
      resolvedDelivery: {
        ok: true,
        mode: "explicit",
        channel: "slack",
        to: "U1",
        accountId: "work",
      },
      sourceDeliveryOutcome: {
        visibleDeliveries: [
          {
            via: "message_tool",
            verifiedTarget: false,
            target: {
              tool: "message",
              provider: "telegram",
              accountId: "default",
              to: "42",
              ...progressSendMark("message", { final: false }),
            },
          },
          {
            via: "message_tool",
            verifiedTarget: true,
            target: {
              tool: "message",
              provider: "slack",
              accountId: "work",
              to: "U1",
            },
          },
        ],
        verifiedMessageToolDelivery: true,
        satisfiesSourceDelivery: true,
        unverifiedMessageToolDelivery: false,
      },
    });
    expect(finalTargets).toEqual([{ channel: "slack", accountId: "work", to: "U1" }]);

    const broadcasts: Array<{ event: string; payload: unknown; opts: unknown }> = [];
    const cfg = createCronConfig("server-cron-progress-vs-final");
    const service = loadCronService(cfg, {
      broadcast: (event, payload, opts) => {
        broadcasts.push({ event, payload, opts });
      },
    });
    try {
      await service.cron.start();
      const job = await addAgentTurnJob(service, "progress-then-slack", "briefing", {
        agentId: "main",
        delivery: { mode: "announce", channel: "slack", accountId: "work", to: "U1" },
      });
      mocks.runAgent.mockResolvedValueOnce({
        status: "ok",
        summary: "Final briefing delivered to Slack.",
        delivered: true,
        hasFinalOutput: true,
        deliveryAttempted: true,
        delivery: {
          intended: { channel: "slack", accountId: "work", to: "U1", source: "explicit" },
          resolved: {
            ok: true,
            channel: "slack",
            accountId: "work",
            to: "U1",
            source: "explicit",
          },
          messageToolSentTo: [{ channel: "telegram", accountId: "default", to: "42" }],
          receipts: [{ channel: "slack", accountId: "work", to: "U1", messageId: "sl-final-1" }],
          fallbackUsed: true,
          delivered: true,
        },
        finalMessageToolSentTo: [],
      });
      await service.cron.run(job.id, "force");

      const progressOnlyJob = await addAgentTurnJob(service, "progress-only-none", "check", {
        agentId: "main",
        delivery: { mode: "none" },
      });
      mocks.runAgent.mockResolvedValueOnce({
        status: "ok",
        summary: "Final summary ready in Automations.",
        delivered: false,
        hasFinalOutput: true,
        deliveryAttempted: false,
        delivery: {
          intended: { channel: "last", to: null, source: "last" },
          messageToolSentTo: [{ channel: "telegram", accountId: "default", to: "42" }],
          fallbackUsed: false,
          delivered: false,
        },
        finalMessageToolSentTo: [],
      });
      await service.cron.run(progressOnlyJob.id, "force");
    } finally {
      await service.cron.stopAndDrain?.();
    }

    const finished = broadcasts.filter(
      (entry) =>
        entry.event === "cron" &&
        typeof entry.payload === "object" &&
        entry.payload !== null &&
        (entry.payload as { action?: string }).action === "finished",
    );
    expect(finished).toHaveLength(2);
    expect(finished[0]?.opts).toMatchObject({
      cronNotification: {
        hasOutput: true,
        replyOrigins: [{ channel: "slack", accountId: "work", to: "U1" }],
      },
    });
    expect(finished[1]?.opts).toMatchObject({
      cronNotification: {
        hasOutput: true,
      },
    });
    expect(
      (finished[1]?.opts as { cronNotification?: Record<string, unknown> })?.cronNotification,
    ).not.toHaveProperty("replyOrigins");
  });
});
