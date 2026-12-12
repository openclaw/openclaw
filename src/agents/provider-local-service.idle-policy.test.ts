import { setTimeout as waitRealMs } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  registerRuntimeConfigSnapshotPreparer,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type {
  ModelDefinitionConfig,
  ModelProviderLocalServiceConfig,
} from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  emitAgentEvent,
  onAgentEventForRun,
  resetAgentEventsForTest,
} from "../infra/agent-events.js";
import { registerAgentRunContext } from "../infra/agent-run-registry.js";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../infra/embedded-plugin-approval-broker.js";
import type { HostPowerSource } from "../infra/host-power.js";
import type { Model } from "../llm/types.js";
import { isProcessGroupGoneAsync } from "../process/child-process-tree.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { resolveBeforeToolCallApprovalOutcome } from "./agent-tools.before-tool-call.approval.js";
import { holdEmbeddedAttemptLocalModel } from "./embedded-agent-runner/run/attempt-local-model-hold.js";
import {
  idleStopMsForOwner,
  localServiceKey,
  resolveHealthUrl,
} from "./provider-local-service-target.js";
import {
  attachModelProviderLocalService,
  createConfiguredProviderLocalServiceAcquirer,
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
  /** Runs inside the next cached reading, e.g. a refresh that tells the listeners first. */
  onRead: undefined as undefined | (() => void),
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
    power.onRead?.();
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
    power.onRead = undefined;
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

  it("reads no power source at a release when both unload times are the same", async () => {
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

  it("uses a provider's idleStopMs instead of the global unload time", async () => {
    setUnloadAfter({ pluggedIn: 0, onBattery: 5 * MINUTE });
    const { lease, pid } = await startService(MINUTE);
    useIdleClock();
    lease.release();
    expect(power.listeners.size).toBe(0);
    await expectRunningAfter(pid, MINUTE - SECOND);
    await expectStoppedAfter(pid, SECOND);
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

  it("counts time asleep toward a deadline that has not passed", async () => {
    setUnloadAfter({ pluggedIn: 5 * MINUTE });
    const { lease, pid } = await startService();
    useIdleClock();
    lease.release();
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await expectRunningAfter(pid, 2 * MINUTE - SECOND);
    await expectStoppedAfter(pid, MINUTE + SECOND);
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

  it("follows a provider override saved while a request is still running", async () => {
    let provider!: LocalProvider;
    const { lease, pid } = await startService(undefined, (configured) => {
      provider = configured;
      publishProvider(provider, { pluggedIn: MINUTE });
    });
    publishProvider(provider, { pluggedIn: MINUTE }, 0);
    useIdleClock();
    lease.release();
    await expectRunningAfter(pid, 10 * MINUTE);
  });

  it("keeps an inline unload time that differs from the configured one for the same server", async () => {
    const { lease, pid } = await startService(MINUTE, (configured) =>
      publishProvider(configured, { pluggedIn: 0 }),
    );
    useIdleClock();
    lease.release();
    await expectRunningAfter(pid, MINUTE - SECOND);
    await expectStoppedAfter(pid, SECOND);
  });

  it("keeps its own unload time once the configured server is another process", async () => {
    let provider!: LocalProvider;
    const { lease, pid } = await startService(MINUTE, (configured) => {
      provider = configured;
      publishProvider(provider, { pluggedIn: 0 }, MINUTE);
    });
    useIdleClock();
    lease.release();
    const otherServer = { ...provider.localService, args: ["--other-server"] };
    publishProvider({ ...provider, localService: otherServer }, { pluggedIn: 0 }, 2 * MINUTE);
    await expectRunningAfter(pid, MINUTE - SECOND);
    await expectStoppedAfter(pid, SECOND);
  });

  // A model resolved before an edit still carries the provider config as it was then.
  it.each([
    ["hold", undefined],
    ["hold", 2 * MINUTE],
    ["model request", undefined],
    ["model request", 2 * MINUTE],
    ["caller's own lease", undefined],
  ] as const)(
    "follows Never saved after a run resolved its model, in its next %s (own value before: %s)",
    async (owner, before) => {
      let provider!: LocalProvider;
      const { acquire, lease, model, pid } = await startService(before, (configured) => {
        provider = configured;
        publishProvider(provider, { pluggedIn: MINUTE }, before);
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

  it.each(["hold", "model request"] as const)(
    "follows an unload time saved after a run resolved its model with Never, in its next %s",
    async (owner) => {
      let provider!: LocalProvider;
      const { lease, model, pid } = await startService(0, (configured) => {
        provider = configured;
        publishProvider(provider, { pluggedIn: 0 }, 0);
      });
      publishProvider(provider, { pluggedIn: 0 }, MINUTE);
      // A request resolved after the edit shares the server and ends first.
      const freshModel = attachModelProviderLocalService(
        { provider: PROVIDER_ID, baseUrl: provider.baseUrl },
        { ...provider.localService, idleStopMs: MINUTE },
      );
      const fresh = await ensureModelProviderLocalService(freshModel as Model);
      const endRun = owner === "hold" ? prepareModelProviderLocalServiceHold(model)?.() : undefined;
      const next =
        owner === "model request"
          ? await ensureModelProviderLocalService(model as Model)
          : undefined;
      useIdleClock();
      lease.release();
      fresh?.release();
      next?.release();
      endRun?.();
      await expectRunningAfter(pid, MINUTE - SECOND);
      await expectStoppedAfter(pid, SECOND);
    },
  );

  it("follows Never saved after an embeddings lease resolved its target from an older config", async () => {
    let provider!: LocalProvider;
    const { lease, pid } = await startService(2 * MINUTE, (configured) => {
      provider = configured;
      publishProvider(provider, { pluggedIn: MINUTE }, 2 * MINUTE);
    });
    const older = getRuntimeConfigSnapshot()!;
    publishProvider(provider, { pluggedIn: MINUTE }, 0);
    const acquireConfigured = createConfiguredProviderLocalServiceAcquirer(() => older);
    const embeddings = await acquireConfigured({
      providerId: PROVIDER_ID,
      baseUrl: provider.baseUrl,
    });
    useIdleClock();
    lease.release();
    embeddings?.release();
    await expectRunningAfter(pid, 10 * MINUTE);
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

  it("follows the provider's unload time as the model resolver merges two config keys for it", async () => {
    let provider!: LocalProvider;
    const { lease, pid } = await startService(undefined, (configured) => {
      provider = configured;
      publishProvider(provider, { pluggedIn: MINUTE });
    });
    useIdleClock();
    lease.release();
    const withIdleStopMs = (idleStopMs: number) => ({
      ...provider,
      localService: { ...provider.localService, idleStopMs },
    });
    // Keys are trimmed and merged in order, so the later key's Never is the provider's.
    setRuntimeConfigSnapshot({
      models: {
        localModels: { unloadAfterMs: { pluggedIn: MINUTE } },
        providers: {
          [PROVIDER_ID]: withIdleStopMs(SECOND),
          [`${PROVIDER_ID} `]: withIdleStopMs(0),
        },
      },
    });
    await expectRunningAfter(pid, 10 * MINUTE);
  });

  /** Publishes the test server's provider under each key with that key's idleStopMs. */
  function publishEntries(
    provider: LocalProvider,
    idleStopMsByKey: Record<string, number | undefined>,
    pluggedIn = 0,
  ) {
    setRuntimeConfigSnapshot({
      models: {
        localModels: { unloadAfterMs: { pluggedIn, onBattery: pluggedIn } },
        providers: Object.fromEntries(
          Object.entries(idleStopMsByKey).map(([key, idleStopMs]) => [
            key,
            { ...provider, localService: { ...provider.localService, idleStopMs } },
          ]),
        ),
      },
    });
  }

  // Config keys that differ only by case are two entries, here for the same server.
  const OTHER_CASE = PROVIDER_ID.toUpperCase();

  it.each([
    ["model request", "once it is idle"],
    ["model request", "while it is in use"],
    ["hold", "once it is idle"],
    ["hold", "while it is in use"],
    ["configured lease", "once it is idle"],
    ["configured lease", "while it is in use"],
    ["caller's own lease", "once it is idle"],
    ["caller's own lease", "while it is in use"],
  ] as const)(
    "keeps the minute of the entry a %s began with when that entry is removed %s and one differing only by case says Never",
    async (owner, removed) => {
      let provider!: LocalProvider;
      const { acquire, lease, model, pid } = await startService(MINUTE, (configured) => {
        provider = configured;
        publishEntries(provider, { [PROVIDER_ID]: MINUTE, [OTHER_CASE]: 0 });
      });
      const acquireConfigured = createConfiguredProviderLocalServiceAcquirer(() =>
        getRuntimeConfigSnapshot()!,
      );
      const endRun = owner === "hold" ? prepareModelProviderLocalServiceHold(model)?.() : undefined;
      const next =
        owner === "model request"
          ? await ensureModelProviderLocalService(model as Model)
          : owner === "configured lease"
            ? await acquireConfigured({ providerId: PROVIDER_ID, baseUrl: provider.baseUrl })
            : owner === "caller's own lease"
              ? await acquire()
              : undefined;
      const removeEntry = () => publishEntries(provider, { [OTHER_CASE]: 0 });
      if (removed === "while it is in use") {
        removeEntry();
      }
      useIdleClock();
      lease.release();
      next?.release();
      endRun?.();
      if (removed === "once it is idle") {
        removeEntry();
        await Promise.resolve();
      }
      await expectRunningAfter(pid, MINUTE - SECOND);
      await expectStoppedAfter(pid, SECOND);
    },
  );

  it.each([
    // What happens to the entry, the model's own time, the global time, the entries when the
    // request began and after each edit, and the time after which the server unloads.
    [
      "is renamed to a key that differs only by case",
      MINUTE,
      0,
      [{ [PROVIDER_ID]: MINUTE }, { [OTHER_CASE]: 0 }],
      MINUTE,
    ],
    [
      "is removed and added again under a key that differs only by case",
      MINUTE,
      0,
      [{ [PROVIDER_ID]: MINUTE }, {}, { [OTHER_CASE]: 0 }],
      MINUTE,
    ],
    [
      "is removed while one differing only by case says Never, and no time is the model's own",
      undefined,
      MINUTE,
      [{ [PROVIDER_ID]: undefined, [OTHER_CASE]: 0 }, { [OTHER_CASE]: 0 }],
      MINUTE,
    ],
    [
      "is joined by one under the model's own key",
      MINUTE,
      0,
      [{ [OTHER_CASE]: MINUTE }, { [PROVIDER_ID]: 0, [OTHER_CASE]: 2 * MINUTE }],
      2 * MINUTE,
    ],
    [
      "moves behind one that differs only by case",
      MINUTE,
      0,
      [
        { "Local-Unload": MINUTE, [OTHER_CASE]: 0 },
        { [OTHER_CASE]: 0, "Local-Unload": 2 * MINUTE },
      ],
      2 * MINUTE,
    ],
  ] as const)(
    "follows only the entry a model request began with when that entry %s",
    async (_name, own, pluggedIn, [first, ...edits], unloadAfterMs) => {
      let provider!: LocalProvider;
      const { lease, model, pid } = await startService(own, (configured) => {
        provider = configured;
        publishEntries(provider, first, pluggedIn);
      });
      const next = await ensureModelProviderLocalService(model as Model);
      useIdleClock();
      lease.release();
      next?.release();
      for (const edit of edits) {
        publishEntries(provider, edit, pluggedIn);
        await Promise.resolve();
      }
      await expectRunningAfter(pid, unloadAfterMs - SECOND);
      await expectStoppedAfter(pid, SECOND);
    },
  );

  it("takes no Never from an entry differing only by case that has a time of its own for another server", async () => {
    let provider!: LocalProvider;
    const { lease, model, pid } = await startService(undefined, (configured) => {
      provider = configured;
      publishEntries(provider, { [PROVIDER_ID]: undefined }, MINUTE);
    });
    const next = await ensureModelProviderLocalService(model as Model);
    useIdleClock();
    lease.release();
    next?.release();
    const otherServer = {
      ...provider.localService,
      args: ["--other-server"],
      idleStopMs: 2 * MINUTE,
    };
    setRuntimeConfigSnapshot({
      models: {
        localModels: { unloadAfterMs: { pluggedIn: MINUTE, onBattery: MINUTE } },
        providers: { [OTHER_CASE]: { ...provider, localService: otherServer } },
      },
    });
    await Promise.resolve();
    await expectRunningAfter(pid, MINUTE - SECOND);
    await expectStoppedAfter(pid, SECOND);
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

  /**
   * A provider whose server has no explicit health URL, so its root and its /v1 alias are two
   * servers. `leaseRoot` leases the root through the embeddings acquirer, which admits both.
   */
  async function implicitServer() {
    const port = await fixture.claimPort();
    const origin = `http://127.0.0.1:${port}`;
    const localService = {
      command: process.execPath,
      args: [
        "-e",
        `require("node:http").createServer((req,res)=>res.end("ok")).listen(${port},"127.0.0.1");`,
      ],
      readyTimeoutMs: 5_000,
    };
    // The provider at `route` of the server or at a whole URL (null: no baseUrl), or no provider;
    // its model rows, all with one id, route requests to `rowRoutes`.
    const config = (
      route?: string | null,
      idleStopMs?: number,
      ...rowRoutes: string[]
    ): OpenClawConfig => ({
      models: {
        localModels: { unloadAfterMs: { pluggedIn: 0, onBattery: 0 } },
        providers:
          route === undefined
            ? {}
            : {
                [PROVIDER_ID]: {
                  baseUrl: route === null ? "" : URL.canParse(route) ? route : origin + route,
                  models: rowRoutes.map((rowRoute) => configuredModel(origin + rowRoute)),
                  localService: { ...localService, idleStopMs },
                },
              },
      },
    });
    const leaseRoot = async (from: OpenClawConfig) => {
      const acquire = createConfiguredProviderLocalServiceAcquirer(() => from);
      const target = { providerId: PROVIDER_ID, baseUrl: origin };
      const lease = await withSpawnReadyHealthProbe(() => acquire(target));
      const pid = getManagedProviderLocalServiceDiagnosticsForTest().find(
        (diagnostics) => diagnostics.healthUrl === `${origin}/models`,
      )?.pid;
      if (!lease || !pid) {
        throw new Error("Expected a local service lease and pid");
      }
      return { lease, pid };
    };
    return { config, leaseRoot, origin, localService };
  }

  it.each([
    ["moves to /v1 with Never", "/v1", MINUTE, 0],
    ["moves to /v1 with a shorter time", "/v1", 3 * MINUTE, SECOND],
    ["is removed with Never", null, MINUTE, 0],
  ] as const)(
    "keeps its own unload time when the provider's root route %s",
    async (_name, route, own, edited) => {
      const { config, leaseRoot } = await implicitServer();
      setRuntimeConfigSnapshot(config("", own));
      const { lease, pid } = await leaseRoot(getRuntimeConfigSnapshot()!);
      useIdleClock();
      lease.release();
      setRuntimeConfigSnapshot(config(route, edited));
      await Promise.resolve();
      await expectRunningAfter(pid, own - SECOND);
      await expectStoppedAfter(pid, SECOND);
    },
  );

  it.each([
    ["keeps its time while the published provider is at /v1 with Never", "", MINUTE, "/v1"],
    ["follows the provider back at the /v1 route that admitted it", "/v1", 10 * MINUTE, undefined],
  ] as const)("a root lease from an older config %s", async (_name, route, own, published) => {
    const { config, leaseRoot } = await implicitServer();
    setRuntimeConfigSnapshot(config(published, 0));
    const { lease, pid } = await leaseRoot(config(route, own));
    useIdleClock();
    lease.release();
    if (published === undefined) {
      setRuntimeConfigSnapshot(config(route, MINUTE));
      await Promise.resolve();
    }
    await expectRunningAfter(pid, MINUTE - SECOND);
    await expectStoppedAfter(pid, SECOND);
  });

  it.each([
    ["keeps its own unload time with a model row at /v1", "/v1", false],
    ["follows the provider's unload time with a model row at the root", "", true],
  ] as const)(
    "after the provider's /v1 route moves, a root lease it admitted %s",
    async (_name, rowRoute, follows) => {
      const { config, leaseRoot } = await implicitServer();
      setRuntimeConfigSnapshot(config("/v1", MINUTE));
      const { lease, pid } = await leaseRoot(getRuntimeConfigSnapshot()!);
      useIdleClock();
      lease.release();
      setRuntimeConfigSnapshot(config("/elsewhere", 0, rowRoute));
      await Promise.resolve();
      if (follows) {
        await expectRunningAfter(pid, 10 * MINUTE);
      } else {
        await expectRunningAfter(pid, MINUTE - SECOND);
        await expectStoppedAfter(pid, SECOND);
      }
    },
  );

  it("follows an unload time saved while idle by a provider without a baseUrl, for the loopback lease it admitted", async () => {
    const { config, leaseRoot } = await implicitServer();
    setRuntimeConfigSnapshot(config(null, 0));
    const { lease, pid } = await leaseRoot(getRuntimeConfigSnapshot()!);
    useIdleClock();
    lease.release();
    // Neither the provider nor the lease's admission has a route, so the provider still describes it.
    setRuntimeConfigSnapshot(config(null, MINUTE));
    await Promise.resolve();
    await expectRunningAfter(pid, MINUTE - SECOND);
    await expectStoppedAfter(pid, SECOND);
  });

  /** Leases the only managed server through `acquire`, which starts it. */
  async function leaseOnlyServer(acquire: () => Promise<{ release: () => void } | undefined>) {
    const lease = await withSpawnReadyHealthProbe(acquire);
    const pid = getManagedProviderLocalServiceDiagnosticsForTest()[0]?.pid;
    if (!lease || !pid) {
      throw new Error("Expected a local service lease and pid");
    }
    return { lease, pid };
  }

  // Without a health URL, the health request built from the route as written names the server,
  // so an edit that changes that request in any way describes another server.
  it.each([
    ["a query value", "/v1?pool=blue&endpoint=", "blue", "green"],
    ["an encoded slash in a query value", "/v1?pool=blue%2F&endpoint=", "%2F", ""],
    ["a slash before the query", "/v1/?pool=blue&endpoint=", "/?", "?"],
    ["a dot segment", "/api/../v1", "/api/..", ""],
    ["the fragment", "/v1#blue", "blue", "green"],
    ["the scheme's case", "/v1", "http:", "HTTP:"],
  ] as const)(
    "keeps its own unload time after an edit of %s in the route that admitted it",
    async (_name, route, from, to) => {
      const { config, origin } = await implicitServer();
      const admitting = config(route, MINUTE);
      setRuntimeConfigSnapshot(admitting);
      const acquire = createConfiguredProviderLocalServiceAcquirer(() => admitting);
      const { lease, pid } = await leaseOnlyServer(() =>
        acquire({ providerId: PROVIDER_ID, baseUrl: origin + route }),
      );
      useIdleClock();
      lease.release();
      setRuntimeConfigSnapshot(config((origin + route).replace(from, to), 0));
      await Promise.resolve();
      await expectRunningAfter(pid, MINUTE - SECOND);
      await expectStoppedAfter(pid, SECOND);
    },
  );

  it.each([
    ["model request", "provider's"],
    ["model request", "model row's"],
    ["hold", "provider's"],
    ["caller's own lease", "provider's"],
  ] as const)(
    "keeps its own unload time in a %s after an edit of a query value in the %s route",
    async (owner, routeOwner) => {
      const { config, origin, localService } = await implicitServer();
      const route = "/v1?pool=blue&endpoint=";
      const publish = (pool: string, idleStopMs: number) =>
        setRuntimeConfigSnapshot(
          routeOwner === "provider's"
            ? config(route.replace("blue", pool), idleStopMs)
            : config("/embed", idleStopMs, route.replace("blue", pool)),
        );
      publish("blue", MINUTE);
      const service = { ...localService, idleStopMs: MINUTE };
      const model = attachModelProviderLocalService(
        { provider: PROVIDER_ID, id: "local-model", baseUrl: origin + route },
        service,
      );
      const { lease, pid } = await leaseOnlyServer(() =>
        owner === "caller's own lease"
          ? ensureProviderLocalService({
              providerId: PROVIDER_ID,
              baseUrl: origin + route,
              service: { ...service },
            })
          : ensureModelProviderLocalService(model as Model),
      );
      const endRun = owner === "hold" ? prepareModelProviderLocalServiceHold(model)?.() : undefined;
      useIdleClock();
      lease.release();
      publish("green", 0);
      await Promise.resolve();
      endRun?.();
      await expectRunningAfter(pid, MINUTE - SECOND);
      await expectStoppedAfter(pid, SECOND);
    },
  );

  it("follows the provider's unload time after an edit that keeps its model row's health request", async () => {
    const { config, origin, localService } = await implicitServer();
    setRuntimeConfigSnapshot(config("/embed", MINUTE, "/chat"));
    const model = attachModelProviderLocalService(
      { provider: PROVIDER_ID, baseUrl: `${origin}/chat` },
      { ...localService, idleStopMs: MINUTE },
    );
    const { lease, pid } = await leaseOnlyServer(() =>
      ensureModelProviderLocalService(model as Model),
    );
    useIdleClock();
    lease.release();
    // Slashes at the end of a route are not part of its health request.
    setRuntimeConfigSnapshot(config("/embed", 0, "/chat/"));
    await Promise.resolve();
    await expectRunningAfter(pid, 10 * MINUTE);
  });

  it.each([
    ["the same id", "local-model"],
    ["an id that differs only by a trailing space", "local-model "],
  ] as const)(
    "keeps its own unload time after an edit puts an earlier row with %s for its model on another route",
    async (_name, earlierRowId) => {
      const { config, origin, localService } = await implicitServer();
      setRuntimeConfigSnapshot(config("/embed", MINUTE, "/chat"));
      const model = attachModelProviderLocalService(
        { provider: PROVIDER_ID, baseUrl: `${origin}/chat` },
        { ...localService, idleStopMs: MINUTE },
      );
      const { lease, pid } = await leaseOnlyServer(() =>
        ensureModelProviderLocalService(model as Model),
      );
      useIdleClock();
      lease.release();
      // The model resolver keeps the earlier of two rows with one trimmed id, so the model now
      // goes to /moved.
      const edited = config("/embed", SECOND, "/moved", "/chat");
      edited.models!.providers![PROVIDER_ID]!.models[0]!.id = earlierRowId;
      setRuntimeConfigSnapshot(edited);
      await Promise.resolve();
      await expectRunningAfter(pid, MINUTE - SECOND);
      await expectStoppedAfter(pid, SECOND);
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

  // The published config can lack the provider for a moment, e.g. between two edits.
  it.each(["model request", "hold", "configured lease", "caller's own lease"] as const)(
    "follows the provider's unload time once it is back, in a %s taken while it was missing",
    async (owner) => {
      let provider!: LocalProvider;
      const { acquire, lease, model, pid } = await startService(undefined, (configured) => {
        provider = configured;
        publishProvider(provider, { pluggedIn: MINUTE });
      });
      const withProvider = getRuntimeConfigSnapshot()!;
      setUnloadAfter({ pluggedIn: MINUTE });
      const endRun = owner === "hold" ? prepareModelProviderLocalServiceHold(model)?.() : undefined;
      const acquireConfigured = createConfiguredProviderLocalServiceAcquirer(() => withProvider);
      const next =
        owner === "model request"
          ? await ensureModelProviderLocalService(model as Model)
          : owner === "configured lease"
            ? await acquireConfigured({ providerId: PROVIDER_ID, baseUrl: provider.baseUrl })
            : owner === "caller's own lease"
              ? await acquire()
              : undefined;
      publishProvider(provider, { pluggedIn: MINUTE }, 0);
      useIdleClock();
      lease.release();
      next?.release();
      endRun?.();
      await expectRunningAfter(pid, 10 * MINUTE);
    },
  );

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

  it("watches config edits once for all leases, so an overdue edit reads the power source once", async () => {
    setUnloadAfter({ pluggedIn: 0, onBattery: 0 });
    const { acquire, lease, pid } = await startService();
    // Every lease installs the watch on config edits; it must register only once.
    const leases = [lease, await acquire(), await acquire(), await acquire()];
    useIdleClock();
    for (const held of leases) {
      held.release();
    }
    vi.advanceTimersByTime(2 * SECOND);
    const read = vi.fn(async () => "ac" as const);
    power.read = read;
    setUnloadAfter({ pluggedIn: SECOND, onBattery: 0 });
    await expectStoppedAfter(pid, 0);
    expect(read).toHaveBeenCalledOnce();
  });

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

  it("keeps one unreferenced idle timer across setting edits and none while a run holds the model", async () => {
    setUnloadAfter({ pluggedIn: 5 * MINUTE });
    const { lease, model, pid } = await startService();
    useIdleClock();
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const before = vi.getTimerCount();
      lease.release();
      expect(timers.mock.results.at(-1)?.value.hasRef()).toBe(false);
      expect(vi.getTimerCount()).toBe(before + 1);
      setUnloadAfter({ pluggedIn: 2 * MINUTE });
      // An edit reaches idle models once its publication settles.
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(before + 1);
      const endRun = prepareModelProviderLocalServiceHold(model)?.();
      expect(vi.getTimerCount()).toBe(before);
      setUnloadAfter({ pluggedIn: SECOND });
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(before);
      await expectRunningAfter(pid, 2 * MINUTE);
      endRun?.();
    } finally {
      timers.mockRestore();
    }
  });

  it("keeps one idle timer when a power reading re-arms the model while it is being armed", async () => {
    setUnloadAfter({ pluggedIn: 5 * MINUTE, onBattery: 3 * MINUTE });
    const { lease, model } = await startService();
    useIdleClock();
    const before = vi.getTimerCount();
    lease.release();
    // The next check's reading finds the battery and tells the power listener before it returns.
    power.onRead = () => {
      power.onRead = undefined;
      setPowerSource("battery");
    };
    vi.advanceTimersByTime(MINUTE);
    expect(vi.getTimerCount()).toBe(before + 1);
    const endRun = prepareModelProviderLocalServiceHold(model)?.();
    expect(vi.getTimerCount()).toBe(before);
    endRun?.();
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

  /** Ends the server's own process, as a crash does, and lets the host see the exit. */
  async function crash(pid: number) {
    process.kill(pid, "SIGKILL");
    await expect.poll(() => isPidAlive(pid), { timeout: 5_000 }).toBe(false);
    await waitRealMs(75);
  }

  it.each(["idle", "still in use"] as const)(
    "reads no power source and keeps no unload timer for a server that exits while %s",
    async (state) => {
      setUnloadAfter({ pluggedIn: 5 * MINUTE, onBattery: MINUTE });
      const { lease, pid } = await startService();
      useIdleClock();
      const before = vi.getTimerCount();
      if (state === "idle") {
        lease.release();
        expect(power.listeners.size).toBe(1);
      }
      await crash(pid);
      lease.release();
      await expect.poll(() => power.listeners.size, { timeout: 5_000 }).toBe(0);
      expect(vi.getTimerCount()).toBe(before);
      power.reads = 0;
      vi.advanceTimersByTime(10 * MINUTE);
      expect(power.reads).toBe(0);
    },
  );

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
    await crash(pid);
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

  describe("in an agent run that waits for approvals", () => {
    const runId = "run-local-model";
    const session = { sessionKey: "agent:main:local", sessionId: "session-local" };
    const approval = (phase: "waiting-approval" | "approval-resolved", approvalId: string) =>
      emitAgentEvent({ runId, ...session, stream: "lifecycle", data: { phase, approvalId } });
    afterEach(() => resetAgentEventsForTest());

    async function startRun(idleStopMs?: number, configure?: (provider: LocalProvider) => void) {
      setUnloadAfter({ pluggedIn: MINUTE });
      registerAgentRunContext(runId, session);
      const started = await startService(idleStopMs, configure);
      const endRun = holdEmbeddedAttemptLocalModel({
        model: started.model,
        runId,
        sessionId: session.sessionId,
      });
      useIdleClock();
      started.lease.release();
      return { ...started, endRun };
    }

    /** After the approval, the reply's next model request loads the model again. */
    async function loadAgain(load: Awaited<ReturnType<typeof startService>>["load"]) {
      vi.useRealTimers();
      const next = await load();
      useIdleClock();
      next.lease.release();
      return next.pid;
    }

    it("unloads while an approval waits and holds the model again for the rest of the reply", async () => {
      const { endRun, load, pid } = await startRun();
      await expectRunningAfter(pid, 10 * MINUTE);
      approval("waiting-approval", "approval-1");
      await expectStoppedAfter(pid, MINUTE);
      approval("approval-resolved", "approval-1");
      const nextPid = await loadAgain(load);
      await expectRunningAfter(nextPid, 10 * MINUTE);
      endRun();
      // An approval after the run ended takes no new hold.
      approval("waiting-approval", "late");
      approval("approval-resolved", "late");
      await expectRunningAfter(nextPid, MINUTE - SECOND);
      await expectStoppedAfter(nextPid, SECOND);
    });

    it.each([undefined, 2 * MINUTE])(
      "keeps following the provider's own unload time edited while an approval waits (before: %s)",
      async (before) => {
        let provider!: LocalProvider;
        const { endRun, pid } = await startRun(before, (configured) => {
          provider = configured;
          publishProvider(provider, { pluggedIn: MINUTE }, before);
        });
        approval("waiting-approval", "approval-1");
        publishProvider(provider, { pluggedIn: MINUTE }, 0);
        approval("approval-resolved", "approval-1");
        // No request ends after the approval, so the hold taken again decides.
        endRun();
        await expectRunningAfter(pid, 10 * MINUTE);
      },
    );

    it("takes no extra hold for the run's ordinary tool events", async () => {
      const { endRun, pid } = await startRun();
      for (const phase of ["start", "update", "update", "result"]) {
        emitAgentEvent({
          runId,
          ...session,
          stream: "tool",
          data: { phase, name: "read", toolCallId: "read-1" },
        });
      }
      endRun();
      await expectStoppedAfter(pid, MINUTE);
    });

    it("stays released while any of more than 64 approvals waits and holds again after the last", async () => {
      const { endRun, load, pid } = await startRun();
      const ids = Array.from({ length: 65 }, (_, index) => `approval-${index}`);
      for (const approvalId of ids) {
        approval("waiting-approval", approvalId);
      }
      for (const approvalId of ids.slice(0, 64)) {
        approval("approval-resolved", approvalId);
      }
      await expectStoppedAfter(pid, MINUTE);
      approval("approval-resolved", "approval-64");
      const nextPid = await loadAgain(load);
      await expectRunningAfter(nextPid, 10 * MINUTE);
      endRun();
    });

    describe("from a plugin for a tool call", () => {
      let broker: EmbeddedPluginApprovalBroker;
      beforeEach(() => {
        setEmbeddedMode(true);
        broker = new EmbeddedPluginApprovalBroker();
        setEmbeddedPluginApprovalBroker(broker);
      });
      afterEach(() => {
        broker.stop();
        setEmbeddedPluginApprovalBroker(null);
        setEmbeddedMode(false);
      });

      /** The run asks a plugin's approval for one tool call; the returned function answers it. */
      function askApproval(toolCallId: string) {
        const outcome = resolveBeforeToolCallApprovalOutcome({
          result: {
            requireApproval: { pluginId: "policy", title: "Write", description: "Allow?" },
          },
          toolName: "write",
          toolCallId,
          ctx: { runId, ...session },
          baseParams: { path: "notes.md" },
        });
        const request = broker.listPending().find((r) => r.request.toolCallId === toolCallId);
        if (!request) {
          throw new Error("Expected a pending plugin approval");
        }
        return async (decision: "allow-once" | "deny") => {
          expect(broker.resolve(request.id, decision)).toBe(true);
          return expectDefined(await outcome, "Expected the plugin approval's outcome");
        };
      }

      it("unloads while it waits and holds the model again for the rest of the reply", async () => {
        const { endRun, load, pid } = await startRun();
        const phases: Array<Record<string, unknown>> = [];
        onAgentEventForRun(runId, ({ stream, data }) => {
          if (stream === "lifecycle") {
            phases.push(data);
          }
        });
        const answer = askApproval("write-1");
        await expectStoppedAfter(pid, MINUTE);
        expect((await answer("allow-once")).blocked).toBe(false);
        const [waiting, resolved] = phases;
        expect(waiting).toEqual({
          phase: "waiting-approval",
          approvalId: expect.stringMatching(/^plugin-wait:/),
          toolCallId: "write-1",
        });
        expect(resolved).toEqual({ ...waiting, phase: "approval-resolved" });
        const nextPid = await loadAgain(load);
        await expectRunningAfter(nextPid, 10 * MINUTE);
        endRun();
        await expectStoppedAfter(nextPid, MINUTE);
      });

      it("stops the unload time when the approval comes first", async () => {
        const { endRun, pid } = await startRun();
        expect(power.listeners.size).toBe(0);
        const answer = askApproval("write-1");
        // The unload time runs: it follows the power source.
        expect(power.listeners.size).toBe(1);
        await expectRunningAfter(pid, MINUTE - SECOND);
        expect((await answer("allow-once")).blocked).toBe(false);
        expect(power.listeners.size).toBe(0);
        await expectRunningAfter(pid, 10 * MINUTE);
        endRun();
        await expectRunningAfter(pid, MINUTE - SECOND);
        await expectStoppedAfter(pid, SECOND);
      });

      it("holds the model again once the last of two denied approvals is answered", async () => {
        const { endRun, pid } = await startRun();
        const answerWrite = askApproval("write-1");
        const answerEdit = askApproval("edit-1");
        expect(power.listeners.size).toBe(1);
        expect((await answerWrite("deny")).blocked).toBe(true);
        expect(power.listeners.size).toBe(1);
        expect((await answerEdit("deny")).blocked).toBe(true);
        expect(power.listeners.size).toBe(0);
        await expectRunningAfter(pid, 10 * MINUTE);
        // The run's end releases the model once: the unload time counts from there.
        endRun();
        await expectRunningAfter(pid, MINUTE - SECOND);
        await expectStoppedAfter(pid, SECOND);
      });
    });
  });
});
