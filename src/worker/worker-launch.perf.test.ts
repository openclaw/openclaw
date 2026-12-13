/**
 * Portable bundle + real node supervisor, child, Gateway admission, turn, transcript and inference RPC.
 * Build each revision with scripts/perf/worker-launch-build.ts, then interleave five samples per root:
 * OPENCLAW_VITEST_RUNTIME=node OPENCLAW_WORKER_LAUNCH_BENCH_ROOT=/absolute/proof/root \
 * pnpm test src/worker/worker-launch.perf.test.ts --maxWorkers=1
 * Each root contains <label>/bundles/<64 a's>/worker.mjs. Run the installer's explicit prewarm first;
 * measured children are fresh with a populated compile cache. No provider credentials are used.
 * Initialize the node journal before timing, as the enrolled node host does during startup.
 * Accept lower median and p95 launch-to-fetch with exactly one provider request and completed turn.
 * Loopback TCP excludes the live TLS/network envelope; descriptor preparation excludes queued Gateway work.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { loadavg } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";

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

it.skipIf(!root || process.platform === "win32")(
  "measures node-owned first fetch with a recorded provider",
  async ({ signal }) => {
    assert(root);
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
    const rows: Array<Record<string, string | number | number[]>> = [];
    for (let sample = -1; sample < 5; sample++) {
      for (const label of labels) {
        const home = tempDirs.make("oc-launch-");
        const temp = path.join(home, "tmp");
        await mkdir(temp);
        const env = {
          PATH: process.env.PATH,
          HOME: home,
          TMPDIR: temp,
          NODE_COMPILE_CACHE: path.join(root, "compile-cache"),
          OPENCLAW_NO_RESPAWN: "1",
        };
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
              path.join(root, label, "bundles", bundleHash, "worker.mjs"),
              "--internal-worker-prewarm",
            ],
            { env, signal },
          );
          console.log(JSON.stringify({ workerPrewarm: { label, output: stdout.trim() } }));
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
          supervisor = createNodeWorkerSupervisor({
            bundleRoot: root,
            env,
            capacity: 1,
          });
          await supervisor.initialize();
          const { connectionEndpoint, ...plan } = descriptor;
          const placement = owner.placementStore.get(SESSION_ID);
          assert(placement?.state === "active");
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
          const boot = Number(await readFile(path.join(temp, "worker-launch-entry"), "utf8"));
          const entry = boot - performance.timeOrigin;
          const tcp =
            Number(await readFile(path.join(temp, "worker-launch-connect"), "utf8")) -
            performance.timeOrigin;
          const row = {
            label,
            sample,
            load: loadavg(),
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
    }
    for (const label of labels) {
      const values = rows
        .filter((row) => row.label === label)
        .map((row) => Number(row.launchToFetch))
        .toSorted((a, b) => a - b);
      console.log(
        JSON.stringify({
          summary: { label, median: values[2], p95: values[4], min: values[0], max: values[4] },
        }),
      );
    }
  },
);
