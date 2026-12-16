/**
 * Run real generated guest installers over the grant-authorized artifact route, sharing a
 * throttled loopback uplink. Inputs are two adjacent real builds, the older build's
 * credential-free offline setup JSON, and before/after generated online setup JSON.
 * Setup URLs use http://127.0.0.1:1/node and /worker; only origins/tokens are substituted.
 * node --import ./scripts/tsx.mjs scripts/perf/runtime-delta-transfer-measure.mjs \
 *   --artifacts /absolute/builds --before /absolute/before.json --after /absolute/after.json \
 *   --seed /absolute/seed.json --output /absolute/new-results
 * Default: one warm-up pair, five measured pairs, serial ABAB, 1,400,000 bytes/s shared.
 * Acceptance: at least 75% fewer response bytes and lower median wall time, with identical
 * target manifest pins and worker archive hashes. This excludes cloud boot/lazy EBS reads.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import { loadavg } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
const { values } = parseArgs({
  options: {
    artifacts: { type: "string" },
    before: { type: "string" },
    after: { type: "string" },
    seed: { type: "string" },
    "seed-home": { type: "string" },
    "bytes-per-second": { type: "string", default: "1400000" },
    output: { type: "string" },
    runs: { type: "string", default: "5" },
    install: { type: "string", default: "bundle" },
    "node-only": { type: "boolean", default: false },
    "min-byte-reduction": { type: "string", default: "0.75" },
  },
});
for (const key of ["artifacts", "before", "after", "seed", "output"]) {
  assert(values[key], "--" + key + " is required");
}
const runs = Number(values.runs);
assert(Number.isSafeInteger(runs) && runs >= 1);
const bytesPerSecond = Number(values["bytes-per-second"]);
assert(Number.isFinite(bytesPerSecond) && bytesPerSecond > 0);
assert(values.install === "bundle" || values.install === "npm");
const byteReduction = Number(values["min-byte-reduction"]);
assert(Number.isFinite(byteReduction) && byteReduction >= 0 && byteReduction < 1);
const output = path.resolve(values.output);
await fs.mkdir(output);
process.env.OPENCLAW_STATE_DIR = path.join(output, "gateway-state");
process.env.OPENCLAW_INTERNAL_WORKER_TMPDIR = "/tmp/openclaw";
const repo = process.cwd();
const { createWorkerBootstrapArtifactTransferService } = await import(
  pathToFileURL(
    path.join(
      repo,
      "src/gateway/worker-environments/worker-bootstrap-artifact-transfer-service.ts",
    ),
  )
);
const { createArtifactTransferHttpCallback, handleArtifactTransferHttpRequest } = await import(
  pathToFileURL(path.join(repo, "src/gateway/worker-environments/artifact-transfer-http.ts"))
);
const { classifyWorkerBootstrapArtifactTransferPath, WORKER_BOOTSTRAP_ARTIFACT_TRANSFER_PATH } =
  await import(pathToFileURL(path.join(repo, "src/gateway/gateway-http-route-contracts.ts")));
const read = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
const artifacts = {
  node: await read(path.join(values.artifacts, "main", values.install + ".json")),
  ...(values["node-only"]
    ? {}
    : { worker: await read(path.join(values.artifacts, "main/worker.json")) }),
  ...(values.install === "npm"
    ? { lock: await read(path.join(values.artifacts, "main/lock.json")) }
    : {}),
};
const setups = { before: await read(values.before), after: await read(values.after) };
const seed = await read(values.seed);
const service = createWorkerBootstrapArtifactTransferService();
const callback = createArtifactTransferHttpCallback(service);
let activeBytes = 0;
let nextByteAt = 0;
let activeRequests = [];
const server = http.createServer((req, res) => {
  const kind =
    req.url === "/node"
      ? "node"
      : req.url === "/worker"
        ? "worker"
        : req.url === "/lock"
          ? "lock"
          : undefined;
  if (!kind || !artifacts[kind]) {
    res.writeHead(404).end();
    return;
  }
  req.url = WORKER_BOOTSTRAP_ARTIFACT_TRANSFER_PATH + "/artifacts/" + artifacts[kind].tarballSha256;
  void handleArtifactTransferHttpRequest({
    req,
    res,
    clientIp: "127.0.0.1",
    classifyPath: classifyWorkerBootstrapArtifactTransferPath,
    routePrefix: WORKER_BOOTSTRAP_ARTIFACT_TRANSFER_PATH + "/artifacts/",
    callback,
  }).catch((error) => res.destroy(error));
});
const listen = async (srv) => {
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  const addr = srv.address();
  assert(addr && typeof addr !== "string");
  return "http://127.0.0.1:" + addr.port;
};
const internalOrigin = await listen(server);
const proxy = http.createServer((req, res) => {
  activeRequests.push({
    path: req.url,
    method: req.method,
    representation: req.headers["x-openclaw-artifact"] ?? "archive",
    range: req.headers.range,
  });
  const upstream = http.request(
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
              activeBytes += chunk.length;
              done(null, chunk);
            },
            Math.max(0, nextByteAt - now),
          );
        },
      });
      void pipeline(response, throttle, res).catch((/** @type {unknown} */ error) =>
        res.destroy(error instanceof Error ? error : new Error(String(error))),
      );
    },
  );
  upstream.on("error", (error) => res.destroy(error));
  req.pipe(upstream);
});
const origin = await listen(proxy);
const run = promisify(execFile);
const copyTree = (source, destination) =>
  process.platform === "darwin"
    ? run("/bin/cp", ["-cR", source, destination])
    : fs.cp(source, destination, { recursive: true });
const execute = async (setup, home) =>
  run("/bin/sh", ["-c", setup.command], {
    env: { HOME: home, PATH: process.env.PATH, ...setup.forwardedEnv },
    maxBuffer: 4 * 1024 * 1024,
  });
const samples = [];
try {
  const seedHome = path.join(output, "seed-home");
  if (values["seed-home"]) {
    // A credential-free npm snapshot also retains the package manager's existing cache.
    await copyTree(values["seed-home"], seedHome);
  } else {
    await fs.mkdir(seedHome);
    const seedResult = await execute(seed, seedHome);
    await fs.writeFile(path.join(output, "seed.log"), seedResult.stdout + seedResult.stderr);
  }
  for (let pair = 0; pair <= runs; pair++) {
    for (const variant of ["before", "after"]) {
      const home = path.join(output, "home-" + pair + "-" + variant);
      await copyTree(seedHome, home);
      const setup = structuredClone(setups[variant]);
      setup.command = setup.command.replaceAll("http://127.0.0.1:1", origin);
      const owner = new AbortController();
      const tokens = Object.fromEntries(
        Object.entries(artifacts).map(([kind, artifact]) => [
          kind,
          service.prepare({
            artifact,
            transferBytes: Object.values(artifacts).reduce(
              (sum, transfer) => sum + transfer.tarballBytes,
              0,
            ),
            isAuthorized: () => true,
            signal: owner.signal,
          }).token,
        ]),
      );
      setup.forwardedEnv.CRABBOX_WORKER_BOOTSTRAP_TOKEN = JSON.stringify({
        nodeBootstrap: tokens.node,
        workerBundle: tokens.worker,
        installLock: tokens.lock,
      });
      if (values.install === "npm") {
        setup.forwardedEnv.npm_config_timing = "true";
        setup.forwardedEnv.npm_config_logs_dir = path.join(output, pair + "-" + variant + "-npm");
      }
      activeBytes = 0;
      activeRequests = [];
      nextByteAt = 0;
      const hostLoad = loadavg();
      const start = performance.now();
      try {
        const result = await execute(setup, home);
        const wallMs = performance.now() - start;
        const bytes = activeBytes;
        const requests = activeRequests;
        await fs.writeFile(
          path.join(output, pair + "-" + variant + ".log"),
          result.stdout + result.stderr,
        );
        const packageRoot = path.join(
          home,
          ".openclaw-worker/node-runtimes",
          artifacts.node.tarballSha256,
          "node_modules/openclaw",
        );
        if (values.install !== "npm") {
          const pin = await fs.readFile(path.join(packageRoot, "node-runtime.manifest.json"));
          assert.equal(
            createHash("sha256").update(pin).digest("hex"),
            artifacts.node.manifestSha256,
          );
        }
        if (artifacts.worker) {
          const worker = await fs.readFile(
            path.join(packageRoot, "worker-artifacts", artifacts.worker.tarballSha256 + ".tgz"),
          );
          assert.equal(
            createHash("sha256").update(worker).digest("hex"),
            artifacts.worker.tarballSha256,
          );
        }
        samples.push({
          pair,
          variant,
          warmup: pair === 0,
          bytes,
          wallMs,
          hostLoad,
          requests,
          phases: [
            ...result.stderr.matchAll(/CRABBOX_TIMING:openclaw-bootstrap-([a-z-]+):(\d+)/g),
          ].map((m) => ({ phase: m[1], ms: Number(m[2]) })),
        });
        await fs.writeFile(
          path.join(output, "samples.json"),
          JSON.stringify(
            {
              rule: `>=${byteReduction * 100}% fewer response bytes and lower median installer wall time, same runtime verification`,
              rateBytesPerSecond: bytesPerSecond,
              artifacts: Object.fromEntries(
                Object.entries(artifacts).map(([key, { manifest: _manifest, ...artifact }]) => [
                  key,
                  artifact,
                ]),
              ),
              samples,
            },
            null,
            2,
          ),
        );
        console.log(JSON.stringify(samples.at(-1)));
      } finally {
        owner.abort();
        await fs.rm(home, { recursive: true, force: true });
      }
    }
  }
  const summary = Object.fromEntries(
    ["before", "after"].map((variant) => {
      const group = samples.filter((s) => s.variant === variant && !s.warmup);
      const times = group.map((s) => s.wallMs).toSorted((a, b) => a - b);
      return [
        variant,
        {
          samples: group.length,
          bytes: group.map((s) => s.bytes),
          medianMs: times[Math.floor(times.length / 2)],
          p95Ms: times[Math.ceil(times.length * 0.95) - 1],
          minMs: times[0],
          maxMs: times.at(-1),
        },
      ];
    }),
  );
  assert(
    summary.after.bytes.every((bytes) => bytes <= summary.before.bytes[0] * (1 - byteReduction)),
  );
  assert(summary.after.medianMs < summary.before.medianMs);
  await fs.writeFile(path.join(output, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
} finally {
  service.closeAll();
  for (const srv of [proxy, server]) {
    srv.closeAllConnections();
    await new Promise((resolve) => {
      srv.close(resolve);
    });
  }
  await fs.rm(path.join(output, "seed-home"), { recursive: true, force: true });
}
