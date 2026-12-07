import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, assert, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot, type OpenClawConfig } from "../config/config.js";
import * as hostMemory from "../infra/host-memory.js";
import * as packageRoot from "../infra/openclaw-root.js";
import * as metadataState from "../plugins/current-plugin-metadata-state.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { WORKER_BUNDLE_ARTIFACT_PATHS } from "../shared/worker-bundle-hash.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import * as version from "../version.js";
import { loadGatewayWorkerEnvironmentStartupState } from "./server-worker-environment-startup.js";
import { createWorkerStartupRuntime } from "./server-worker-environment-startup.runtime.test-support.js";
import { withGatewayWorkerEnvironmentStartupState } from "./server-worker-environment-startup.state.test-support.js";
import type { NodeBootstrapArtifactWorkerTasks } from "./worker-environments/node-bootstrap-artifact-contract.js";
import {
  buildId,
  useNodeBootstrapArtifactFixtures,
  write,
} from "./worker-environments/node-bootstrap-artifact.test-support.js";
import * as serviceModule from "./worker-environments/service.js";

const construction = vi.hoisted(() => ({ kinds: [] as string[] }));
// mock-isolation: replace only worker transport; both archive builders and their caches run normally.
vi.mock("./worker-environments/node-bootstrap-artifact-worker.js", () => ({
  prepareNodeArtifactInWorker: async (
    kind: keyof NodeBootstrapArtifactWorkerTasks,
    input: NodeBootstrapArtifactWorkerTasks[keyof NodeBootstrapArtifactWorkerTasks]["input"],
  ) => {
    construction.kinds.push(kind);
    if ("temporaryRoot" in input) {
      const { prepareNodeBootstrapArtifact } =
        await import("./worker-environments/node-bootstrap-artifact-build.js");
      return prepareNodeBootstrapArtifact(input.options, input.temporaryRoot);
    }
    const { prepareWorkerBundle } = await import("./worker-environments/bundle.js");
    return prepareWorkerBundle(input);
  },
}));

const { fixture, tempDirs } = useNodeBootstrapArtifactFixtures();
afterEach(() => {
  vi.restoreAllMocks();
  construction.kinds.length = 0;
});

function createRegistry() {
  const registry = createEmptyPluginRegistry();
  registry.workerProviders.set("cloud", {
    pluginId: "cloud",
    source: "/synthetic/cloud.js",
    provider: {
      id: "cloud",
      requiresNodeEnrollment: true,
      supportedExecutionModes: ["worker-turn"],
      resolveAllocation: async () => ({ leaseId: "unused", sharedHost: false }),
      provision: async () => {
        throw new Error("warmup must not allocate");
      },
      inspect: async () => ({ status: "unknown" }),
      destroy: async () => {},
    },
  });
  return registry;
}

it("prepares immutable archives after startup so the first dispatch builds nothing", async () => {
  const installation = await fixture("package");
  await fs.rm(path.join(installation.packageRoot, "dist/worker-artifacts"), { recursive: true });
  await write(installation.packageRoot, "dist/entry.js", 'console.log("synthetic node runtime");');
  for (const file of WORKER_BUNDLE_ARTIFACT_PATHS) {
    await write(installation.packageRoot, `dist/worker/${file}`, `// synthetic ${file}\n`);
  }
  vi.spyOn(packageRoot, "resolveOpenClawPackageRootSync").mockReturnValue(installation.packageRoot);
  vi.spyOn(version, "resolveRuntimeServiceBuildId").mockReturnValue(buildId);
  vi.spyOn(metadataState, "getGatewayPluginMetadataSnapshot").mockReturnValue(
    createPluginMetadataSnapshotFixture({ plugins: [] }),
  );
  vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  const factory = vi.spyOn(serviceModule, "createWorkerEnvironmentService");
  const samples: Array<{
    mode: "cold" | "prewarmed";
    admissionMs: number;
    preparationMs: number;
    cpuMs: number;
    foregroundConstructions: number;
    totalConstructions: number;
  }> = [];
  // Interleave five cold/prewarmed pairs with identical package bytes and fresh disk caches.
  for (let sample = 0; sample < 10; sample++) {
    await withGatewayWorkerEnvironmentStartupState(
      tempDirs.make("artifact-warmup-state-"),
      async () => {
        setRuntimeConfigSnapshot({
          cloudWorkers: { profiles: { project: { provider: "cloud" } } },
        });
        const clock = createGatewaySchedulerClock();
        const runtime = await createWorkerStartupRuntime(
          await loadGatewayWorkerEnvironmentStartupState(),
          createRegistry,
          { scheduler: createTestGatewayScheduler(clock.clock) },
        );
        try {
          const prepare = factory.mock.calls.at(-1)?.[0].prepareNodeArtifacts;
          assert(prepare);
          const initial = construction.kinds.length;
          // The maintenance wake is outside startup's readiness promise.
          expect(initial).toBe(sample * 2);
          const mode = sample % 2 === 0 ? "cold" : "prewarmed";
          const cpu = process.cpuUsage();
          const preparationStarted = performance.now();
          if (mode === "prewarmed") {
            await clock.advanceBy(0);
          }
          const beforeDispatch = construction.kinds.length;
          const started = performance.now();
          const admitted = await prepare({ executionMode: "worker-turn", install: "bundle" });
          const usedCpu = process.cpuUsage(cpu);
          samples.push({
            mode,
            admissionMs: performance.now() - started,
            preparationMs: performance.now() - preparationStarted,
            cpuMs: (usedCpu.user + usedCpu.system) / 1000,
            foregroundConstructions: construction.kinds.length - beforeDispatch,
            totalConstructions: construction.kinds.length - initial,
          });
          expect(admitted.artifacts).toMatchObject({ enabledPluginIds: [] });
          expect(await prepare({ executionMode: "worker-turn", install: "bundle" })).toEqual(
            admitted,
          );
        } finally {
          await runtime.workerEnvironmentService?.stop();
        }
      },
    );
  }
  console.log("artifact warmup same-input samples", JSON.stringify(samples));
  for (const sample of samples) {
    expect(sample.totalConstructions).toBe(2);
    expect(sample.foregroundConstructions).toBe(sample.mode === "cold" ? 2 : 0);
  }
});

it.each<NonNullable<NonNullable<OpenClawConfig["cloudWorkers"]>["profiles"]>>([
  {},
  { local: { provider: "device", settings: { device: "paired" } } },
])("does no artifact work without a configured cloud node profile (%j)", async (profiles) => {
  await withGatewayWorkerEnvironmentStartupState(
    tempDirs.make("artifact-warmup-disabled-"),
    async () => {
      setRuntimeConfigSnapshot({ cloudWorkers: { profiles } });
      const clock = createGatewaySchedulerClock();
      const runtime = await createWorkerStartupRuntime(
        await loadGatewayWorkerEnvironmentStartupState(),
        createRegistry,
        { scheduler: createTestGatewayScheduler(clock.clock) },
      );
      try {
        await clock.advanceBy(0);
        expect(construction.kinds).toEqual([]);
      } finally {
        await runtime.workerEnvironmentService?.stop();
      }
    },
  );
});

it("cancels a queued warmup when the worker runtime stops", async () => {
  await withGatewayWorkerEnvironmentStartupState(
    tempDirs.make("artifact-warmup-cancel-"),
    async () => {
      setRuntimeConfigSnapshot({ cloudWorkers: { profiles: { project: { provider: "cloud" } } } });
      const clock = createGatewaySchedulerClock();
      const runtime = await createWorkerStartupRuntime(
        await loadGatewayWorkerEnvironmentStartupState(),
        createRegistry,
        { scheduler: createTestGatewayScheduler(clock.clock) },
      );
      await runtime.workerEnvironmentService?.stop();
      await clock.advanceBy(0);
      expect(construction.kinds).toEqual([]);
    },
  );
});
