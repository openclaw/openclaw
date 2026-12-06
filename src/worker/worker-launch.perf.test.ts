/**
 * Portable bundle + real node supervisor, child, Gateway admission, turn, transcript and inference RPC.
 * Build each revision with scripts/perf/worker-launch-build.ts, then interleave five samples per root:
 * OPENCLAW_VITEST_RUNTIME=node OPENCLAW_WORKER_LAUNCH_BENCH_ROOT=/absolute/proof/root \
 * pnpm test src/worker/worker-launch.perf.test.ts --maxWorkers=1
 * Each root contains <label>/bundles/<64 a's>/worker.mjs. Run the installer's explicit prewarm first;
 * Replace bundle and populated compile-cache files with fresh copies before every measured exec.
 * This changes inodes, not the macOS page cache; copying itself can warm the storage cache.
 * Count Node-traced file opens separately from module loads. No provider credentials are used.
 * Initialize the node journal before timing, as the enrolled node host does during startup.
 * Accept lower median and p95 launch-to-fetch with exactly one provider request and completed turn.
 * Loopback TCP excludes the live TLS/network envelope; descriptor preparation excludes queued Gateway work.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { loadavg } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, expect, it } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { buildWorkerLaunchProbe } from "./worker-launch-probe.test-support.js";

const root = process.env.OPENCLAW_WORKER_LAUNCH_BENCH_ROOT;
const bundleHash = "a".repeat(64);
const executeFile = promisify(execFile);
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await supervisor?.close();
    await gateway?.close();
    cleanup();
  }),
);
let supervisor:
  | ReturnType<typeof import("../node-host/node-worker-supervisor.js").createNodeWorkerSupervisor>
  | undefined;
let gateway: import("./worker-fault-injection.test-support.js").ComposedGatewayHarness | undefined;

const rows: Array<Record<string, string | number | number[]>> = [];
const preparedLabels = new Set<string>();
afterAll(() => {
  const labels = new Set(rows.map((row) => row.label));
  for (const label of labels) {
    const values = rows
      .filter((row) => row.label === label)
      .map((row) => Number(row.launchToFetch))
      .toSorted((a, b) => a - b);
    expect(values).toHaveLength(5);
    console.log(
      JSON.stringify({
        summary: { label, median: values[2], p95: values[4], min: values[0], max: values[4] },
      }),
    );
  }
});

it.skipIf(!root || process.platform === "win32").for([-1, 0, 1, 2, 3, 4])(
  "measures node-owned first fetch with a recorded provider (sample %i)",
  async (sample, { signal }) => {
    assert(root);
    assert(path.isAbsolute(root), "Use an absolute, dedicated benchmark artifact root");
    const [
      { createNodeWorkerSupervisor },
      { ComposedGatewayHarness, doneOutcome, SESSION_ID, SESSION_KEY },
      { listenLoopback, closeHttpServer },
    ] = await Promise.all([
      import("../node-host/node-worker-supervisor.js"),
      import("./worker-fault-injection.test-support.js"),
      import("../../test/helpers/gateway-integration-fixtures.js"),
    ]);
    const labels = (process.env.OPENCLAW_WORKER_LAUNCH_BENCH_LABELS ?? "baseline").split(",");
    assert(
      labels.every((label) => /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(label)) &&
        new Set(labels).size === labels.length,
      "Use unique benchmark labels containing only letters, digits, underscores, and hyphens",
    );
    const measuredRoot = path.join(root, ".worker-launch-bench");
    await mkdir(measuredRoot, { recursive: true });
    for (const label of labels) {
      const home = tempDirs.make("oc-launch-");
      const temp = path.join(home, "tmp");
      await mkdir(temp);
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: temp,
        NODE_COMPILE_CACHE: path.join(measuredRoot, `compile-cache-${label}`),
        OPENCLAW_NO_RESPAWN: "1",
      };
      if (sample >= 0) {
        assert(preparedLabels.has(label), `Prewarm must succeed before measuring ${label}`);
      }
      // Built inputs stay immutable, including when a prior measured run was interrupted.
      const measuredBundle = path.join(measuredRoot, label);
      await rm(measuredBundle, { recursive: true, force: true });
      await cp(path.join(root, label), measuredBundle, { recursive: true });
      await writeFile(
        path.join(measuredBundle, "bundles", bundleHash, "worker.mjs"),
        buildWorkerLaunchProbe(sample === -1),
      );
      const cacheSeed = path.join(measuredRoot, `seed-cache-${label}`);
      if (sample === -1) {
        const probe = `import { registerHooks } from "node:module";
let moduleLoads = 0;
registerHooks({ load(url, context, next) { moduleLoads++; return next(url, context); } });
process.once("exit", () => console.log(JSON.stringify({ moduleLoads })));`;
        const { stdout } = await executeFile(
          process.execPath,
          [
            "--import",
            `data:text/javascript,${encodeURIComponent(probe)}`,
            path.join(measuredBundle, "bundles", bundleHash, "worker.mjs"),
            "--internal-worker-prewarm",
          ],
          { env, signal },
        );
        console.log(JSON.stringify({ workerPrewarm: { label, output: stdout.trim() } }));
        await rm(cacheSeed, { recursive: true, force: true });
        await cp(env.NODE_COMPILE_CACHE, cacheSeed, { recursive: true });
        preparedLabels.add(label);
      } else {
        // Keep absolute paths (Node's cache keys) stable while replacing all measured files.
        await rm(env.NODE_COMPILE_CACHE, { recursive: true });
        await cp(cacheSeed, env.NODE_COMPILE_CACHE, { recursive: true });
      }
      gateway = await ComposedGatewayHarness.create(path.join(home, "gw"));
      const owner = gateway;
      const times: Record<string, number> = {};
      const surface = owner.serviceValue.getToolSurface!;
      owner.serviceValue.getToolSurface = async (...args) => {
        const result = await surface(...args);
        times.hello = performance.now();
        return result;
      };
      const admission = owner.serviceValue.admitTurn;
      owner.serviceValue.admitTurn = async (...args) => {
        times.turnAdmit = performance.now();
        const result = await admission(...args);
        times.turnAdmitted = performance.now();
        return result;
      };
      const inference = owner.serviceValue.startInference;
      owner.serviceValue.startInference = async (...args) => {
        times.inference = performance.now();
        return inference(...args);
      };
      await owner.start("tcp");
      const fetched = createDeferred();
      let requests = 0;
      const provider = createServer((_request, response) => {
        requests++;
        response.end("recorded response");
      });
      const providerUrl = await listenLoopback(provider);
      try {
        const descriptor = await owner.createDescriptor({
          executeInference: async () => {
            times.fetch = performance.now();
            await (await fetch(providerUrl)).text();
            fetched.resolve();
            return doneOutcome("recorded worker answer");
          },
        });
        const workspace = path.join(home, "repository");
        await executeFile("git", ["init", "--initial-branch=session/fixture", workspace], { env });
        descriptor.assignment.workspaceDir = workspace;
        descriptor.assignment.github = {
          token: "synthetic-worker-launch-token",
          login: "fixture",
          branch: "session/fixture",
        };
        supervisor = createNodeWorkerSupervisor({
          bundleRoot: measuredRoot,
          env,
          capacity: 1,
        });
        await supervisor.initialize();
        const { connectionEndpoint, ...plan } = descriptor;
        const placement = owner.placementStore.get(SESSION_ID);
        assert(placement?.state === "active");
        for (const file of [
          "worker-launch-entry",
          "worker-launch-connect",
          "worker-launch-file-opens",
          "worker-launch.cpuprofile",
        ]) {
          await rm(path.join(temp, file), { force: true });
        }
        times.launch = performance.now();
        const input = {
          environmentSession: 1 as const,
          launchId: descriptor.assignment.turnId,
          gatewayNamespace: label,
          sessionKey: SESSION_KEY,
          expectedBundleHash: bundleHash,
          placementGeneration: placement.generation,
          descriptor: plan,
        };
        const receipt = await supervisor.launch(input, connectionEndpoint, signal);
        expect(["running", "completed"], receipt.errorText ?? undefined).toContain(receipt.state);
        await withinTest(fetched.promise, signal);
        const finished = await supervisor.status(input.launchId, { waitMs: 30_000, signal });
        expect(finished, JSON.stringify(finished)).toMatchObject({ state: "completed" });
        expect(requests).toBe(1);
        await supervisor.close();
        supervisor = undefined;
        const fileOpens = Number(
          await readFile(path.join(temp, "worker-launch-file-opens"), "utf8"),
        );
        if (sample === -1) {
          await cp(
            path.join(temp, "worker-launch.cpuprofile"),
            path.join(measuredRoot, `${label}-${sample}.cpuprofile`),
          );
        }
        expect(fileOpens).toBeGreaterThan(0);
        const boot = Number(await readFile(path.join(temp, "worker-launch-entry"), "utf8"));
        const entry = boot - performance.timeOrigin;
        const tcp =
          Number(await readFile(path.join(temp, "worker-launch-connect"), "utf8")) -
          performance.timeOrigin;
        const row = {
          label,
          sample,
          load: loadavg(),
          fileOpens,
          launchToEntry: entry - times.launch!,
          entryToConnect: tcp - entry,
          connectToHello: times.hello! - tcp,
          helloToTurnAdmit: times.turnAdmit! - times.hello!,
          turnAdmission: times.turnAdmitted! - times.turnAdmit!,
          admittedToInference: times.inference! - times.turnAdmitted!,
          inferenceToFetch: times.fetch! - times.inference!,
          launchToFetch: times.fetch! - times.launch!,
        };
        if (sample >= 0) {
          rows.push(row);
        }
        console.log(JSON.stringify({ workerLaunch: row }));
      } finally {
        await supervisor?.close();
        supervisor = undefined;
        await closeHttpServer(provider);
        await owner.close();
        gateway = undefined;
      }
    }
  },
);
