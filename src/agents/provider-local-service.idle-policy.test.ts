import { setTimeout as waitRealMs } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  registerRuntimeConfigSnapshotPreparer,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type {
  ModelDefinitionConfig,
  ModelProviderLocalServiceConfig,
} from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";
import { registerAgentRunContext } from "../infra/agent-run-registry.js";
import type { HostPowerSource } from "../infra/host-power.js";
import type { Model } from "../llm/types.js";
import { isProcessGroupGoneAsync } from "../process/child-process-tree.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { holdEmbeddedAttemptLocalModel } from "./embedded-agent-runner/run/attempt-local-model-hold.js";
import {
  idleStopMsForOwner,
  localServiceKey,
  resolveHealthUrl,
} from "./provider-local-service-target.js";
import {
  attachModelProviderLocalService,
  ensureModelProviderLocalService,
  ensureProviderLocalService,
  getManagedProviderLocalServiceDiagnosticsForTest,
  prepareModelProviderLocalServiceHold,
  stopManagedProviderLocalServices,
} from "./provider-local-service.js";
import { withSpawnReadyHealthProbe } from "./provider-local-service.spawn-probe.test-support.js";
import { createProviderLocalServiceTestFixture } from "./provider-local-service.test-support.js";
import { hasManagedProviderLocalServices } from "./provider-runtime-lifecycle.js";

const power = vi.hoisted(() => ({
  /** The cached reading. */
  source: "ac" as "ac" | "battery",
  /** Times the cached reading was asked for. */
  reads: 0,
  /** A new reading; by default the same as the cached one. */
  read: undefined as undefined | (() => Promise<"ac" | "battery">),
  /** Runs when a listener subscribes, before it is added: the monitor reads first. */
  onSubscribe: undefined as undefined | (() => void),
  listeners: new Set<(source: "ac" | "battery") => void>(),
}));

vi.mock("../infra/host-power.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/host-power.js")>()),
  getHostPowerSource: () => {
    power.reads += 1;
    return power.source;
  },
  readCurrentHostPowerSource: async () => (power.read ? power.read() : power.source),
  onHostPowerSourceChange: (listener: (source: "ac" | "battery") => void) => {
    power.onSubscribe?.();
    power.listeners.add(listener);
    return () => power.listeners.delete(listener);
  },
}));

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const PROVIDER_ID = "local-unload";
type UnloadAfterMs = NonNullable<
  NonNullable<NonNullable<OpenClawConfig["models"]>["localModels"]>["unloadAfterMs"]
>;

function setUnloadAfter(unloadAfterMs: UnloadAfterMs) {
  setRuntimeConfigSnapshot({ models: { localModels: { unloadAfterMs } } });
}

type LocalProvider = {
  baseUrl: string;
  models: ModelDefinitionConfig[];
  localService: ModelProviderLocalServiceConfig;
};

/** Publishes the test server's provider config and the global unload time, as a config edit. */
function publishProvider(
  provider: LocalProvider,
  unloadAfterMs: UnloadAfterMs,
  idleStopMs?: number,
  key = PROVIDER_ID,
) {
  setRuntimeConfigSnapshot({
    models: {
      localModels: { unloadAfterMs },
      providers: {
        [key]: { ...provider, localService: { ...provider.localService, idleStopMs } },
      },
    },
  });
}

const configuredModel = (baseUrl: string): ModelDefinitionConfig => ({
  id: "local-model",
  name: "local-model",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 4_096,
  baseUrl,
});

function setPowerSource(source: HostPowerSource) {
  power.source = source;
  for (const listener of power.listeners) {
    listener(source);
  }
}

// The idle clock also follows real time, so the stop's own short waits still finish.
function useIdleClock() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
}

async function expectRunningAfter(pid: number, ms: number) {
  vi.advanceTimersByTime(ms);
  // A started stop signals at once; the test server exits well within this wait.
  await waitRealMs(75);
  expect(isPidAlive(pid)).toBe(true);
}

async function expectStoppedAfter(pid: number, ms: number) {
  vi.advanceTimersByTime(ms);
  await expect.poll(() => isPidAlive(pid), { timeout: 5_000 }).toBe(false);
  await expect.poll(() => hasManagedProviderLocalServices(), { timeout: 5_000 }).toBe(false);
}

describe("provider local service unload timer", () => {
  const fixture = createProviderLocalServiceTestFixture();
  afterEach(async () => {
    // Clean up before real timers return, so a stop in progress keeps its clock.
    await fixture.cleanup();
    vi.useRealTimers();
    clearRuntimeConfigSnapshot();
    power.source = "ac";
    power.reads = 0;
    power.read = undefined;
    power.onSubscribe = undefined;
    power.listeners.clear();
  });

  /**
   * `configure` runs before the first request, e.g. to publish this server's provider config.
   * Requests go to `route` on the server; its health URL stays at /v1/models. `script` runs in
   * the server's process after it listens.
   */
  async function startService(
    idleStopMs?: number,
    configure?: (provider: LocalProvider) => void,
    route = "/v1",
    script = "",
  ) {
    const port = await fixture.claimPort();
    const baseUrl = `http://127.0.0.1:${port}${route}`;
    const target = {
      providerId: PROVIDER_ID,
      baseUrl,
      service: {
        command: process.execPath,
        args: [
          "-e",
          `require("node:http").createServer((req,res)=>res.end("ok")).listen(${port},"127.0.0.1");${script}`,
        ],
        healthUrl: `http://127.0.0.1:${port}/v1/models`,
        readyTimeoutMs: 5_000,
        idleStopMs,
      },
    };
    const acquire = async () => {
      const lease = await ensureProviderLocalService(target);
      if (!lease) {
        throw new Error("Expected a local service lease");
      }
      return lease;
    };
    // A request that finds no server starts one.
    const load = async () => {
      const lease = await withSpawnReadyHealthProbe(acquire);
      const pid = getManagedProviderLocalServiceDiagnosticsForTest().find(
        (diagnostics) => diagnostics.healthUrl === target.service.healthUrl,
      )?.pid;
      if (!pid) {
        throw new Error("Expected a managed local service pid");
      }
      return { lease, pid };
    };
    // A resolved model carries the provider config's service; `acquire` passes a caller's own.
    const model = attachModelProviderLocalService(
      { provider: target.providerId, id: "local-model", baseUrl },
      { ...target.service },
    );
    configure?.({ baseUrl, models: [], localService: target.service });
    return { acquire, load, model, ...(await load()) };
  }

  it.each([
    ["ac", 5 * MINUTE],
    ["battery", MINUTE],
  ] as const)("unloads after the unload time for %s", async (source, unloadAfterMs) => {
    setUnloadAfter({ pluggedIn: 5 * MINUTE, onBattery: MINUTE });
    power.source = source;
    const { lease, pid } = await startService();
    useIdleClock();
    lease.release();
    await expectRunningAfter(pid, unloadAfterMs - SECOND);
    await expectStoppedAfter(pid, SECOND);
  });

  it.each([
    ["an unload time of 0", { pluggedIn: 0, onBattery: 0 }, undefined],
    ["idleStopMs 0 over the global unload time", { pluggedIn: MINUTE }, 0],
  ] as const)("never unloads with %s", async (_name, unloadAfterMs, idleStopMs) => {
    setUnloadAfter(unloadAfterMs);
    const { lease, pid } = await startService(idleStopMs);
    useIdleClock();
    lease.release();
    await expectRunningAfter(pid, 24 * 60 * MINUTE);
    expect(power.listeners.size).toBe(0);
  });

  it("reads no power source at a release when only the preload columns differ", async () => {
    setRuntimeConfigSnapshot({
      models: {
        localModels: {
          preloadOnChatOpen: { pluggedIn: true, onBattery: false },
          unloadAfterMs: { pluggedIn: 0, onBattery: 0 },
        },
      },
    });
    const { lease } = await startService();
    power.reads = 0;
    lease.release();
    expect(power.reads).toBe(0);
  });

  it("counts no time while a lease is held and restarts the full time after a reply", async () => {
    setUnloadAfter({ pluggedIn: MINUTE });
    const { acquire, lease, pid } = await startService();
    const second = await acquire();
    useIdleClock();
    lease.release();
    await expectRunningAfter(pid, 10 * MINUTE);
    second.release();
    await expectRunningAfter(pid, 50 * SECOND);
    // A new reply starts 50 seconds into the idle time.
    vi.useRealTimers();
    const next = await acquire();
    useIdleClock();
    next.release();
    await expectRunningAfter(pid, MINUTE - SECOND);
    await expectStoppedAfter(pid, SECOND);
  });

  it.each([
    ["a shorter time not yet passed", "ac", 30 * SECOND, "battery", 29 * SECOND, SECOND],
    ["a shorter time already passed", "ac", 2 * MINUTE, "battery", undefined, 0],
    ["a longer time", "battery", 30 * SECOND, "ac", 4 * MINUTE, 30 * SECOND],
  ] as const)(
    "applies %s from the same release when the power source changes",
    async (_name, from, idleMs, to, runningMs, stopMs) => {
      setUnloadAfter({ pluggedIn: 5 * MINUTE, onBattery: MINUTE });
      power.source = from;
      const { lease, pid } = await startService();
      useIdleClock();
      lease.release();
      expect(power.listeners.size).toBe(1);
      await expectRunningAfter(pid, idleMs);
      setPowerSource(to);
      if (runningMs !== undefined) {
        await expectRunningAfter(pid, runningMs);
      }
      await expectStoppedAfter(pid, stopMs);
      expect(power.listeners.size).toBe(0);
    },
  );

  it.each([
    ["a shorter time not yet passed", 5 * MINUTE, 30 * SECOND, MINUTE, 29 * SECOND, SECOND],
    ["a shorter time already passed", 5 * MINUTE, 2 * MINUTE, MINUTE, undefined, 0],
    ["a longer time", MINUTE, 30 * SECOND, 5 * MINUTE, 4 * MINUTE, 30 * SECOND],
    ["a time after never", 0, 2 * MINUTE, MINUTE, undefined, 0],
  ] as const)(
    "applies %s from the same release when the setting changes",
    async (_name, before, idleMs, after, runningMs, stopMs) => {
      setUnloadAfter({ pluggedIn: before });
      const { lease, pid } = await startService();
      useIdleClock();
      lease.release();
      await expectRunningAfter(pid, idleMs);
      setUnloadAfter({ pluggedIn: after });
      if (runningMs !== undefined) {
        await expectRunningAfter(pid, runningMs);
      }
      await expectStoppedAfter(pid, stopMs);
    },
  );

  it("unloads within a minute of waking when the deadline passed asleep", async () => {
    setUnloadAfter({ pluggedIn: 5 * MINUTE });
    const { lease, pid } = await startService();
    useIdleClock();
    lease.release();
    // Asleep, Linux timers stand still while the wall clock moves on.
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    await expectStoppedAfter(pid, MINUTE);
  });

  it("follows the provider's own unload time when an edit sets or removes it while idle", async () => {
    let provider!: LocalProvider;
    const { lease, pid } = await startService(undefined, (configured) => {
      provider = configured;
      publishProvider(provider, { pluggedIn: MINUTE });
    });
    useIdleClock();
    lease.release();
    await expectRunningAfter(pid, 30 * SECOND);
    publishProvider(provider, { pluggedIn: MINUTE }, 0);
    await expectRunningAfter(pid, 10 * MINUTE);
    // Without it, the global minute applies again, from the same release.
    publishProvider(provider, { pluggedIn: MINUTE });
    await expectStoppedAfter(pid, 0);
  });

  // A model resolved before an edit still carries the provider config as it was then.
  it.each(["hold", "model request", "caller's own lease"] as const)(
    "follows Never saved after a run resolved its model, in its next %s",
    async (owner) => {
      let provider!: LocalProvider;
      const { acquire, lease, model, pid } = await startService(undefined, (configured) => {
        provider = configured;
        publishProvider(provider, { pluggedIn: MINUTE });
      });
      publishProvider(provider, { pluggedIn: MINUTE }, 0);
      const endRun = owner === "hold" ? prepareModelProviderLocalServiceHold(model)?.() : undefined;
      const next =
        owner === "model request"
          ? await ensureModelProviderLocalService(model as Model)
          : owner === "caller's own lease"
            ? await acquire()
            : undefined;
      useIdleClock();
      lease.release();
      next?.release();
      endRun?.();
      await expectRunningAfter(pid, 10 * MINUTE);
    },
  );

  it.each([
    ["for the same server", undefined],
    ["once the configured server is another process", ["--other-server"]],
  ] as const)("keeps an inline unload time %s", async (_name, otherArgs) => {
    let provider!: LocalProvider;
    const { lease, pid } = await startService(MINUTE, (configured) => {
      provider = configured;
      publishProvider(provider, { pluggedIn: 0 }, otherArgs ? MINUTE : undefined);
    });
    useIdleClock();
    lease.release();
    if (otherArgs) {
      const otherServer = { ...provider.localService, args: [...otherArgs] };
      publishProvider({ ...provider, localService: otherServer }, { pluggedIn: 0 }, 2 * MINUTE);
    }
    await expectRunningAfter(pid, MINUTE - SECOND);
    await expectStoppedAfter(pid, SECOND);
  });

  it.each([
    ["its config key differs in case from the model's provider id", "Local-Unload", "/v1"],
    ["the model has its own endpoint on the same server", PROVIDER_ID, "/chat/v1"],
  ] as const)("follows the provider's own unload time when %s", async (_name, key, route) => {
    let provider!: LocalProvider;
    const { lease, pid } = await startService(
      undefined,
      (configured) => {
        // The provider serves at /v1; its model row routes requests to `route`.
        provider = {
          ...configured,
          baseUrl: configured.baseUrl.replace(route, "/v1"),
          models: [configuredModel(configured.baseUrl)],
        };
        publishProvider(provider, { pluggedIn: MINUTE }, undefined, key);
      },
      route,
    );
    useIdleClock();
    lease.release();
    publishProvider(provider, { pluggedIn: MINUTE }, 0, key);
    await expectRunningAfter(pid, 10 * MINUTE);
  });

  // An explicit health URL names the server; without one, the health URL comes from the route.
  it.each([
    ["its route", "/v1", "/api/v1", true],
    ["its host name", "127.0.0.1", "localhost", true],
    ["its route and so its health URL", "/v1", "/api/v1", false],
  ] as const)(
    "after an edit of %s, follows the provider's unload time while it names the same server",
    async (_name, from, to, named) => {
      let provider!: LocalProvider;
      const { lease, pid } = await startService(undefined, (configured) => {
        // Unnamed, the provider describes the same server through its route's /v1/models.
        provider = named
          ? configured
          : { ...configured, localService: { ...configured.localService, healthUrl: undefined } };
        publishProvider(provider, { pluggedIn: MINUTE });
      });
      useIdleClock();
      lease.release();
      const edited = { ...provider, baseUrl: provider.baseUrl.replace(from, to) };
      publishProvider(edited, { pluggedIn: MINUTE }, 30 * SECOND);
      await Promise.resolve();
      if (named) {
        await expectRunningAfter(pid, 30 * SECOND - SECOND);
        await expectStoppedAfter(pid, SECOND);
      } else {
        // The provider now describes another server, and this one has no time of its own. The
        // provider's own time still keeps the global minute off it, so it stays loaded.
        await expectRunningAfter(pid, 10 * MINUTE);
      }
    },
  );

  it("compares 100 KB routes in bounded time", () => {
    // A long run of slashes that is not at the end is the worst case for dropping trailing ones.
    const slashes = "/".repeat(100 * 1024);
    const route = `http://127.0.0.1:1/v1?pool=${slashes}x`;
    const service: ModelProviderLocalServiceConfig = { command: process.execPath };
    const published: OpenClawConfig = {
      models: {
        providers: {
          [PROVIDER_ID]: {
            baseUrl: `http://127.0.0.1:1/${slashes}x`,
            models: [configuredModel(`http://127.0.0.1:1/chat?pool=${slashes}y`)],
            localService: { ...service, idleStopMs: 0 },
          },
        },
      },
    };
    const startedAt = performance.now();
    const key = localServiceKey(PROVIDER_ID, service, resolveHealthUrl(service, route));
    const use = { providerId: PROVIDER_ID, baseUrl: route };
    // No route of the provider builds the use's request, and the use sets no time of its own:
    // it never unloads while its provider sets one.
    expect(idleStopMsForOwner(published, key, use, service)(published)).toBe(0);
    expect(performance.now() - startedAt).toBeLessThan(200);
  });

  it.each([
    ["a time already passed", 0, SECOND, 10 * MINUTE, undefined],
    ["Never", 5 * MINUTE, 0, 5 * MINUTE - 3 * SECOND, SECOND],
  ] as const)(
    "keeps the published unload time when an edit to %s is refused",
    async (_name, published, refused, runningMs, stopMs) => {
      // Both columns alike: no power confirmation that would re-read the published config.
      setUnloadAfter({ pluggedIn: published, onBattery: published });
      const { lease, pid } = await startService();
      let refuse = false;
      // A later preparer refuses the edit, so it is never published.
      const unregister = registerRuntimeConfigSnapshotPreparer(() => {
        if (refuse) {
          throw new Error("edit refused");
        }
      });
      try {
        useIdleClock();
        lease.release();
        vi.advanceTimersByTime(2 * SECOND);
        refuse = true;
        expect(() => setUnloadAfter({ pluggedIn: refused, onBattery: refused })).toThrow(
          "edit refused",
        );
        await expectRunningAfter(pid, runningMs);
        if (stopMs !== undefined) {
          await expectStoppedAfter(pid, stopMs);
        }
      } finally {
        unregister();
      }
    },
  );

  it.each([
    [
      "plugged in shortly before a battery deadline",
      "battery",
      "ac",
      { pluggedIn: 0, onBattery: MINUTE },
    ],
    [
      "on battery while the first reading still answers ac",
      "ac",
      "battery",
      { pluggedIn: MINUTE, onBattery: 0 },
    ],
  ] as const)(
    "reads the power source again before an unload when %s",
    async (_name, cached, current, unloadAfterMs) => {
      setUnloadAfter(unloadAfterMs);
      power.source = cached;
      const { lease, pid } = await startService();
      power.read = async () => current;
      useIdleClock();
      lease.release();
      await expectRunningAfter(pid, 10 * MINUTE);
    },
  );

  it("keeps a model that a request takes while that reading is in progress", async () => {
    setUnloadAfter({ pluggedIn: 0, onBattery: MINUTE });
    power.source = "battery";
    const { acquire, lease, pid } = await startService();
    const reading = Promise.withResolvers<"ac" | "battery">();
    power.read = () => reading.promise;
    useIdleClock();
    lease.release();
    vi.advanceTimersByTime(MINUTE);
    vi.useRealTimers();
    const next = await acquire();
    reading.resolve("battery");
    await waitRealMs(75);
    expect(isPidAlive(pid)).toBe(true);
    next.release();
  });

  // The power monitor takes a new reading when the first listener subscribes, before adding it.
  it.each(["a release", "a setting edit"] as const)(
    "uses the reading taken when it starts watching the power source at %s",
    async (moment) => {
      setUnloadAfter({ pluggedIn: 0, onBattery: moment === "a release" ? MINUTE : 0 });
      const { lease, pid } = await startService();
      useIdleClock();
      power.onSubscribe = () => {
        power.onSubscribe = undefined;
        setPowerSource("battery");
      };
      lease.release();
      if (moment === "a setting edit") {
        setUnloadAfter({ pluggedIn: 0, onBattery: MINUTE });
        await Promise.resolve();
      }
      await expectRunningAfter(pid, MINUTE - SECOND);
      await expectStoppedAfter(pid, SECOND);
    },
  );

  it("keeps a model loaded while runs use it and starts the full time after the last", async () => {
    setUnloadAfter({ pluggedIn: MINUTE });
    const { lease, model, pid } = await startService();
    const hold = prepareModelProviderLocalServiceHold(model);
    const endFirstRun = hold?.();
    const endSecondRun = hold?.();
    useIdleClock();
    // Both runs are in a tool, between two model requests.
    lease.release();
    endFirstRun?.();
    endFirstRun?.();
    await expectRunningAfter(pid, 10 * MINUTE);
    endSecondRun?.();
    await expectRunningAfter(pid, MINUTE - SECOND);
    await expectStoppedAfter(pid, SECOND);
  });

  it("stops the unload time of an idle model when a run starts", async () => {
    setUnloadAfter({ pluggedIn: MINUTE });
    const { lease, model, pid } = await startService();
    useIdleClock();
    lease.release();
    await expectRunningAfter(pid, 50 * SECOND);
    const endRun = prepareModelProviderLocalServiceHold(model)?.();
    await expectRunningAfter(pid, 10 * MINUTE);
    endRun?.();
    await expectRunningAfter(pid, MINUTE - SECOND);
    await expectStoppedAfter(pid, SECOND);
  });

  // The server's process starts a helper in its process group that outlives it.
  const helper = `require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{stdio:"ignore"});`;

  it.each([
    ["at shutdown, with no power readings before", undefined],
    ["after the provider's own idleStopMs", MINUTE],
  ] as const)("stops what an exited idle server left running %s", async (_name, idleStopMs) => {
    setUnloadAfter({ pluggedIn: 5 * MINUTE, onBattery: MINUTE });
    const { lease, pid } = await startService(idleStopMs, undefined, "/v1", helper);
    const groupAlive = async () => !(await isProcessGroupGoneAsync(pid));
    useIdleClock();
    lease.release();
    // The server's own process ends, as in a crash, and the host sees the exit.
    process.kill(pid, "SIGKILL");
    await expect.poll(() => isPidAlive(pid), { timeout: 5_000 }).toBe(false);
    await waitRealMs(75);
    power.reads = 0;
    vi.advanceTimersByTime((idleStopMs ?? 10 * MINUTE) - SECOND);
    await waitRealMs(75);
    expect(await groupAlive()).toBe(true);
    expect(power.listeners.size).toBe(0);
    expect(power.reads).toBe(0);
    if (idleStopMs === undefined) {
      await stopManagedProviderLocalServices();
    } else {
      vi.advanceTimersByTime(SECOND);
    }
    await expect.poll(groupAlive, { timeout: 5_000 }).toBe(false);
  });

  it("unloads while an agent run's approval waits and holds the model again for the rest of the reply", async () => {
    const runId = "run-local-model";
    const session = { sessionKey: "agent:main:local", sessionId: "session-local" };
    const approval = (phase: "waiting-approval" | "approval-resolved", approvalId: string) =>
      emitAgentEvent({ runId, ...session, stream: "lifecycle", data: { phase, approvalId } });
    try {
      setUnloadAfter({ pluggedIn: MINUTE });
      registerAgentRunContext(runId, session);
      const { lease, load, model, pid } = await startService();
      const endRun = holdEmbeddedAttemptLocalModel({ model, runId, sessionId: session.sessionId });
      useIdleClock();
      lease.release();
      await expectRunningAfter(pid, 10 * MINUTE);
      approval("waiting-approval", "approval-1");
      await expectStoppedAfter(pid, MINUTE);
      approval("approval-resolved", "approval-1");
      // The reply's next model request loads the model again.
      vi.useRealTimers();
      const next = await load();
      useIdleClock();
      next.lease.release();
      await expectRunningAfter(next.pid, 10 * MINUTE);
      endRun();
      // An approval after the run ended takes no new hold.
      approval("waiting-approval", "late");
      approval("approval-resolved", "late");
      await expectRunningAfter(next.pid, MINUTE - SECOND);
      await expectStoppedAfter(next.pid, SECOND);
    } finally {
      resetAgentEventsForTest();
    }
  });
});
