// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "../agents/prepared-model-runtime.test-harness.js";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  nextEventLoopTurn,
  withinTest,
} from "../../test/helpers/promise.js";
import * as modelsJsonState from "../agents/models-config-state.js";
import * as runtimeBuild from "../agents/prepared-model-runtime.build.js";
import * as configuredRefresh from "../agents/prepared-model-runtime.configured-refresh.js";
import { PreparedModelRuntimePublicationSupersededError } from "../agents/prepared-model-runtime.errors.js";
import {
  advancePreparedModelRuntimeConfig,
  cancelPreparedModelRuntimeRefresh,
  ensureGatewayPreparedModelRuntimeReady,
  getPendingPreparedModelRuntimeReplacement,
  getPreparedModelRuntimeSnapshot,
  loadPublishedGatewayReplyDispatchRuntime,
  markPreparedModelRuntimeSnapshotsStale,
  type PreparedModelRuntimeLease,
  recheckPreparedModelRuntimeBuild,
  refreshPreparedModelRuntimeSnapshots,
  registerPreparedModelRuntimePublicationListener,
} from "../agents/prepared-model-runtime.js";
import * as refreshScope from "../agents/prepared-model-runtime.refresh-scope.js";
import { getPreparedModelRuntimeStartupStatus } from "../agents/prepared-model-runtime.startup-status.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as backoff from "../infra/backoff.js";
import * as gatewayResourceProfile from "../infra/gateway-resource-profile.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import {
  failsAgentDatabaseReadiness,
  readAgentDatabaseAdmissionRefusal,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { activateGatewayAgentDatabaseStartup } from "./server-agent-database-startup.js";
import { createGatewayChatMetadataLifecycle } from "./server-chat-metadata-lifecycle.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { createGatewaySidecarStopOwner } from "./server-sidecar-owners.js";
import { publishConfiguredModelRuntimeSnapshots } from "./server-startup-model-runtime.js";

const external = vi.hoisted(() => ({
  snapshot: vi.fn(),
  revision: vi.fn(),
  refresh: vi.fn(),
}));

// mock-isolation: File observation and native database opening have separate admission coverage.
vi.mock("../infra/owned-directory-observation.js", () => ({
  observeOwnedDirectory: () => ({ close() {} }),
}));
vi.mock("../infra/sqlite-readonly-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/sqlite-readonly-worker.js")>()),
  withSqliteReadOnlyWorkerScope: (run: () => Promise<unknown>) => run(),
}));
// mock-isolation: Fixed successful database I/O leaves real admission and model publication owners.
vi.mock("../state/agent-deletion-journal.read.js", () => ({
  readAgentDeletionJournalStatusInWorker: async () => "absent",
}));
// mock-isolation: Native database opening is covered by the existing admission tests.
vi.mock("../state/openclaw-agent-execution.js", () => ({
  captureOpenClawAgentDatabaseExecution: () => ({ release: async () => {} }),
  prepareOpenClawAgentDatabaseExecution: async (_input: unknown, assertCurrent: () => void) =>
    assertCurrent(),
}));
// mock-isolation: Transcript migration is independent of deferred model publication.
vi.mock("./server-startup-session-migration.js", () => ({
  prepareGatewayStartupSessions: async ({ assertCurrent }: { assertCurrent: () => void }) => {
    assertCurrent();
    return [];
  },
  runGatewaySessionStartupMaintenance: async () => {},
}));
// mock-isolation: Synthetic secrets revisions avoid loading operator credentials.
vi.mock("../secrets/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../secrets/runtime.js")>()),
  getActiveSecretsRuntimeSnapshot: external.snapshot,
  getActiveSecretsRuntimeSnapshotRevision: external.revision,
  refreshActiveSecretsRuntimeSnapshotForConfig: external.refresh,
}));

// mock-isolation: Restart discovery uses a separate admission fixture.
vi.mock("./session-restart-resume.js", () => ({
  prepareAgentRestartRecovery: async () => undefined,
}));

const fixture = usePreparedModelRuntimeHarness({ label: "deferred-startup-publication" });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function withDeferredAgents(
  agentIds: string[],
  signal: AbortSignal,
  run: (deferred: {
    context: ReturnType<typeof createContext>;
    env: NodeJS.ProcessEnv;
    config: () => OpenClawConfig;
    advanceConfig: () => void;
    advanceSource: () => void;
    prepared: Promise<void>[];
    beginShutdown: () => void;
    stop: () => Promise<void>;
  }) => Promise<void>,
  {
    inspection,
    timeouts,
  }: {
    inspection?: { agentId: string; ready: Deferred };
    timeouts?: OpenClawConfig["timeouts"];
  } = {},
) {
  fixture.mocks.configuredAgentIds = agentIds;
  const env = fixture.state.env;
  let cfg: OpenClawConfig = {
    ...(timeouts && { timeouts }),
    agents: {
      entries: Object.fromEntries(agentIds.map((agentId) => [agentId, {}])),
      defaults: { systemAgent: { agentId: agentIds[0]! } },
    },
  };
  const targets = await Promise.all(
    agentIds.map(async (agentId) => ({
      agentId,
      path: await fixture.state.writeAuthProfiles({ version: 1, profiles: {} }, agentId),
    })),
  );
  const deferred = inspection ? targets.filter((t) => t.agentId === inspection.agentId) : targets;
  let revision = 0;
  external.revision.mockImplementation(() => revision);
  external.snapshot.mockImplementation(() => ({
    sourceConfig: cfg,
    authStores: targets.map(({ path: databasePath }) => ({ databasePath })),
  }));
  external.refresh.mockImplementation(async ({ assertCurrent }: { assertCurrent: () => void }) => {
    assertCurrent();
    cfg = structuredClone(cfg);
    revision++;
    return true;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  await withAgentDatabaseStartupAdmission(async (admission) => {
    recordAgentDatabaseAdmissions(
      admission.defer({
        env,
        reason: "synthetic foreground inspection budget expired",
        inspections: deferred.map((target) => ({
          target,
          result: Promise.resolve(inspection?.ready.promise).then(() => ({
            incompatible: [],
            indeterminate: [],
          })),
        })),
      }),
      { env, source: "startup" },
    );
    const owner = admission.adopt();
    const context = createContext([], () => cfg);
    let closing = false;
    context.agentDatabaseStartup = admission.observation;
    activateGatewayAgentDatabaseStartup({
      admission,
      context,
      defaultWorkspaceDir: path.join(env.OPENCLAW_STATE_DIR!, "workspace"),
      preparationReady: Promise.resolve(),
      waitForPostReadyWork: async () => {},
      getConfig: () => cfg,
      getPluginRegistry: () => createEmptyPluginRegistry(),
      getPluginMetadataSnapshot: () => undefined,
      isCurrent: () => !closing && !admission.isStopped,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const prepared = deferred.map(({ agentId }) =>
      admission.waitForAgentPreparation(agentId, { env })!,
    );
    for (const preparation of prepared) {
      void preparation.catch(() => {});
    }
    try {
      await run({
        context,
        env,
        config: () => cfg,
        advanceConfig: () => {
          cfg = { ...cfg, logging: { level: "debug" } };
          advancePreparedModelRuntimeConfig(cfg);
        },
        advanceSource: () => {
          revision++;
          recheckPreparedModelRuntimeBuild();
        },
        prepared,
        beginShutdown: () => {
          closing = true;
        },
        stop: () => withinTest(owner.stop(), signal),
      });
    } finally {
      inspection?.ready.resolve();
      await owner.stop();
      vi.useRealTimers();
    }
  });
}

it.for(["complete", "timeout", "shutdown", "shutdown prelude"] as const)(
  "keeps deferred admission pending beyond the ordinary model deadline until %s",
  async (outcome, { signal }) => {
    const agentId = "worker";
    const acquiring = createDeferredCore();
    const acquired = createDeferredCore();
    const aborted = createDeferredCore();
    fixture.mocks.prepareStaticCatalog.mockImplementation(async (input) => {
      const options = input as { signal: AbortSignal };
      const onAbort = () => aborted.resolve();
      options.signal.addEventListener("abort", onAbort, { once: true });
      acquiring.resolve();
      try {
        await Promise.race([acquired.promise, aborted.promise]);
        options.signal.throwIfAborted();
        return { entries: [] };
      } finally {
        options.signal.removeEventListener("abort", onAbort);
      }
    });
    await withDeferredAgents([agentId], signal, async (startup) => {
      const { env, config, prepared, beginShutdown, stop } = startup;
      try {
        await withinTest(
          Promise.race([
            acquiring.promise,
            prepared[0]!.then(() => {
              throw new Error("Agent preparation settled before model acquisition");
            }),
          ]),
          signal,
        );
        if (outcome === "shutdown prelude") {
          beginShutdown();
        }
        await vi.advanceTimersByTimeAsync(120_001);
        if (outcome === "shutdown prelude") {
          expect(getPendingPreparedModelRuntimeReplacement()).toBeDefined();
        }
        expect(readAgentDatabaseAdmissionRefusal(agentId, { env })?.code).toBe(
          "agent-database-inspection-pending",
        );
        expect(
          getPreparedModelRuntimeSnapshot(fixture.agentInput(agentId, config())),
        ).toBeUndefined();
        if (outcome === "complete") {
          acquired.resolve();
          await withinTest(prepared[0]!, signal);
          expect(readAgentDatabaseAdmissionRefusal(agentId, { env })).toBeUndefined();
          expect(
            getPreparedModelRuntimeSnapshot(fixture.agentInput(agentId, config())),
          ).toBeDefined();
        } else if (outcome === "timeout") {
          await vi.advanceTimersByTimeAsync(480_000);
          await withinTest(Promise.allSettled(prepared), signal);
          const refusal = readAgentDatabaseAdmissionRefusal(agentId, { env });
          expect(refusal?.code).toBe("agent-database-inspection-failed");
          expect(refusal && failsAgentDatabaseReadiness(config(), refusal)).toBe(true);
          expect(
            getPreparedModelRuntimeSnapshot(fixture.agentInput(agentId, config())),
          ).toBeUndefined();
          expect(getPreparedModelRuntimeStartupStatus()).toEqual({
            degraded: false,
            pendingAgents: [],
          });
        } else {
          cancelPreparedModelRuntimeRefresh();
          await stop();
          await withinTest(aborted.promise, signal);
          expect(readAgentDatabaseAdmissionRefusal(agentId, { env })?.code).toBe(
            "agent-database-inspection-pending",
          );
          expect(
            getPreparedModelRuntimeSnapshot(fixture.agentInput(agentId, config())),
          ).toBeUndefined();
        }
      } finally {
        acquired.resolve();
      }
    });
  },
);

it.for([
  ["default", 600_000],
  ["short override", 60_000],
  ["long override", 720_000],
  ["environment", 90_000],
  ["reload before grace"],
  ["reload after grace"],
  ["replacement before grace"],
  ["replacement after grace"],
  ["source after grace"],
] as const)(
  "admits the next deferred agent when a stalled catalog exhausts its budget (%s)",
  async ([scenario, deadline], { signal }) => {
    const key = "gateway.deferred-model-build";
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ [key]: deadline === undefined || scenario === "default" ? 0 : 90_000 }),
    );
    const timeouts =
      scenario === "short override" || scenario === "long override"
        ? { [key]: deadline }
        : undefined;
    const agentIds = ["first", "second"];
    const catalog = fixture.mocks.prepareStaticCatalog;
    const stalled = createDeferredCore();
    const resume = createDeferredCore();
    let first: AbortSignal | undefined;
    catalog.mockImplementation(async (input) => {
      const options = input as { signal: AbortSignal };
      if (catalog.mock.calls.length > 1) {
        return { entries: [] };
      }
      first = options.signal;
      stalled.resolve();
      await resume.promise;
      options.signal.throwIfAborted();
      return { entries: [] };
    });
    await withDeferredAgents(
      agentIds,
      signal,
      async ({ env, prepared, advanceConfig, advanceSource }) => {
        try {
          const refusals = () =>
            agentIds.map((agentId) => readAgentDatabaseAdmissionRefusal(agentId, { env })?.code);
          await withinTest(stalled.promise, signal);
          const replaceModels = () =>
            markPreparedModelRuntimeSnapshotsStale("hot reload", { waitForReplacement: true });
          if (scenario === "reload before grace") {
            advanceConfig();
          } else if (scenario === "replacement before grace") {
            replaceModels();
          }
          expect(first?.aborted).toBe(scenario === "replacement before grace");
          if (deadline !== undefined && deadline > 120_000) {
            await vi.advanceTimersByTimeAsync(120_000);
            expect(getPreparedModelRuntimeStartupStatus()?.degraded).toBe(true);
            await vi.advanceTimersByTimeAsync(deadline - 120_001);
          } else {
            await vi.advanceTimersByTimeAsync(deadline === undefined ? 120_001 : deadline - 1);
          }
          if (!scenario.endsWith("before grace")) {
            expect(catalog).toHaveBeenCalledOnce();
            expect(refusals()).toEqual([
              "agent-database-inspection-pending",
              "agent-database-inspection-pending",
            ]);
            expect(first?.aborted).toBe(false);
          }
          if (scenario.endsWith("after grace")) {
            if (scenario === "reload after grace") {
              advanceConfig();
            } else if (scenario === "source after grace") {
              advanceSource();
            } else {
              replaceModels();
            }
            await vi.advanceTimersByTimeAsync(1);
          } else if (deadline !== undefined) {
            await vi.advanceTimersByTimeAsync(1);
          }
          expect(first?.aborted).toBe(true);
          await withinTest(Promise.allSettled(prepared), signal);
          expect(refusals().filter((code) => code === undefined)).toHaveLength(1);
          expect(refusals()).not.toContain("agent-database-inspection-pending");
          expect(catalog).toHaveBeenCalledTimes(2);
        } finally {
          resume.resolve();
        }
      },
      { timeouts },
    );
  },
);

it("releases the background publication queue after startup grace without publishing retired work", async ({
  signal,
}) => {
  const agentId = "worker";
  fixture.mocks.configuredAgentIds = [agentId];
  const initial = { messages: { responsePrefix: "initial" } };
  const latest = { messages: { responsePrefix: "latest" } };
  const acquiring = createDeferredCore();
  const finishRetiredWork = createDeferredCore();
  let oldSignal: AbortSignal | undefined;
  let retiredWorkFinished = false;
  fixture.mocks.prepareStaticCatalog.mockImplementation(async (input) => {
    const options = input as { config: OpenClawConfig; signal: AbortSignal };
    if (options.config.messages?.responsePrefix === "initial") {
      oldSignal = options.signal;
      acquiring.resolve();
      await finishRetiredWork.promise;
      retiredWorkFinished = true;
    }
    return { entries: [] };
  });
  const publications: Array<string | undefined> = [];
  const unregister = registerPreparedModelRuntimePublicationListener(({ phase }) => {
    if (phase === "published") {
      for (const cfg of [initial, latest]) {
        const snapshot = getPreparedModelRuntimeSnapshot(fixture.agentInput(agentId, cfg));
        if (snapshot) {
          publications.push(snapshot.config.messages?.responsePrefix);
        }
      }
    }
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let settled = false;
  const publication = refreshPreparedModelRuntimeSnapshots(initial, {
    gatewayLifecycle: true,
    startup: "background",
    catalogMode: "static",
  }).then(
    () => {
      settled = true;
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  let successor: Promise<void> | undefined;
  try {
    await withinTest(acquiring.promise, signal);
    const prepareSuccessor = vi.fn(() => latest);
    successor = refreshPreparedModelRuntimeSnapshots(prepareSuccessor, { catalogMode: "static" });
    void successor.catch(() => {});
    expect(oldSignal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(120_001);
    expect(prepareSuccessor).toHaveBeenCalledOnce();
    expect(retiredWorkFinished).toBe(false);
    expect(settled).toBe(false);
    expect(getPreparedModelRuntimeSnapshot(fixture.agentInput(agentId, latest))).toBeUndefined();
    finishRetiredWork.resolve();
    expect(await withinTest(publication, signal)).toBeInstanceOf(
      PreparedModelRuntimePublicationSupersededError,
    );
    await withinTest(successor, signal);
    expect(getPreparedModelRuntimeSnapshot(fixture.agentInput(agentId, latest))?.config).toBe(
      latest,
    );
    expect(publications).not.toContain("initial");
    expect(publications).toContain("latest");
  } finally {
    finishRetiredWork.resolve();
    await Promise.allSettled([publication, successor]);
    unregister();
    vi.useRealTimers();
  }
});

async function withInheritedProjection(
  signal: AbortSignal,
  scenario: {
    deferred: "first" | "second";
    earlyFailure?: boolean;
    queuedMs?: number;
    includePeer?: boolean;
    timeouts?: OpenClawConfig["timeouts"];
    onProjection?: (agentDir: string) => void;
  },
  run: (projection: {
    profile: (agentId: string, inherited?: boolean) => Promise<void>;
    waitForProfile: (agentId: string) => Promise<void>;
    snapshot: (agentId: string) => ReturnType<typeof getPreparedModelRuntimeSnapshot>;
    admission: () => ReturnType<typeof readAgentDatabaseAdmissionRefusal>;
    expectVisible: (agentId: string) => Promise<void>;
    readMetadata: (agentId?: string) => Promise<unknown>;
    beginShutdown: () => void;
    releaseStartup: (
      expected?: "agent-database-inspection-pending" | "agent-database-inspection-failed",
    ) => Promise<void>;
    preparation: Promise<unknown>;
    releaseProjection: (failProfile?: boolean) => Promise<void>;
    advanceConfig: () => void;
    stall: () => Promise<void>;
  }) => Promise<void>,
) {
  const inspected = createDeferredCore();
  await withDeferredAgents(
    scenario.includePeer
      ? ["peer", "first", "observer", "second"]
      : ["first", "observer", "second"],
    signal,
    async ({ context, env, config, prepared, advanceConfig, beginShutdown }) => {
      const { deferred } = scenario;
      const input = (agentId: string) => fixture.agentInput(agentId, config());
      const snapshot = (agentId: string) => getPreparedModelRuntimeSnapshot(input(agentId));
      const admission = () => readAgentDatabaseAdmissionRefusal(deferred, { env });
      const waitForProfile = (agentId: string) => {
        const pending = getPendingPreparedModelRuntimeReplacement(input(agentId));
        expect(pending).toBeDefined();
        return withinTest(pending!, signal);
      };
      const profile = (agentId: string, inherited = false) => {
        fixture.mocks.mutationListener!({
          agentDir: fixture.state.agentDir(agentId),
          affectsInheritedStores: inherited,
        });
        return waitForProfile(agentId);
      };
      const firstRead = createDeferredCore();
      const resume = createDeferredCore();
      const replacing = createDeferredCore();
      const projecting = createDeferredCore();
      const unblock = createDeferredCore();
      const published = createDeferredCore();
      const sidecars = createGatewaySidecarStopOwner();
      const sibling = deferred === "first" ? "second" : "first";
      context.broadcast = (event) => {
        if (event === "chat.metadata.changed" && snapshot(sibling)) {
          published.resolve();
        }
      };
      const metadata = await createGatewayChatMetadataLifecycle({
        getConfig: config,
        log: context.logGateway,
      });
      const expectVisible = async (agentId: string) => {
        await withinTest(published.promise, signal);
        const result = await withinTest(
          metadata.readModelsList({
            agentId,
            params: { view: "configured", preparedOnly: true },
            includeManualSelection: false,
          }),
          signal,
        );
        expect(result?.models).toBeDefined();
      };
      const dir = fixture.state.agentDir("second");
      const writer = modelsJsonState.MODELS_JSON_STATE.writeQueue.enqueue(
        path.join(dir, "models.json"),
        () => unblock.promise,
      );
      const reads: Promise<unknown>[] = [writer];
      let interruptProjection = scenario.earlyFailure;
      let failProfile = false;
      const capture = modelsJsonState.captureModelsJsonSource;
      const spy = vi
        .spyOn(modelsJsonState, "captureModelsJsonSource")
        .mockImplementation((agentDir) => {
          scenario.onProjection?.(agentDir);
          if (agentDir === dir) {
            projecting.resolve();
            if (interruptProjection) {
              interruptProjection = false;
              return unblock.promise.then(() => {
                throw new Error("configured projection interrupted");
              });
            }
          }
          if (failProfile && agentDir === fixture.state.agentDir("first")) {
            failProfile = false;
            return Promise.reject(new Error("deferred profile projection interrupted"));
          }
          const source = capture(agentDir);
          reads.push(source);
          return source;
        });
      let invalidations = 0;
      const unregister = registerPreparedModelRuntimePublicationListener(({ phase }) => {
        if (phase === "invalidated" && ++invalidations === 2) {
          replacing.resolve();
        }
      });
      let startup: Promise<void> | undefined;
      try {
        await metadata.attachContext(context, sidecars.publish);
        let foreground = false;
        let metadataReady = false;
        startup = publishConfiguredModelRuntimeSnapshots({
          cfg: config(),
          getConfig: async () => {
            const original = config();
            firstRead.resolve();
            await resume.promise;
            return original;
          },
          workspaceDir: path.join(env.OPENCLAW_STATE_DIR!, "workspace"),
        }).then(async () => {
          foreground = true;
          await metadata.refresh();
          metadataReady = true;
        });
        void startup.catch(() => {});
        await withinTest(firstRead.promise, signal);
        await vi.advanceTimersByTimeAsync(1_000);
        inspected.resolve();
        await withinTest(replacing.promise, signal);
        if (scenario.queuedMs) {
          await vi.advanceTimersByTimeAsync(scenario.queuedMs);
        }
        resume.resolve();
        await withinTest(projecting.promise, signal);
        await run({
          advanceConfig,
          readMetadata: (agentId = "observer") => metadata.read({ agentId, includeModels: false }),
          beginShutdown,
          profile,
          waitForProfile,
          snapshot,
          admission,
          expectVisible,
          releaseStartup: async (expected = "agent-database-inspection-pending") => {
            await vi.advanceTimersByTimeAsync(119_001 - (scenario.queuedMs ?? 0));
            expect(foreground).toBe(true);
            expect(metadataReady).toBe(false);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(getPendingPreparedModelRuntimeReplacement()).toBeUndefined();
            await withinTest(startup!, signal);
            expect(admission()?.code).toBe(expected);
          },
          preparation: Promise.allSettled(prepared),
          releaseProjection: async (fail = false) => {
            failProfile = fail;
            unblock.resolve();
            await withinTest(Promise.allSettled([...prepared, startup]), signal);
            expect(failProfile).toBe(false);
          },
          stall: async () => {
            await vi.advanceTimersByTimeAsync(480_000);
            await withinTest(Promise.allSettled(prepared), signal);
            unblock.resolve();
          },
        });
      } finally {
        unblock.resolve();
        inspected.resolve();
        resume.resolve();
        unregister();
        spy.mockRestore();
        await Promise.allSettled([startup, ...prepared]);
        await Promise.allSettled(reads);
        await sidecars.stop();
      }
    },
    { inspection: { agentId: scenario.deferred, ready: inspected }, timeouts: scenario.timeouts },
  );
}

it.for(["first", "second"] as const)(
  "keeps the %s admission private after a sibling timeout",
  async (deferred, { signal }) => {
    using catalogs = vi.spyOn(refreshScope, "refreshCommittedProviderCatalogs");
    await withInheritedProjection(
      signal,
      { deferred },
      async ({ releaseStartup, stall, admission, snapshot, expectVisible }) => {
        await releaseStartup();
        expect(snapshot(deferred)).toBeUndefined();
        if (deferred === "second") {
          expect(getPreparedModelRuntimeStartupStatus()).toMatchObject({
            degraded: true,
            pendingAgents: ["second"],
          });
          await expectVisible("first");
        }
        await stall();
        if (deferred === "second") {
          expect(
            catalogs.mock.calls
              .flatMap(([owners]) =>
                [...owners].map((owner) => owner.input.agentId ?? owner.input.agentDir),
              )
              .toSorted(),
          ).toEqual(["first", "observer"]);
          expect(getPreparedModelRuntimeStartupStatus()).toEqual({
            degraded: false,
            pendingAgents: [],
          });
        }
        const refusal = admission();
        expect(refusal?.code).toBe("agent-database-inspection-failed");
        const reason = refusal?.reason;
        expect(reason).toContain("configured model projection");
        expect(reason).toContain("agent second");
        expect(reason).toContain("timed out");
        expect(snapshot(deferred)).toBeUndefined();
      },
    );
  },
);

it.for(["before", "after"] as const)(
  "holds profile changes %s grace until admission succeeds",
  async (timing, { signal }) => {
    await withInheritedProjection(
      signal,
      { deferred: "first" },
      async ({
        profile,
        snapshot,
        releaseStartup,
        releaseProjection,
        expectVisible,
        admission,
      }) => {
        const pending = timing === "before" ? profile("first") : undefined;
        await releaseStartup();
        const gate = pending ?? profile("first");
        const observer = vi.fn();
        const unregister = registerPreparedModelRuntimePublicationListener(({ phase }) => {
          if (phase === "published" && snapshot("observer")) {
            observer();
          }
        });
        using catalogs = vi.spyOn(refreshScope, "refreshCommittedProviderCatalogs");
        try {
          await profile("observer");
          await nextEventLoopTurn();
          expect(snapshot("observer")).toBeDefined();
          expect(snapshot("first")).toBeUndefined();
          expect(admission()?.code).toBe("agent-database-inspection-pending");
          expect(observer).toHaveBeenCalledOnce();
          expect(
            catalogs.mock.calls.map(([owners]) => [...owners].map((owner) => owner.input.agentId)),
          ).toEqual([["observer"]]);
        } finally {
          unregister();
        }
        await releaseProjection();
        await gate;
        expect(admission()).toBeUndefined();
        await expectVisible("second");
        await expectVisible("first");
      },
    );
  },
);

it.for(["default", "short"] as const)(
  "applies the %s deferred build timeout when a profile replaces the staged snapshot",
  async (setting, { signal }) => {
    const short = setting === "short";
    const updating = createDeferredCore();
    const agentDir = fixture.state.agentDir("first");
    let watching = false;
    await withInheritedProjection(
      signal,
      {
        deferred: "first",
        timeouts: short ? { "gateway.deferred-model-build": 60_000 } : undefined,
        onProjection: (dir) => {
          if (watching && dir === agentDir) {
            updating.resolve();
          }
        },
      },
      async ({ releaseStartup, profile, releaseProjection, snapshot, admission }) => {
        if (!short) {
          await releaseStartup();
        }
        const pending = profile("first").then(
          () => true,
          () => false,
        );
        const hold = createDeferredCore();
        const writer = modelsJsonState.MODELS_JSON_STATE.writeQueue.enqueue(
          path.join(agentDir, "models.json"),
          () => hold.promise,
        );
        watching = true;
        const finishing = releaseProjection();
        try {
          await withinTest(
            awaitGateBeforeSettlement(
              updating.promise,
              finishing,
              "Expected a deferred profile rebuild",
            ),
            signal,
          );
          await vi.advanceTimersByTimeAsync(short ? 59_999 : 130_000);
          expect(admission()?.code).toBe("agent-database-inspection-pending");
          expect(snapshot("first")).toBeUndefined();
          if (short) {
            await vi.advanceTimersByTimeAsync(1);
          }
        } finally {
          hold.resolve();
          await Promise.all([writer, finishing]);
        }
        expect(await pending).toBe(!short);
        if (short) {
          expect(admission()?.reason).toContain("timed out");
          expect(snapshot("first")).toBeUndefined();
        } else {
          expect(admission()).toBeUndefined();
          expect(snapshot("first")).toBeDefined();
        }
      },
    );
  },
);

it.for(["before", "after", "earlier"] as const)(
  "publishes the serving profile during a held admission rebuild (%s)",
  async (timing, { signal }) => {
    const agentDir = fixture.state.agentDir("first");
    const updating = createDeferredCore();
    let watching = false;
    await withInheritedProjection(
      signal,
      {
        deferred: "first",
        onProjection: (dir) => {
          if (watching && dir === agentDir) {
            updating.resolve();
          }
        },
      },
      async ({ releaseStartup, profile, releaseProjection, snapshot, admission }) => {
        if (timing === "after") {
          await releaseStartup();
        }
        using builds = vi.spyOn(runtimeBuild, "startSerializedSnapshotBuildBatch");
        let observer: Promise<void> | undefined;
        if (timing === "earlier") {
          observer = profile("observer");
          void observer.catch(() => {});
        }
        const first = profile("first");
        void first.catch(() => {});
        const hold = createDeferredCore();
        const writer = modelsJsonState.MODELS_JSON_STATE.writeQueue.enqueue(
          path.join(agentDir, "models.json"),
          () => hold.promise,
        );
        watching = true;
        const finishing = releaseProjection();
        try {
          await withinTest(
            awaitGateBeforeSettlement(
              updating.promise,
              finishing,
              "Expected a deferred profile rebuild",
            ),
            signal,
          );
          const previous = snapshot("observer");
          if (timing === "after") {
            expect(previous).toBeDefined();
          }
          if (!observer) {
            observer = profile("observer");
            void observer.catch(() => {});
          }
          expect(snapshot("observer")).toBeUndefined();
          if (timing !== "after") {
            await releaseStartup();
          }
          await nextEventLoopTurn();
          expect(
            builds.mock.calls.filter(
              ([candidates, , timeout]) =>
                timeout === 120_000 &&
                candidates.length === 1 &&
                candidates[0]?.input.agentId === "observer",
            ),
          ).toHaveLength(1);
          if (timing === "earlier") {
            // This build completed under adoption. Grace must release it without a second build.
            expect(snapshot("observer")).toBeDefined();
          }
          await Promise.all([observer, expectDispatch(signal, "observer")]);
          expect(snapshot("observer")).toBeDefined();
          expect(snapshot("observer")).not.toBe(previous);
          expect(snapshot("first")).toBeUndefined();
          expect(admission()?.code).toBe("agent-database-inspection-pending");
        } finally {
          hold.resolve();
          await Promise.all([writer, finishing]);
          await Promise.allSettled([first, observer]);
        }
        await first;
        expect(admission()).toBeUndefined();
        await expectDispatch(signal, "first");
        await expectDispatch(signal, "observer");
      },
    );
  },
);

it.for(["before", "after"] as const)(
  "rejects a profile change %s grace when its deferred owner times out",
  async (timing, { signal }) => {
    await withInheritedProjection(
      signal,
      { deferred: "first" },
      async ({ profile, waitForProfile, snapshot, releaseStartup, stall, admission }) => {
        const pending = timing === "before" ? profile("first") : undefined;
        await releaseStartup();
        await pending;
        const gate = pending ? waitForProfile("first") : profile("first");
        const rejected = expect(gate).rejects.toThrow("timed out");
        await profile("observer");
        expect(snapshot("first")).toBeUndefined();
        await stall();
        expect(admission()?.reason).toContain("timed out");
        await rejected;
        expect(snapshot("first")).toBeUndefined();
      },
    );
  },
);

it.for(["waiting", "rejected", "restored", "ready"] as const)(
  "settles %s chat metadata when startup loses admission after grace",
  async (state, { signal }) => {
    await withInheritedProjection(
      signal,
      { deferred: "first", earlyFailure: true },
      async ({
        profile,
        readMetadata,
        beginShutdown,
        releaseStartup,
        releaseProjection,
        snapshot,
      }) => {
        await releaseStartup();
        const waiting = state === "waiting" || state === "rejected";
        const profileFailure = profile("first", waiting).catch((error: unknown) => error);
        if (state === "restored") {
          await profile("observer");
          await nextEventLoopTurn();
        }
        const phases: string[] = [];
        const unregister = registerPreparedModelRuntimePublicationListener(({ phase }) => {
          if (phase === "failed" || phase === "published") {
            phases.push(phase);
          }
        });
        try {
          let result: unknown;
          const reading = readMetadata().then(
            () => {
              result = "published";
            },
            (error: unknown) => {
              result = error;
            },
          );
          if (state === "restored") {
            await withinTest(reading, signal);
          } else {
            await nextEventLoopTurn();
          }
          if (waiting) {
            expect(result).toBeUndefined();
          } else {
            expect(snapshot("observer")).toBeDefined();
            expect(snapshot("first")).toBeUndefined();
            expect(result).toBe("published");
            await reading;
          }
          if (state !== "rejected") {
            beginShutdown();
          }
          await releaseProjection();
          const failure = await profileFailure;
          expect(failure).toBeInstanceOf(Error);
          await nextEventLoopTurn();
          if (waiting) {
            expect(result).toBe(failure);
            await reading;
            expect(phases).toEqual(["failed"]);
          } else {
            expect(phases).toEqual([]);
            expect(await withinTest(readMetadata(), signal)).toBeDefined();
          }
          expect(snapshot("first")).toBeUndefined();
        } finally {
          unregister();
        }
      },
    );
  },
);

it.for(["stall", "recover", "scheduled"] as const)(
  "keeps observer metadata readable when a separate profile fails during held admission (%s)",
  async (mode, { signal }) => {
    if (mode === "scheduled") {
      vi.spyOn(gatewayResourceProfile, "getResourceProfile").mockReturnValue("lean");
    }
    let rejectFirst = false;
    await withInheritedProjection(
      signal,
      {
        deferred: "second",
        onProjection: (dir) => {
          if (rejectFirst && dir === fixture.state.agentDir("first")) {
            rejectFirst = false;
            throw new Error("independent profile projection failed");
          }
        },
      },
      async ({
        profile,
        readMetadata,
        releaseStartup,
        snapshot,
        admission,
        stall,
        releaseProjection,
      }) => {
        await releaseStartup();
        using catalogs = vi.spyOn(refreshScope, "refreshCommittedProviderCatalogs");
        const held = profile("second").catch((error: unknown) => error);
        rejectFirst = true;
        const rejected = expect(profile("first")).rejects.toThrow(
          "independent profile projection failed",
        );
        const waiting = withinTest(readMetadata(), signal);
        await Promise.all([rejected, expect(waiting).resolves.toBeDefined()]);
        expect(await withinTest(readMetadata(), signal)).toBeDefined();
        expect(snapshot("observer")).toBeDefined();
        expect(snapshot("first")).toBeUndefined();
        expect(snapshot("second")).toBeUndefined();
        expect(admission()?.code).toBe("agent-database-inspection-pending");
        expect(getPreparedModelRuntimeStartupStatus()?.pendingAgents.toSorted()).toEqual([
          "first",
          "second",
        ]);
        expect(catalogs).not.toHaveBeenCalled();
        if (mode === "stall") {
          await stall();
          expect(await held).toBeInstanceOf(Error);
        } else {
          if (mode === "scheduled") {
            for (const attempt of [1, 2]) {
              if (attempt === 2) {
                rejectFirst = true;
                await expect(profile("first")).rejects.toThrow(
                  "independent profile projection failed",
                );
              }
              await withinTest(
                ensureGatewayPreparedModelRuntimeReady({ agentId: "first", demand: "scheduled" }),
                signal,
              );
              expect(snapshot("first")).toBeDefined();
            }
          }
          await expectDispatch(signal, "first");
          expect(snapshot("first")).toBeDefined();
          expect(snapshot("observer")).toBeDefined();
          expect(admission()?.code).toBe("agent-database-inspection-pending");
          await releaseProjection();
          expect(admission()).toBeUndefined();
          expect(await held).toBeUndefined();
          await expectDispatch(signal, "second");
        }
      },
    );
  },
);

it("restores observer metadata when a shared profile remains held after grace", async ({
  signal,
}) => {
  let shared = false;
  await withInheritedProjection(
    signal,
    {
      deferred: "first",
      includePeer: true,
      onProjection: (agentDir) => {
        if (!shared && agentDir === fixture.state.agentDir("first")) {
          shared = true;
          fixture.mocks.mutationListener!({
            affectsInheritedStores: true,
            profileSetChanged: false,
          });
        }
      },
    },
    async ({
      releaseStartup,
      readMetadata,
      waitForProfile,
      profile,
      admission,
      stall,
      snapshot,
    }) => {
      await releaseStartup();
      expect(shared).toBe(true);
      expect(snapshot("observer")).toBeDefined();
      const held = ["peer", "first"].map((id) =>
        expect(waitForProfile(id)).rejects.toThrow("timed out"),
      );
      const next = expect(profile("peer")).rejects.toThrow("timed out");
      await withinTest(readMetadata(), signal);
      expect(snapshot("peer")).toBeUndefined();
      expect(snapshot("first")).toBeUndefined();
      expect(admission()?.code).toBe("agent-database-inspection-pending");
      await stall();
      await Promise.all([...held, next]);
      expect(await withinTest(readMetadata(), signal)).toBeDefined();
      await expectDispatch(signal, "observer");
    },
  );
});

it("publishes independent profile changes while another agent's admission is pending", async ({
  signal,
}) => {
  await withInheritedProjection(
    signal,
    { deferred: "second" },
    async ({ profile, releaseStartup, stall, snapshot, expectVisible }) => {
      const pending = profile("first");
      await releaseStartup();
      await pending;
      await expectVisible("first");
      expect(snapshot("second")).toBeUndefined();
      await stall();
    },
  );
});

it.for(["shared", "unrelated"] as const)(
  "keeps %s profile owners recoverable after admission fails",
  async (mode, { signal }) => {
    const earlyFailure = mode === "unrelated";
    await withInheritedProjection(
      signal,
      { deferred: "first", earlyFailure },
      async ({ profile, admission, snapshot, releaseStartup, releaseProjection, stall }) => {
        const pending = (earlyFailure ? profile("observer") : profile("first", true)).catch(
          () => undefined,
        );
        if (earlyFailure) {
          await releaseProjection();
          expect(admission()?.reason).toContain("configured projection interrupted");
        } else {
          await releaseStartup();
          await stall();
          expect(admission()?.reason).toContain("timed out");
        }
        await pending;
        await withinTest(ensureGatewayPreparedModelRuntimeReady({ agentId: "observer" }), signal);
        expect(snapshot("observer")).toBeDefined();
        expect(snapshot("first")).toBeUndefined();
      },
    );
  },
);

async function expectDispatch(signal: AbortSignal, agentId: string) {
  const leases: PreparedModelRuntimeLease[] = [];
  try {
    const runtime = await withinTest(
      loadPublishedGatewayReplyDispatchRuntime({
        agentId,
        abortSignal: signal,
        onRuntimeLease: (lease) => leases.push(lease),
      }),
      signal,
    );
    expect(runtime?.agentId).toBe(agentId);
    expect(leases).toHaveLength(1);
    return runtime?.config.logging?.level;
  } finally {
    await Promise.all(leases.map((lease) => lease[Symbol.asyncDispose]()));
  }
}

it.for([
  "commits",
  "commits after the independent profile times out",
  "fails before the independent profile times out",
  "fails",
  "fails with a pre-grace profile",
  "reloads during pre-grace profile replay",
  "shuts down during pre-grace profile replay",
  "shuts down during post-grace profile replay",
  "fails with another pending agent",
] as const)(
  "settles an independent profile when deferred admission %s",
  async (outcome, { signal }) => {
    const reload = outcome === "reloads during pre-grace profile replay";
    const cancelAdopted = outcome === "shuts down during pre-grace profile replay";
    const shutdown = cancelAdopted || outcome === "shuts down during post-grace profile replay";
    const beforeGrace = reload || cancelAdopted || outcome === "fails with a pre-grace profile";
    const partial = outcome === "fails with another pending agent";
    const lateFailure = outcome === "fails before the independent profile times out";
    const profileTimeout = outcome === "commits after the independent profile times out";
    const reject = outcome !== "commits" && !profileTimeout;
    const deferred = reject && !partial ? "second" : "first";
    const refresh = vi.spyOn(configuredRefresh, "refreshPreparedModelRuntimeSnapshotsNow");
    const updating = createDeferredCore();
    let watching = false;
    await withInheritedProjection(
      signal,
      {
        deferred,
        earlyFailure: reject,
        onProjection: (dir) => {
          if (watching && dir === fixture.state.agentDir("observer")) {
            updating.resolve();
          }
        },
      },
      async ({
        readMetadata,
        releaseStartup,
        profile,
        waitForProfile,
        releaseProjection,
        advanceConfig,
        preparation,
        snapshot,
        admission,
      }) => {
        if (!beforeGrace) {
          await releaseStartup();
          expect(snapshot("observer")).toBeDefined();
          expect(snapshot(deferred)).toBeUndefined();
        }
        const hold = createDeferredCore();
        const writer = modelsJsonState.MODELS_JSON_STATE.writeQueue.enqueue(
          path.join(fixture.state.agentDir("observer"), "models.json"),
          () => hold.promise,
        );
        watching = true;
        let settled = false;
        let republished = false;
        let replayStatus: ReturnType<typeof getPreparedModelRuntimeStartupStatus>;
        const unregister = registerPreparedModelRuntimePublicationListener(({ phase }) => {
          if (phase === "published" && snapshot("observer")) {
            republished = true;
            if (!snapshot(deferred)) {
              replayStatus = getPreparedModelRuntimeStartupStatus();
            }
          }
        });
        let independent: Promise<void> | undefined;
        let finishing: Promise<void> | undefined;
        try {
          const pending = profile("observer");
          if (beforeGrace) {
            await releaseStartup();
            await pending;
          }
          independent = (beforeGrace ? waitForProfile("observer") : pending).finally(() => {
            settled = true;
          });
          await withinTest(
            awaitGateBeforeSettlement(
              updating.promise,
              independent,
              "expected a blocked profile publication",
            ),
            signal,
          );
          if (shutdown) {
            expect(snapshot("observer")).toBeUndefined();
            republished = false;
            const cancelled = expect(independent).rejects.toThrow(/shutdown|superseded/);
            cancelPreparedModelRuntimeRefresh();
            hold.resolve();
            await Promise.all([writer, cancelled]);
            await nextEventLoopTurn();
            expect(snapshot("observer")).toBeUndefined();
            expect(republished).toBe(false);
            return;
          }
          if (reload) {
            advanceConfig();
            republished = false;
            hold.resolve();
            await Promise.all([writer, independent, withinTest(preparation, signal)]);
            await nextEventLoopTurn();
            expect(republished).toBe(true);
            expect(snapshot("observer")?.config.logging?.level).toBe("debug");
            expect(snapshot("second")).toBeUndefined();
            expect(admission()?.code).toBe("agent-database-inspection-failed");
            return;
          }
          const index = refresh.mock.calls.findIndex(
            ([, options]) => options.startup === "background",
          );
          const batch = refresh.mock.results[index];
          if (batch?.type !== "return") {
            throw new Error("expected a background configuration batch");
          }
          finishing = releaseProjection();
          void finishing.catch(() => {});
          if (reject) {
            await finishing;
            expect(admission()?.code).toBe("agent-database-inspection-failed");
            expect(getPreparedModelRuntimeStartupStatus()).toMatchObject({
              degraded: true,
              pendingAgents: partial ? ["observer", "second"] : ["observer"],
            });
          } else {
            await withinTest(batch.value, signal);
            await nextEventLoopTurn();
            expect(admission()?.code).toBe("agent-database-inspection-pending");
            expect(snapshot("second")).toBeDefined();
            expect(getPreparedModelRuntimeStartupStatus()).toMatchObject({
              degraded: true,
              pendingAgents: ["first", "observer"],
            });
          }
          expect(settled).toBe(false);
          expect(snapshot("observer")).toBeUndefined();
          expect(snapshot(deferred)).toBeUndefined();
          if (profileTimeout || lateFailure) {
            if (lateFailure) {
              expect(await withinTest(readMetadata("first"), signal)).toBeDefined();
            }
            const expired = expect(independent).rejects.toThrow("timed out");
            await vi.advanceTimersByTimeAsync(120_001);
            await Promise.all([expired, finishing]);
            if (lateFailure) {
              expect(admission()?.code).toBe("agent-database-inspection-failed");
              expect(snapshot(deferred)).toBeUndefined();
              expect(await withinTest(readMetadata("first"), signal)).toBeDefined();
            } else {
              expect(admission()).toBeUndefined();
              expect(snapshot(deferred)).toBeDefined();
            }
            expect(snapshot("observer")).toBeUndefined();
            expect(getPreparedModelRuntimeStartupStatus()).toMatchObject({
              degraded: true,
              pendingAgents: ["observer"],
            });
            await expectDispatch(signal, lateFailure ? "first" : deferred);
            hold.resolve();
            await writer;
            await expectDispatch(signal, "observer");
            expect(snapshot("observer")).toBeDefined();
            expect(getPreparedModelRuntimeStartupStatus()).toBeUndefined();
            return;
          }
          republished = false;
        } finally {
          hold.resolve();
          await Promise.allSettled([writer, independent, finishing]);
          await nextEventLoopTurn();
          unregister();
        }
        await Promise.all([writer, independent, finishing]);
        expect(republished).toBe(true);
        if (!reject) {
          expect(replayStatus).toMatchObject({ degraded: true, pendingAgents: ["first"] });
        }
        const status = getPreparedModelRuntimeStartupStatus();
        if (partial) {
          expect(status).toMatchObject({ degraded: true, pendingAgents: ["second"] });
        } else {
          expect(status).toEqual({ degraded: false, pendingAgents: [] });
        }
        if (reject) {
          expect(admission()?.code).toBe("agent-database-inspection-failed");
          expect(snapshot(deferred)).toBeUndefined();
        } else {
          expect(admission()).toBeUndefined();
          expect(snapshot(deferred)).toBeDefined();
        }
        expect(snapshot("observer")).toBeDefined();
        await expectDispatch(signal, "observer");
      },
    );
  },
);

it.for(["observer", "second"] as const)(
  "settles an independent %s profile queued during failed admission replay",
  async (agentId, { signal }) => {
    using catalogs = vi.spyOn(refreshScope, "refreshCommittedProviderCatalogs");
    let duringReplay: (() => void) | undefined;
    const updating = createDeferredCore();
    let independent: Promise<void> | undefined;
    await withInheritedProjection(
      signal,
      {
        deferred: "first",
        onProjection: (dir) => {
          if (dir === fixture.state.agentDir("first")) {
            duringReplay?.();
          } else if (independent && dir === fixture.state.agentDir(agentId)) {
            updating.resolve();
          }
        },
      },
      async ({ releaseStartup, profile, releaseProjection, snapshot, admission, readMetadata }) => {
        await releaseStartup();
        const rejected = profile("first").then(
          () => false,
          () => true,
        );
        const hold = createDeferredCore();
        let writer: Promise<unknown> | undefined;
        let waiting: Promise<unknown> | undefined;
        duringReplay = () => {
          duringReplay = undefined;
          writer = modelsJsonState.MODELS_JSON_STATE.writeQueue.enqueue(
            path.join(fixture.state.agentDir(agentId), "models.json"),
            () => hold.promise,
          );
          independent = profile(agentId);
          void independent.catch(() => {});
          if (agentId === "second") {
            waiting = readMetadata();
            void waiting.catch(() => {});
          }
        };
        const finishing = releaseProjection(true);
        try {
          await withinTest(
            awaitGateBeforeSettlement(
              updating.promise,
              finishing,
              "Expected a blocked independent replay",
            ),
            signal,
          );
          expect(await rejected).toBe(true);
          expect(independent).toBeDefined();
          if (agentId === "second") {
            expect(await withinTest(waiting!, signal)).toBeDefined();
            expect(await withinTest(readMetadata(), signal)).toBeDefined();
          }
        } finally {
          hold.resolve();
          await writer;
          await finishing;
        }
        await independent;
        await nextEventLoopTurn();
        expect(
          catalogs.mock.calls
            .flatMap(([owners]) =>
              [...owners].map((owner) => owner.input.agentId ?? owner.input.agentDir),
            )
            .toSorted(),
        ).toEqual(["observer", "second"]);
        expect(admission()?.reason).toContain("deferred profile projection interrupted");
        expect(snapshot("first")).toBeUndefined();
        expect(snapshot("observer")).toBeDefined();
        await expectDispatch(signal, "observer");
      },
    );
  },
);

it("discards a late sibling projection during database cleanup after a timeout", async ({
  signal,
}) => {
  const builds = vi.spyOn(runtimeBuild, "startSerializedSnapshotBuildBatch");
  const captures = vi.spyOn(
    await import("../state/openclaw-agent-execution.js"),
    "captureOpenClawAgentDatabaseExecution",
  );
  const closing = createDeferredCore();
  const finish = createDeferredCore();
  await withInheritedProjection(
    signal,
    { deferred: "first" },
    async ({ releaseStartup, releaseProjection, admission, snapshot, preparation }) => {
      await releaseStartup();
      const index = builds.mock.calls.findIndex((call) => call[2] === 600_000);
      const batch = builds.mock.results[index];
      if (batch?.type !== "return") {
        throw new Error("Expected a deferred startup build");
      }
      const opened = captures.mock.calls.findIndex(([input]) => input.agentId === "first");
      const execution = captures.mock.results[opened];
      if (execution?.type !== "return") {
        throw new Error("Expected an open agent database");
      }
      const release = execution.value.release.bind(execution.value);
      vi.spyOn(execution.value, "release").mockImplementationOnce(async () => {
        closing.resolve();
        await finish.promise;
        await release();
      });
      let projection: Promise<void> | undefined;
      try {
        await vi.advanceTimersByTimeAsync(480_000);
        await withinTest(
          awaitGateBeforeSettlement(
            closing.promise,
            preparation,
            "Database closed without releasing the captured execution",
          ),
          signal,
        );
        expect(admission()?.reason).toContain("timed out");
        expect(admission()?.reason).toContain("agent second");
        projection = releaseProjection();
        await withinTest(batch.value.completion, signal);
        expect(snapshot("second")).toBeUndefined();
      } finally {
        finish.resolve();
        await projection;
      }
      expect(snapshot("first")).toBeUndefined();
      await expectDispatch(signal, "observer");
      await expectDispatch(signal, "second");
      expect(snapshot("second")).toBeDefined();
    },
  );
});

it.for(["finish", "stall"] as const)(
  "starts the deferred model budget after waiting for foreground work (%s)",
  async (outcome, { signal }) => {
    await withInheritedProjection(
      signal,
      { deferred: "second", queuedMs: 60_000 },
      async ({
        releaseStartup,
        advanceConfig,
        releaseProjection,
        admission,
        preparation,
        snapshot,
      }) => {
        await releaseStartup();
        advanceConfig();
        await vi.advanceTimersByTimeAsync(59_998);
        const pending = admission()?.code;
        if (outcome === "stall") {
          await vi.advanceTimersByTimeAsync(2);
          await withinTest(preparation, signal);
          await releaseProjection();
          expect(admission()?.reason).toContain("timed out");
          expect(snapshot("second")).toBeUndefined();
        } else {
          const retry = createDeferredCore();
          const sleep = backoff.sleepWithAbort;
          using _ = vi.spyOn(backoff, "sleepWithAbort").mockImplementation((...args) => {
            const timer = sleep(...args);
            if (args[0] === 500) {
              retry.resolve();
            }
            return timer;
          });
          const settled = releaseProjection();
          await withinTest(
            awaitGateBeforeSettlement(
              retry.promise,
              settled,
              "Publication settled without retrying the new config",
            ),
            signal,
          );
          await vi.advanceTimersByTimeAsync(500);
          await settled;
          expect(admission()).toBeUndefined();
          expect(snapshot("second")?.config.logging?.level).toBe("debug");
        }
        expect(pending).toBe("agent-database-inspection-pending");
      },
    );
  },
);

it("releases adopted waits at grace after a config-only reload", async ({ signal }) => {
  await withInheritedProjection(
    signal,
    { deferred: "first" },
    async ({ profile, advanceConfig, releaseStartup, snapshot, admission }) => {
      const adopted = profile("first");
      void adopted.catch(() => {});
      advanceConfig();
      await releaseStartup("agent-database-inspection-failed");
      await adopted;
      expect(snapshot("observer")?.config.logging?.level).toBe("debug");
      expect(admission()?.code).toBe("agent-database-inspection-failed");
      expect(snapshot("first")).toBeUndefined();
    },
  );
});

it.for(["first", "second"] as const)(
  "does not revive a failed %s admission after a config-only reload during startup",
  async (deferred, { signal }) => {
    await withInheritedProjection(
      signal,
      { deferred },
      async ({
        releaseStartup,
        advanceConfig,
        preparation,
        releaseProjection,
        profile,
        admission,
        snapshot,
      }) => {
        await releaseStartup();
        advanceConfig();
        expect(snapshot("observer")?.config.logging?.level).toBe("debug");
        await withinTest(preparation, signal);
        await releaseProjection();
        expect(admission()?.reason).toContain("timed out");
        if (deferred === "first") {
          expect(getPreparedModelRuntimeStartupStatus()).toMatchObject({
            degraded: true,
            pendingAgents: ["second"],
          });
          expect(snapshot("second")).toBeUndefined();
          expect(await expectDispatch(signal, "second")).toBe("debug");
          expect(snapshot("second")?.config.logging?.level).toBe("debug");
          expect(admission()?.code).toBe("agent-database-inspection-failed");
          expect(snapshot(deferred)).toBeUndefined();
        } else {
          expect(getPreparedModelRuntimeStartupStatus()).toEqual({
            degraded: false,
            pendingAgents: [],
          });
        }
        expect(snapshot("observer")?.config.logging?.level).toBe("debug");
        expect(await expectDispatch(signal, "observer")).toBe("debug");
        await profile("observer", true);
        expect(snapshot("observer")).toBeDefined();
        expect(snapshot(deferred)).toBeUndefined();
      },
    );
  },
);

it.for(["projection", "profile"] as const)(
  "does not replay a rejected admission on a later profile change (%s)",
  async (phase, { signal }) => {
    const earlyFailure = phase === "projection";
    await withInheritedProjection(
      signal,
      { deferred: "first", earlyFailure },
      async ({ profile, snapshot, releaseStartup, releaseProjection, admission }) => {
        if (!earlyFailure) {
          await releaseStartup();
        }
        const pending = profile("first").then(
          () => true,
          () => false,
        );
        if (earlyFailure) {
          expect(getPreparedModelRuntimeStartupStatus()?.pendingAgents).toContain("first");
        } else {
          await profile("observer");
        }
        await releaseProjection(!earlyFailure);
        expect(await pending).toBe(false);
        expect(admission()?.reason).toContain(
          earlyFailure
            ? "configured projection interrupted"
            : "deferred profile projection interrupted",
        );
        if (earlyFailure) {
          expect(getPreparedModelRuntimeStartupStatus()?.pendingAgents).not.toContain("first");
          await expectDispatch(signal, "observer");
          expect(snapshot("observer")).toBeDefined();
          await profile("observer");
        } else {
          expect(snapshot("second")).toBeDefined();
        }
        expect(snapshot("first")).toBeUndefined();
        await profile("observer", true);
        expect(snapshot("observer")).toBeDefined();
        expect(snapshot("first")).toBeUndefined();
      },
    );
  },
);
