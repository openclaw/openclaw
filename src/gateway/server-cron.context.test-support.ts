import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import { getInProcessGatewayToolContext } from "../agents/tools/in-process-gateway.js";
import { setRuntimeConfigSnapshot, type OpenClawConfig } from "../config/config.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import {
  composePreparedOnlySessionSource,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { refreshCronScheduler } from "../cron/service/scheduler-actor.js";
import type { CronServiceState } from "../cron/service/state.js";
import type { CronJobCreate } from "../cron/types.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { useSpawnBrokerTestFixture } from "../process/spawn-broker/host.test-support.js";
import { AsyncWorkScope, trackAsyncWork } from "../shared/async-work-scope.js";
import {
  preparePendingAgentDatabase,
  recordAgentDatabaseAdmissions,
  type AgentDatabaseAdmissionRefusal,
} from "../state/agent-database-admission.js";
import * as stateDatabasePaths from "../state/openclaw-state-db.paths.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import type { buildGatewayCronService } from "./server-cron.js";

export type CronFixture = ReturnType<typeof buildGatewayCronService>;
type CronJobOverrides = Partial<Omit<CronJobCreate, "name" | "payload">>;
export type AddCronJob = (
  service: CronFixture,
  name: string,
  message: string,
  overrides?: CronJobOverrides,
) => ReturnType<CronFixture["cron"]["add"]>;
type GatewayCronContextTestHarness = {
  createCronConfig: (name: string, overrides?: OpenClawConfig) => OpenClawConfig;
  createMultiAgentConfig: (name: string) => OpenClawConfig;
  withCronService: (
    cfg: OpenClawConfig,
    run: (state: CronFixture) => void | Promise<void>,
  ) => Promise<void>;
  finishedEvent: (jobId?: string) => Record<string, unknown> | undefined;
  legacyEventMocks: {
    enqueue: typeof import("../infra/system-events.js").enqueueSystemEvent;
  };
  createCronService: (
    cfg: OpenClawConfig,
    overrides?: Partial<
      Pick<Parameters<typeof buildGatewayCronService>[0], "resolveGatewayContext" | "scheduler">
    >,
  ) => CronFixture;
  getCronState: (service: CronFixture) => CronServiceState;
  addAgentTurnJob: AddCronJob;
  addSystemEventJob: AddCronJob;
  loadConfigMock: { mockReturnValue: (cfg: OpenClawConfig) => unknown };
  runCronIsolatedAgentTurnMock: {
    mockImplementationOnce: (
      implementation: () => Promise<{ status: "ok"; summary: string }>,
    ) => unknown;
  };
  runCronSessionTurnMock: {
    mockImplementationOnce: (implementation: () => Promise<{ status: "ok" }>) => unknown;
  };
  enqueueSessionEventMock: typeof import("../auto-reply/reply/session-event-handoff.js").enqueueSessionEventForHost;
};

export function registerGatewayCronContextTests({
  createCronConfig,
  createMultiAgentConfig,
  withCronService,
  finishedEvent,
  legacyEventMocks,
  createCronService,
  getCronState,
  addAgentTurnJob,
  addSystemEventJob,
  loadConfigMock,
  runCronIsolatedAgentTurnMock,
  runCronSessionTurnMock,
  enqueueSessionEventMock,
}: GatewayCronContextTestHarness) {
  const createBroker = useSpawnBrokerTestFixture(afterEach);
  function config(name: string) {
    const cfg = createCronConfig(name);
    loadConfigMock.mockReturnValue(cfg);
    return cfg;
  }
  function expectWake(text: string, route: Record<string, unknown>) {
    expect(enqueueSessionEventMock).toHaveBeenCalledExactlyOnceWith(
      text,
      expect.objectContaining({ source: "cron", ...route }),
    );
    expect(legacyEventMocks.enqueue).not.toHaveBeenCalled();
  }
  function timedConfig(name: string, hour: string) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`2026-08-21T${hour}:00:00.000Z`));
    return { cfg: config(name), clock: createGatewaySchedulerClock(Date.now()) };
  }
  const scheduledJob = (): CronJobOverrides => ({
    deleteAfterRun: false,
    schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
  });
  const gatewayContext = () => {
    const context = { terminalSessions: {}, resolveGatewayContext: () => context } as never;
    return context;
  };
  function ownedService(...args: Parameters<typeof createCronService>) {
    const state = createCronService(...args);
    return Object.assign(state, {
      [Symbol.dispose]() {
        state.cron.stop();
        vi.useRealTimers();
      },
    });
  }
  function callerFixture(
    name: string,
    scope: Parameters<typeof withPluginRuntimeGatewayRequestScope>[0],
  ) {
    const caller = {
      active: true,
      assertCurrent: composePreparedOnlySessionSource(getGatewayToolCallerIdentity()),
      run<T>(run: () => T) {
        return withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: `agent:main:${name}`,
            operationalRunInstance: { runId: name, instanceId: `${name}-instance` },
            receiptAuthority: () => {
              if (!caller.active) {
                throw new Error("agent tool caller authority is no longer active");
              }
            },
          },
          () => {
            caller.assertCurrent = composePreparedOnlySessionSource(getGatewayToolCallerIdentity());
            return withPluginRuntimeGatewayRequestScope(scope, run);
          },
        );
      },
    };
    return caller;
  }
  it("checks live agent admission without resolving the Gateway state path again", async () => {
    const cfg = createMultiAgentConfig("cron-availability-state");
    using resolveStatePath = vi.spyOn(stateDatabasePaths, "resolveOpenClawStateSqlitePath");
    await withCronService(cfg, async (service) => {
      const { env, isAgentAvailable } = getCronState(service).deps;
      const check = (agentId: string) => isAgentAvailable?.(agentId, { deletionBlocked: false });
      resolveStatePath.mockClear();
      for (let i = 0; i < 20; i++) {
        expect(check("primary")).toBe(true);
        expect(check("ops")).toBe(true);
      }
      expect(resolveStatePath).not.toHaveBeenCalled();

      const pending: AgentDatabaseAdmissionRefusal = {
        agentId: "ops",
        code: "agent-database-inspection-pending",
        paths: [],
        reason: "Synthetic inspection",
        repairHint: "Wait for preparation",
      };
      recordAgentDatabaseAdmissions([pending], { env });
      expect(check("ops")).toBe(false);
      await preparePendingAgentDatabase(pending, { env, assertCurrent() {} }, async () => {
        expect(check("ops")).toBe(true);
      });
      expect(check("ops")).toBe(true);
    });
  });

  it("reassigns a report without requiring admission of its previous agent", async () => {
    const cfg = createMultiAgentConfig("cron-reassign-unavailable-agent");
    await withCronService(cfg, async (service) => {
      const job = await addAgentTurnJob(service, "report", "report", {
        enabled: false,
        agentId: "ops",
        sessionKey: "agent:ops:main",
        delivery: { mode: "announce", channel: "last", to: "C123", bestEffort: true },
        failureAlert: { accountId: "slack-alerts" },
      });
      const { env } = getCronState(service).deps;
      recordAgentDatabaseAdmissions(
        [
          {
            agentId: "ops",
            code: "agent-database-ownership-mismatch",
            embeddedOwnerId: "foreign",
            paths: [],
            reason: "Refused agent ops: its database belongs to foreign.",
            repairHint: "Restore the correct database.",
          },
        ],
        { env },
      );
      try {
        const delivery = { channel: "telegram", to: "42", accountId: "tg-reports" };
        await service.cron.update(job.id, {
          agentId: "primary",
          sessionKey: null,
          delivery,
        });
        const stored = await service.cron.readJob(job.id);
        expect(stored).toMatchObject({
          agentId: "primary",
          delivery,
          failureAlert: { accountId: "slack-alerts" },
        });
        expect(stored?.sessionKey).toBeUndefined();
      } finally {
        recordAgentDatabaseAdmissions([], { env });
      }
    });
  });

  it.each(["next-heartbeat", "now"] as const)(
    "routes global-scope main Cron jobs through ordinary sessions (%s)",
    async (wakeMode) => {
      const cfg = createCronConfig("server-cron-global", {
        session: { mainKey: "main", scope: "global" },
      });
      await withCronService(cfg, async (state) => {
        const job = await addSystemEventJob(state, "global", "hello global", {
          sessionTarget: "main",
          wakeMode,
        });
        await state.cron.run(job.id, "force");
        expect(runCronSessionTurnMock).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            agentId: "main",
            sessionKey: "global",
            text: "hello global",
            job: expect.objectContaining({ id: job.id }),
          }),
        );
        expect(finishedEvent(job.id)).toMatchObject({ status: "ok" });
        expect(legacyEventMocks.enqueue).not.toHaveBeenCalled();
      });
    },
  );

  it("threads cron wake sessionKey through the ordinary session admission adapter", async () => {
    const cfg = createMultiAgentConfig("server-cron-wake-service");
    await withCronService(cfg, async (state) => {
      const sessionKey = "agent:ops:cron:nightly:run:abc-123";
      await expect(state.cron.wake({ mode: "now", text: "hello", sessionKey })).resolves.toEqual({
        ok: true,
      });

      expectWake("hello", { agentId: "ops", sessionKey: expect.stringMatching(/^agent:ops:/) });
    });
  });

  it("routes a targetless cron wake through the configured system agent", async () => {
    const cfg = {
      ...createCronConfig("server-cron-system-owner-wake"),
      agents: { defaults: { systemAgent: { agentId: "ops" } }, entries: { main: {}, ops: {} } },
    } as OpenClawConfig;
    await withCronService(cfg, async (state) => {
      expect(await state.cron.wake({ mode: "now", text: "system wake" })).toEqual({ ok: true });

      expectWake("system wake", { agentId: "ops", sessionKey: "agent:ops:main" });
    });
  });

  it.each(["main", "agent:ops:cron:job-1:run:one"])(
    "keeps a targeted global wake on its selected agent's stored route (%s)",
    async (sessionKey) => {
      await withOpenClawTestState({ label: "cron-global-delivery-owner" }, async (state) => {
        const cfg = {
          agents: {
            ownership: "explicit",
            defaults: { systemAgent: { agentId: "main" } },
            entries: { main: {}, ops: {} },
          },
          session: { scope: "global" },
          cron: { enabled: false, triggers: { enabled: false } },
        } satisfies OpenClawConfig;
        setRuntimeConfigSnapshot(cfg);
        const routes = {
          main: { channel: "telegram", to: "telegram:main", accountId: "main", threadId: "11" },
          ops: { channel: "telegram", to: "telegram:ops", accountId: "ops", threadId: "22" },
        };
        loadConfigMock.mockReturnValue(cfg);
        for (const [agentId, context] of Object.entries(routes)) {
          await replaceSessionEntry(
            { agentId, sessionKey: "global", env: state.env },
            {
              sessionId: `${agentId}-global`,
              updatedAt: 1,
              delivery: normalizeSessionDeliveryState({ context }),
            },
          );
        }
        const service = createCronService(cfg);
        try {
          expect(
            await service.cron.wake({
              mode: "next-heartbeat",
              text: "wake ops",
              agentId: "ops",
              sessionKey,
            }),
          ).toEqual({ ok: true });
          expect(enqueueSessionEventMock).toHaveBeenCalledExactlyOnceWith(
            "wake ops",
            expect.objectContaining({
              source: "cron",
              agentId: "ops",
              sessionKey: "global",
              deliveryContext: routes.ops,
            }),
          );
        } finally {
          await service.cron.stopAndDrain?.();
        }
      });
    },
  );

  it("owns timer execution and settlement after its creator context closes", async () => {
    const broker = await createBroker();
    const { cfg, clock } = timedConfig("server-cron-scheduled-gateway-context", "01");
    const context = gatewayContext();
    const creatorContext = new AsyncLocalStorage<string>();
    const creatorWork = new AsyncWorkScope();
    const retiredRequestContext = {
      terminalSessions: { retired: true },
      resolveGatewayContext: () => (caller.active ? retiredRequestContext : undefined),
    } as never;
    const retiredRequestClient = { id: "retired-request" } as never;
    const caller = callerFixture("schedule-creator", {
      context: retiredRequestContext,
      client: retiredRequestClient,
      isWebchatConnect: () => false,
    } as never);
    let observed: unknown = "never-ran";
    let observedClient: unknown = "never-ran";
    let observedCreator: unknown = "never-ran";
    let observedWork: unknown = "never-ran";
    let observedBroker: unknown = "never-ran";
    const settled = createDeferred();
    let settlementContext: unknown = "never-settled";
    let assertScheduledCaller: SessionSourceAssertion | undefined;
    const ran = createDeferred();
    runCronIsolatedAgentTurnMock.mockImplementationOnce(async () => {
      observed = getInProcessGatewayToolContext();
      observedClient = getPluginRuntimeGatewayRequestScope()?.client;
      observedCreator = creatorContext.getStore();
      observedBroker = getSpawnBroker();
      observedWork = await trackAsyncWork(() => "completed").catch((error: unknown) => error);
      assertScheduledCaller = composePreparedOnlySessionSource(getGatewayToolCallerIdentity());
      ran.resolve();
      return { status: "ok", text: "done" } as never;
    });

    using state = runWithSpawnBroker(broker, () =>
      ownedService(cfg, {
        scheduler: createTestGatewayScheduler(clock.clock),
        resolveGatewayContext: () => context,
      }),
    );
    await state.cron.start();
    await addAgentTurnJob(state, "scheduled-isolated", "run it", scheduledJob());
    const cronState = getCronState(state);
    const onEvent = cronState.deps.onEvent;
    cronState.deps.onEvent = (event, eventContext) => {
      onEvent?.(event, eventContext);
      if (event.action === "finished") {
        settlementContext = getInProcessGatewayToolContext();
        settled.resolve();
      }
    };
    const creatorScope = await creatorWork.run(() =>
      creatorContext.run("expired creator", () =>
        caller.run(() => {
          refreshCronScheduler(cronState);
          return AsyncLocalStorage.snapshot();
        }),
      ),
    );
    caller.active = false;
    await creatorWork.drain();
    await creatorScope(() => clock.advanceBy(60_000));
    await ran.promise;
    await settled.promise;
    expect({ observedCreator, observedWork, observedClient }).toEqual({
      observedCreator: undefined,
      observedWork: "completed",
      observedClient: undefined,
    });
    expect(settlementContext).toBe(context);
    expect(observed).toBe(context);
    expect(observedBroker).toBe(broker);
    expect(() => assertScheduledCaller?.()).not.toThrow();
  });

  it.each(["absent", "retired", "session"] as const)(
    "exposes only a live scheduler-owned context (%s)",
    async (mode) => {
      const name = `server-cron-gateway-context-${mode}`;
      const { cfg, clock } =
        mode === "absent" ? { cfg: config(name), clock: undefined } : timedConfig(name, "02");
      const context =
        mode === "retired"
          ? ({ terminalSessions: {}, resolveGatewayContext: () => undefined } as never)
          : gatewayContext();
      const ran = createDeferred();
      let observed: unknown = "never-ran";
      const observe = () => {
        observed = getInProcessGatewayToolContext();
        ran.resolve();
      };
      if (mode === "session") {
        runCronSessionTurnMock.mockImplementationOnce(async () => {
          observe();
          return { status: "ok" };
        });
      } else {
        runCronIsolatedAgentTurnMock.mockImplementationOnce(async () => {
          observe();
          return { status: "ok", text: "done" } as never;
        });
      }
      using state = ownedService(
        cfg,
        clock
          ? {
              scheduler: createTestGatewayScheduler(clock.clock),
              resolveGatewayContext: () => context,
            }
          : undefined,
      );
      if (clock) {
        await state.cron.start();
      }
      const addJob = mode === "session" ? addSystemEventJob : addAgentTurnJob;
      const job = await addJob(state, name, "run it", {
        ...(clock ? scheduledJob() : { deleteAfterRun: false }),
        ...(mode === "session" ? { sessionTarget: "main", wakeMode: "now" } : {}),
      });
      if (clock) {
        await clock.advanceBy(60_000);
      } else {
        await state.cron.run(job.id, "force");
      }
      await ran.promise;
      expect(observed).toBe(mode === "session" ? context : undefined);
    },
  );

  it("replaces an RPC-inherited gateway context with the scheduler owner after activation", async () => {
    const cfg = config("server-cron-rpc-gateway-context");
    const rpcContext = { terminalSessions: { rpc: true } } as never;
    const schedulerContext = gatewayContext();
    const resolveGatewayContext = vi.fn(() => schedulerContext);
    let observed: unknown = "never-ran";
    let assertCaller: SessionSourceAssertion | undefined;
    const caller = callerFixture("manual-run", {
      context: rpcContext,
      isWebchatConnect: () => false,
    } as never);
    runCronIsolatedAgentTurnMock.mockImplementationOnce(async () => {
      observed = getInProcessGatewayToolContext();
      assertCaller = composePreparedOnlySessionSource(getGatewayToolCallerIdentity());
      return { status: "ok", text: "done" } as never;
    });

    using state = ownedService(cfg, { resolveGatewayContext });
    const job = await addAgentTurnJob(state, "rpc-isolated", "run it", {
      deleteAfterRun: false,
    });

    await caller.run(() => state.cron.run(job.id, "force"));

    expect(observed).toBe(schedulerContext);
    expect(assertCaller).toBeUndefined();
    expect(caller.assertCurrent).toBeTypeOf("function");
    expect(() => caller.assertCurrent?.()).not.toThrow();
  });
}
