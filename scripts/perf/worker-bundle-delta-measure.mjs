/**
 * Real worker installer, two canonical build artifacts, retained older archive, and a shared
 * 1,400,000-byte/s loopback uplink. Fresh node state and compile cache for every sample.
 * node --import ./scripts/tsx.mjs scripts/perf/worker-bundle-delta-measure.mjs \
 *   --older /absolute/old/worker.json --newer /absolute/new/worker.json \
 *   --base <baseline-commit> --output /absolute/new-results
 * For a build-graph comparison, also pass --baseline-older and --baseline-newer worker.json
 * artifacts, --base HEAD (same installer), and --sqlite-open (fresh thread and first DB open).
 * One warm-up pair, five ABAB pairs. Acceptance: fewer response bytes, lower median/p95
 * install wall time, identical pinned tree, and successful first-turn prewarm.
 * Imports in each frozen installer source are rebased to unchanged current dependencies;
 * its module URL lives inside the sample runtime so real retained-archive discovery runs.
 */
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { serialize } from "node:v8";
import { Worker } from "node:worker_threads";
const { values } = parseArgs({
  options: {
    older: { type: "string" },
    newer: { type: "string" },
    base: { type: "string" },
    output: { type: "string" },
    runs: { type: "string", default: "5" },
    "bytes-per-second": { type: "string", default: "1400000" },
    "baseline-older": { type: "string" },
    "baseline-newer": { type: "string" },
    "sqlite-open": { type: "boolean", default: false },
  },
});
for (const key of ["older", "newer", "base", "output"]) {
  assert(values[key], "--" + key + " is required");
}
const runs = Number(values.runs);
assert(Number.isSafeInteger(runs) && runs >= 1);
const bytesPerSecond = Number(values["bytes-per-second"]);
assert(Number.isFinite(bytesPerSecond) && bytesPerSecond > 0);
const repo = process.cwd();
const output = path.resolve(values.output);
await fs.mkdir(output);
process.env.OPENCLAW_STATE_DIR = path.join(output, "gateway-state");
// Artifact response staging uses the production secure-temp policy.
delete process.env.OPENCLAW_INTERNAL_WORKER_TMPDIR;
const read = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
const candidateOlder = await read(values.older);
const candidateNewer = await read(values.newer);
assert.equal(Boolean(values["baseline-older"]), Boolean(values["baseline-newer"]));
const artifacts = {
  before: values["baseline-older"]
    ? [await read(values["baseline-older"]), await read(values["baseline-newer"])]
    : [candidateOlder, candidateNewer],
  after: [candidateOlder, candidateNewer],
};

// A fresh native thread imports the sealed entry, then opens and closes a new shared database.
async function measureSqliteOpen(bundleRoot, home) {
  const state = path.join(home, "sqlite-state");
  await fs.mkdir(state);
  const entry = pathToFileURL(path.join(bundleRoot, "sqlite-store.worker.mjs")).href;
  const environment = { ...process.env, HOME: home, OPENCLAW_STATE_DIR: state };
  const started = performance.now();
  const worker = new Worker(
    `const { parentPort } = require("node:worker_threads");
     import(${JSON.stringify(entry)}).then(() => parentPort.postMessage({ ready: true }));`,
    { eval: true, env: { ...environment, NODE_DISABLE_COMPILE_CACHE: "1" } },
  );
  worker.on("message", (message) => message.port?.close());
  const receive = (accept) =>
    new Promise((resolve, reject) => {
      const cleanup = () => {
        worker.off("message", message);
        worker.off("error", reject);
      };
      const message = (reply) => {
        if (accept(reply)) {
          cleanup();
          resolve(reply);
        }
      };
      worker.on("message", message);
      worker.once("error", reject);
    });
  try {
    await receive((reply) => reply.ready);
    const sqliteStartupMs = performance.now() - started;
    const opening = performance.now();
    worker.postMessage(
      {
        id: 1,
        actor: 1,
        type: "open",
        input: serialize(undefined),
        moduleUrl: entry,
        databasePath: path.join(state, "openclaw.sqlite"),
        stateContext: { environment },
      },
      [],
    );
    const opened = await receive((reply) => reply.id === 1);
    const sqliteOpenMs = performance.now() - opening;
    assert.equal(opened.ok, true, JSON.stringify(opened));
    worker.postMessage({ id: 2, actor: 1, type: "close" }, []);
    assert.equal((await receive((reply) => reply.id === 2)).ok, true);
    return { sqliteStartupMs, sqliteOpenMs };
  } finally {
    await worker.terminate();
  }
}
const sourceFile = "src/node-host/node-worker-bundle-installer.ts";
const sources = {
  before: childProcess.execFileSync("git", ["show", values.base + ":" + sourceFile], {
    encoding: "utf8",
  }),
  after: await fs.readFile(path.join(repo, sourceFile), "utf8"),
};
const require = createRequire(path.join(repo, sourceFile));
const aliases = require("json5").parse(await fs.readFile(path.join(repo, "tsconfig.json"), "utf8"))
  .compilerOptions.paths;
const relocated = (source, file = sourceFile, overrides = {}) =>
  source.replace(/from "([^"]+)"/gu, (match, specifier) => {
    if (specifier.startsWith("node:")) {
      return match;
    }
    const absolute =
      overrides[specifier] ??
      (specifier.startsWith(".")
        ? path.resolve(repo, path.dirname(file), specifier)
        : aliases[specifier]?.[0]
          ? path.resolve(repo, aliases[specifier][0])
          : require.resolve(specifier));
    return "from " + JSON.stringify(pathToFileURL(absolute).href);
  });
const importRepo = (relative) => import(pathToFileURL(path.join(repo, relative)));
const { createNodeWorkerBundleTransferService } = await importRepo(
  "src/gateway/worker-environments/node-worker-bundle-transfer-service.ts",
);
const { createArtifactTransferHttpCallback, handleArtifactTransferHttpRequest } = await importRepo(
  "src/gateway/worker-environments/artifact-transfer-http.ts",
);
const { classifyNodeWorkerBundleTransferPath } = await importRepo(
  "src/gateway/gateway-http-route-contracts.ts",
);
const { NODE_WORKER_BUNDLE_TRANSFER_PATH: route } = await importRepo(
  "src/worker/node-bundle-install-protocol.ts",
);
const { readWorkerBundleDirectoryManifest, DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS: limits } =
  await importRepo("src/shared/worker-bundle-archive.ts");
const { hashWorkerBundleManifest } = await importRepo("src/shared/worker-bundle-hash.ts");
const service = createNodeWorkerBundleTransferService();
// Keep the baseline Gateway's compression path, as well as its node installer, frozen.
const beforeHttp = {};
for (const name of ["artifact-transfer-delta", "artifact-transfer-http"]) {
  const file = "src/gateway/worker-environments/" + name + ".ts";
  const destination = path.join(output, name + ".mts");
  await fs.writeFile(
    destination,
    relocated(
      childProcess.execFileSync("git", ["show", values.base + ":" + file], { encoding: "utf8" }),
      file,
      beforeHttp,
    ),
  );
  beforeHttp["./" + name + ".js"] = destination;
}
let beforeDelta;
if (sources.before.includes('"./node-worker-bundle-delta.js"')) {
  beforeDelta = path.join(output, "node-worker-bundle-delta.mts");
  const deltaSource = "src/node-host/node-worker-bundle-delta.ts";
  await fs.writeFile(
    beforeDelta,
    relocated(
      childProcess.execFileSync("git", ["show", values.base + ":" + deltaSource], {
        encoding: "utf8",
      }),
      deltaSource,
    ),
  );
}
const baselineHttp = await import(pathToFileURL(beforeHttp["./artifact-transfer-http.js"]));
const callbacks = {
  before: baselineHttp.createArtifactTransferHttpCallback(service),
  after: createArtifactTransferHttpCallback(service),
};
let activeVariant = "before";
let bytes = 0;
let nextByteAt = 0;
let requests = [];
let transferStarted, transferFinished;
const upstream = http.createServer((req, res) => {
  void handleArtifactTransferHttpRequest({
    req,
    res,
    clientIp: "127.0.0.1",
    callback: callbacks[activeVariant],
    classifyPath: classifyNodeWorkerBundleTransferPath,
    routePrefix: route + "/bundles/",
  }).catch((error) => res.destroy(error));
});
const listen = async (server) => {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return "http://127.0.0.1:" + addr.port;
};
const internalOrigin = await listen(upstream);
const proxy = http.createServer((req, res) => {
  requests.push({
    method: req.method,
    representation: req.headers["x-openclaw-artifact"] ?? "archive",
  });
  transferStarted ??= performance.now();
  const forward = http.request(
    internalOrigin + req.url,
    { method: req.method, headers: req.headers },
    (response) => {
      res.writeHead(response.statusCode ?? 500, response.headers);
      const throttle = new Transform({
        transform(chunk, _encoding, done) {
          const now = performance.now();
          nextByteAt = Math.max(now, nextByteAt) + (chunk.length / bytesPerSecond) * 1000;
          setTimeout(
            () => {
              bytes += chunk.length;
              done(null, chunk);
            },
            Math.max(0, nextByteAt - now),
          );
        },
      });
      void pipeline(response, throttle, res).then(
        () => {
          transferFinished = performance.now();
        },
        (/** @type {unknown} */ error) =>
          res.destroy(error instanceof Error ? error : new Error(String(error))),
      );
    },
  );
  forward.on("error", (error) => res.destroy(error));
  req.pipe(forward);
});
const gatewayUrl = (await listen(proxy)).replace("http:", "ws:");
const execFile = childProcess.execFile;
let prewarmMs = 0;
childProcess.execFile = function (...args) {
  const started = performance.now();
  const child = execFile.apply(this, args);
  child.once("close", () => {
    prewarmMs += performance.now() - started;
  });
  return child;
};
syncBuiltinESMExports();
const samples = [];
try {
  for (let pair = 0; pair <= runs; pair++) {
    for (const variant of ["before", "after"]) {
      activeVariant = variant;
      const [older, newer] = artifacts[variant];
      const home = path.join(output, "home-" + pair + "-" + variant);
      const runtimes = path.join(home, ".openclaw-worker/node-runtimes");
      const packageRoot = path.join(runtimes, "a".repeat(64), "node_modules/openclaw");
      const oldArchive = path.join(
        runtimes,
        "b".repeat(64),
        "node_modules/openclaw/worker-artifacts",
        older.tarballSha256 + ".tgz",
      );
      await fs.mkdir(packageRoot, { recursive: true });
      await fs.mkdir(path.dirname(oldArchive), { recursive: true });
      await fs.copyFile(older.tarballPath, oldArchive);
      await fs.writeFile(
        path.join(packageRoot, "package.json"),
        '{"name":"openclaw","type":"module"}',
      );
      const module = path.join(packageRoot, "installer.ts");
      await fs.writeFile(
        module,
        relocated(
          sources[variant],
          sourceFile,
          variant === "before" && beforeDelta
            ? { "./node-worker-bundle-delta.js": beforeDelta }
            : {},
        ),
      );
      const { NodeWorkerBundleInstaller } = await import(pathToFileURL(module));
      const nodeRoot = path.join(home, "fresh-node-state/node-host");
      const installer = new NodeWorkerBundleInstaller({
        root: nodeRoot,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          TMPDIR: path.join(home, "tmp"),
          NODE_COMPILE_CACHE: path.join(home, "compile-cache"),
        },
      });
      await fs.mkdir(path.join(home, "tmp"));
      const owner = new AbortController();
      const capability = service.prepare({
        artifact: newer,
        gatewayNamespace: "delta-measure",
        bundlePrewarm: 1,
        onInterrupted: (_bytes, reason) => console.error("Artifact transfer interrupted:", reason),
        isAuthorized: () => true,
        signal: owner.signal,
      });
      bytes = 0;
      requests = [];
      nextByteAt = 0;
      prewarmMs = 0;
      transferStarted = transferFinished = undefined;
      const hostLoad = loadavg();
      const start = performance.now();
      try {
        await installer.ensure({
          gatewayUrl,
          signal: owner.signal,
          input: capability.input,
        });
        const wallMs = performance.now() - start;
        const manifest = await readWorkerBundleDirectoryManifest({
          root: path.join(nodeRoot, "delta-measure/bundles", newer.bundleHash),
          limits,
          ignoreTopLevel: new Set(["bootstrap-receipt.json"]),
        });
        assert.equal(hashWorkerBundleManifest(manifest), newer.bundleHash);
        const sample = {
          pair,
          variant,
          warmup: pair === 0,
          bytes,
          wallMs,
          prewarmMs,
          transferEnvelopeMs: transferFinished - transferStarted,
          hostLoad,
          requests,
          ...(values["sqlite-open"]
            ? await measureSqliteOpen(
                path.join(nodeRoot, "delta-measure/bundles", newer.bundleHash),
                home,
              )
            : {}),
        };
        samples.push(sample);
        await fs.writeFile(path.join(output, "samples.json"), JSON.stringify(samples, null, 2));
        console.log(JSON.stringify(sample));
      } finally {
        owner.abort();
        await fs.rm(home, { recursive: true, force: true });
      }
    }
  }
  const summary = Object.fromEntries(
    ["before", "after"].map((variant) => {
      const group = samples.filter((sample) => sample.variant === variant && !sample.warmup);
      const times = group.map((sample) => sample.wallMs).toSorted((a, b) => a - b);
      return [
        variant,
        {
          bytes: group.map((sample) => sample.bytes),
          medianMs: times[Math.floor(times.length / 2)],
          p95Ms: times[Math.ceil(times.length * 0.95) - 1],
          minMs: times[0],
          maxMs: times.at(-1),
          samples: group.length,
          ...(values["sqlite-open"]
            ? Object.fromEntries(
                ["sqliteStartupMs", "sqliteOpenMs"].map((metric) => {
                  const metricTimes = group
                    .map((sample) => sample[metric])
                    .toSorted((a, b) => a - b);
                  return [
                    metric,
                    {
                      median: metricTimes[Math.floor(metricTimes.length / 2)],
                      p95: metricTimes.at(-1),
                    },
                  ];
                }),
              )
            : {}),
        },
      ];
    }),
  );
  await fs.writeFile(path.join(output, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
  assert(summary.after.bytes.every((value) => value < summary.before.bytes[0]));
  assert(summary.after.medianMs < summary.before.medianMs);
  // Five samples make p95 the observed maximum; SQLite open timings are reported, not gated.
} finally {
  childProcess.execFile = execFile;
  syncBuiltinESMExports();
  service.closeAll();
  for (const server of [proxy, upstream]) {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }
}
