// Gateway pre-claim owner benchmark: real source admission, GitHub HTTP and SQLite
// READY reserve claim. No provider allocation, node bind, or session-target admission.
// Uses anonymous public reads; never reads the operator's GitHub credentials.
// Run on baseline/candidate, alternating at least five samples per arm:
// node --import ./scripts/tsx.mjs scripts/perf/worker-workspace-preparation-measure.ts \
//   --state-dir <fresh-directory> --commit <public-openclaw-commit> --samples 5
// For ABAB in one process, materialize the base revision's provider-intent.ts beside
// that module under a temporary name, then pass its path with --baseline-module.
// Each sample starts a fresh intent owner: READY omits machine/OS selectors and
// dispatch explicitly selects their defaults, matching Control UI dispatch.
// Win: warm preparation p50/p95 <=200ms, no immutable metadata HTTP on the warm path,
// and an exact READY reserve claimed for every sample. Cold admission is separate.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdirSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type { WorkerProviderPreparedIntent } from "../../src/gateway/worker-environments/preparation-identity.js";
import type { WorkerProvider } from "../../src/plugins/types.js";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    commit: { type: "string" },
    samples: { type: "string", default: "5" },
    "baseline-module": { type: "string" },
  },
});
assert(values["state-dir"] && values.commit, "Supply --state-dir and --commit");
assert(/^[a-f0-9]{40}$/u.test(values.commit), "--commit must be a full public commit SHA");
const samples = Number(values.samples);
assert(Number.isSafeInteger(samples) && samples > 0);
const root = path.resolve(values["state-dir"]);
const trackedFiles = execFileSync("git", ["ls-tree", "-r", "--format=x", values.commit], {
  encoding: "utf8",
})
  .trim()
  .split("\n").length;
mkdirSync(root, { mode: 0o700 });
process.env.OPENCLAW_STATE_DIR = root;
process.env.OPENCLAW_CONFIG_PATH = path.join(root, "openclaw.json");
const config: OpenClawConfig = {
  agents: { entries: { main: { workspace: path.join(root, "workspace") } } },
  cloudWorkers: { profiles: { bench: { provider: "bench", settings: {} } } },
};
const [runtimeConfig, database, stores, placementsModule, intentsModule, lifecycle] =
  await Promise.all([
    import("../../src/config/runtime-snapshot.js"),
    import("../../src/state/openclaw-state-db.js"),
    import("../../src/gateway/worker-environments/store.js"),
    import("../../src/gateway/worker-environments/placement-store.js"),
    import("../../src/gateway/worker-environments/provider-intent.js"),
    import("../../src/shared/global-singleton.js"),
  ]);
runtimeConfig.setRuntimeConfigSnapshot(config);
const db = database.openOpenClawStateDatabase();
const store = await stores.createWorkerEnvironmentStore({ database: db });
const placements = placementsModule.createWorkerSessionPlacementStore({ database: db });
const artifacts = {
  nodeBootstrapSha256: "a".repeat(64),
  enabledPluginIds: [],
  workerBundleHash: "b".repeat(64),
  workerArchiveSha256: "c".repeat(64),
  openclawVersion: "2026.12.6",
  protocolFeatures: [],
};
const unexpectedProvision = async (): Promise<never> => {
  throw new Error("The benchmark must claim READY capacity without provisioning");
};
const provider: WorkerProvider = {
  id: "bench",
  requiresNodeEnrollment: true,
  supportedExecutionModes: ["worker-turn"],
  supportsProjectPreparation: () => true,
  resolvePreparationTarget: () => ({ machineClass: "standard", platform: "linux", arch: "x64" }),
  resolveAllocation: unexpectedProvision,
  provision: unexpectedProvision,
  inspect: unexpectedProvision,
  destroy: unexpectedProvision,
};
const createOwner = (createIntent: typeof intentsModule.createWorkerProviderIntent) =>
  createIntent({
    store,
    getConfig: () => config,
    projectNamespace: "workspace-preparation-bench",
    providerFor: () => provider,
    // This workload begins after runtime artifacts have been admitted for READY.
    prepareNodeArtifacts: async () => ({ artifacts }),
    isStopping: () => false,
    withLock: async (_id, run) => run(),
    resumeProvision: unexpectedProvision,
  });
const owners = [{ arm: "candidate", createIntent: intentsModule.createWorkerProviderIntent }];
if (values["baseline-module"]) {
  const baseline: typeof intentsModule = await import(
    pathToFileURL(path.resolve(values["baseline-module"])).href
  );
  owners.unshift({ arm: "baseline", createIntent: baseline.createWorkerProviderIntent });
}
let httpReads = 0;
const httpRequestMs: number[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  httpReads++;
  const started = performance.now();
  try {
    return await originalFetch(input, init);
  } finally {
    httpRequestMs.push(performance.now() - started);
  }
};
const phases: unknown[] = [];
const stages = channel("openclaw.gateway.request.stages");
const observe = (event: unknown) => phases.push(event);
stages.subscribe(observe);
const request = {
  repository: {
    agentId: "main",
    url: "https://github.com/openclaw/openclaw.git",
    baseCommit: values.commit,
  },
  executionMode: "worker-turn" as const,
  runSetupScript: false,
  readNativeCredential: async () => undefined,
};
const rows: Array<{
  arm: string;
  preparationMs: number;
  claimMs: number;
  httpReads: number;
  httpRequestMs: number[];
  phases: unknown[];
}> = [];
try {
  const cold = [];
  for (let index = 0; index < samples; index++) {
    const sampleOwners = owners.map(({ arm, createIntent }) => ({
      arm,
      owner: createOwner(createIntent),
    }));
    const reserves: WorkerProviderPreparedIntent[] = [];
    for (const { arm, owner } of sampleOwners) {
      const coldStarted = performance.now();
      const before = httpReads;
      reserves.push(await owner.prepareIntent("bench", request));
      cold.push({
        arm,
        sample: index,
        ms: performance.now() - coldStarted,
        httpReads: httpReads - before,
      });
    }
    for (const [armIndex, { arm, owner }] of sampleOwners.entries()) {
      const reserveIntent = reserves[armIndex]!;
      const environmentId = `bench-ready-${arm}-${index}`;
      const preparation = reserveIntent.profileSnapshot.project?.preparation;
      assert(preparation);
      await store.createIntent({
        environmentId,
        providerId: "bench",
        profileId: "bench",
        provisionOperationId: `provision:${environmentId}`,
        profileSnapshot: reserveIntent.profileSnapshot,
        preparation: {
          purpose: "reserve",
          key: preparation.key,
          demandAtMs: Date.now(),
          expiresAtMs: Date.now() + 3_600_000,
        },
      });
      await store.transition({ environmentId, from: "requested", to: "provisioning" });
      const ready = await store.transition({
        environmentId,
        from: "provisioning",
        to: "ready",
        patch: {
          nodeDeviceId: "bench-node",
          leaseId: `bench-lease-${arm}-${index}`,
          sharedHost: false,
          bootstrapReceipt: {
            bundleHash: artifacts.workerBundleHash,
            openclawVersion: artifacts.openclawVersion,
            protocolFeatures: [],
          },
          credential: {
            credentialHash: createHash("sha256")
              .update(`synthetic-bench-${arm}-${index}`)
              .digest("base64url"),
            sessionId: null,
            rpcSetVersion: 1,
            expiresAtMs: Date.now() + 3_600_000,
          },
        },
      });
      const identity = {
        sessionId: `bench-session-${arm}-${index}`,
        sessionKey: `agent:main:bench-session-${arm}-${index}`,
        agentId: "main",
        executionMode: "worker-turn" as const,
      };
      const placement = await placements.startDispatch(identity);
      phases.length = 0;
      const beforeReads = httpReads;
      const started = performance.now();
      const intent = await owner.prepareIntent("bench", {
        ...request,
        machineClass: "standard",
        os: "linux",
      });
      const preparationMs = performance.now() - started;
      assert.equal(intent.profileSnapshot.project?.preparation?.key, preparation.key);
      const claimStarted = performance.now();
      const claimed = await placements.bindPreparedEnvironment({
        ...identity,
        environmentId,
        ownerEpoch: ready.ownerEpoch,
        expectedGeneration: placement.generation,
        providerId: "bench",
        profileId: "bench",
        preparationKey: preparation.key,
        nodeDeviceId: "bench-node",
        leaseId: ready.leaseId!,
        bundleHash: artifacts.workerBundleHash,
        assertCurrent() {},
      });
      assert.equal(claimed?.environmentId, environmentId);
      rows.push({
        arm,
        preparationMs,
        claimMs: performance.now() - claimStarted,
        httpReads: httpReads - beforeReads,
        httpRequestMs: httpRequestMs.slice(beforeReads),
        phases: [...phases],
      });
    }
  }
  const summaries = owners.map(({ arm }) => {
    const times = rows
      .filter((row) => row.arm === arm)
      .map((row) => row.preparationMs)
      .toSorted((a, b) => a - b);
    return {
      arm,
      p50Ms: times[Math.ceil(times.length * 0.5) - 1],
      p95Ms: times[Math.ceil(times.length * 0.95) - 1],
    };
  });
  console.log(
    JSON.stringify(
      {
        commit: values.commit,
        trackedFiles,
        load: loadavg(),
        cold,
        summaries,
        rows,
      },
      null,
      2,
    ),
  );
} finally {
  globalThis.fetch = originalFetch;
  stages.unsubscribe(observe);
  await store.close();
  await database.closeOpenClawStateDatabaseAsync();
  await lifecycle.drainGlobalSingletonLifecycleState();
}
