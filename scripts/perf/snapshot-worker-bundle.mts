// pnpm exec tsx scripts/perf/snapshot-worker-bundle.mts <scratch-root> <baseline-installer.ts>
// Same archive/runtime, five interleaved forks; warm filesystem, no provider storage.
// Win: zero candidate downloads/prewarm children, lower median and p95 installation time.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { buffer } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import * as tar from "tar/raw";
import { NodeWorkerBundleInstaller } from "../../src/node-host/node-worker-bundle-installer.ts";
import { readWorkerBundleDirectoryManifest } from "../../src/shared/worker-bundle-archive.ts";
import { hashWorkerBundleManifest } from "../../src/shared/worker-bundle-hash.ts";
import { DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS } from "../../src/shared/worker-bundle-limits.ts";
import type { NodeWorkerBundleInstallInput } from "../../src/worker/node-bundle-install-protocol.ts";

const scratch = path.resolve(process.argv[2]!);
const baselineModule = pathToFileURL(path.resolve(process.argv[3]!)).href;
const { NodeWorkerBundleInstaller: BaselineInstaller } = await import(baselineModule);
await fs.mkdir(scratch, { recursive: true });
const root = await fs.mkdtemp(path.join(scratch, "snapshot-worker-bundle-"));
const server = http.createServer();
try {
  const source = path.join(root, "source");
  const marker = path.join(root, "prewarm-count");
  await fs.mkdir(source);
  const files = ["worker.mjs", "github-exec-launcher.mjs", "workspace-rsync-receiver.mjs"];
  const imports: string[] = [];
  for (let i = 0; i < 128; i++) {
    const name = `worker-chunk-${i}.mjs`;
    files.push(name);
    const value = Array.from({ length: 128 }, (_, block) =>
      createHash("sha256").update(`${i}:${block}`).digest("hex"),
    ).join("");
    await fs.writeFile(path.join(source, name), `export default ${JSON.stringify(value)};\n`, {
      mode: 0o700,
    });
    imports.push(`import ${JSON.stringify(`./${name}`)};`);
  }
  await fs.writeFile(
    path.join(source, "worker.mjs"),
    `${imports.join("\n")}\nimport fs from "node:fs";fs.appendFileSync(${JSON.stringify(marker)}, "prewarm\\n");\n`,
    { mode: 0o700 },
  );
  for (const name of files.slice(1, 3)) {
    await fs.writeFile(path.join(source, name), "export {};\n", { mode: 0o700 });
  }
  const manifest = await readWorkerBundleDirectoryManifest({
    root: source,
    limits: DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS,
  });
  const archive = await buffer(tar.create({ cwd: source, gzip: true, noDirRecurse: true }, files));
  const input: NodeWorkerBundleInstallInput = {
    gatewayNamespace: "gateway-benchmark",
    bundlePrewarm: 1,
    build: {
      bundleHash: hashWorkerBundleManifest(manifest),
      openclawVersion: "2026.8.1",
      protocolFeatures: [],
    },
    archive: {
      token: "A".repeat(43),
      bytes: archive.byteLength,
      sha256: createHash("sha256").update(archive).digest("hex"),
    },
  };
  let requests = 0;
  server.on("request", (_req, res) => {
    requests++;
    res.writeHead(200, { "content-length": archive.byteLength });
    res.end(archive);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const gatewayUrl = `ws://127.0.0.1:${address.port}`;
  const options = (installRoot: string) => ({
    root: installRoot,
    reusePreparedPrewarm: true,
    env: { PATH: process.env.PATH, NODE_COMPILE_CACHE: path.join(installRoot, "compile-cache") },
  });
  const preparedRoot = path.join(root, "prepared-snapshot");
  await new NodeWorkerBundleInstaller(options(preparedRoot)).ensure({ input, gatewayUrl });
  const prewarms = async () => (await fs.readFile(marker, "utf8")).trim().split("\n").length;
  const rows: { kind: string; ms: number; downloads: number; prewarmChildren: number }[] = [];
  for (let sample = 0; sample < 5; sample++) {
    for (const kind of ["baseline", "candidate"]) {
      const before = { requests, prewarms: await prewarms() };
      const start = performance.now();
      const forkOptions = options(path.join(root, `fork-${kind}-${sample}`));
      if (kind === "candidate") {
        await fs.cp(path.join(preparedRoot, "compile-cache"), forkOptions.env.NODE_COMPILE_CACHE, {
          recursive: true,
        });
      }
      const installer =
        kind === "baseline"
          ? new BaselineInstaller(forkOptions)
          : new NodeWorkerBundleInstaller({ ...forkOptions, root: preparedRoot });
      assert.deepEqual(await installer.ensure({ input, gatewayUrl }), input.build);
      const ms = performance.now() - start;
      const row = {
        kind,
        ms,
        downloads: requests - before.requests,
        prewarmChildren: (await prewarms()) - before.prewarms,
      };
      assert.equal(row.downloads, kind === "baseline" ? 1 : 0);
      assert.equal(row.prewarmChildren, kind === "baseline" ? 1 : 0);
      rows.push(row);
    }
  }
  console.log(
    JSON.stringify(
      {
        workload: {
          files: files.length,
          expandedBytes: manifest.reduce((sum, entry) => sum + entry.size, 0),
          archiveBytes: archive.length,
        },
        platform: process.platform,
        node: process.version,
        loadAverage: os.loadavg(),
        rows,
        summary: Object.fromEntries(
          ["baseline", "candidate"].map((kind) => {
            const samples = rows.filter((row) => row.kind === kind);
            const times = samples.map((row) => row.ms).toSorted((a, b) => a - b);
            return [
              kind,
              {
                medianMs: times[2],
                p95Ms: times[4],
                rangeMs: [times[0], times[4]],
                downloads: samples[0]!.downloads,
                prewarmChildren: samples[0]!.prewarmChildren,
              },
            ];
          }),
        ),
      },
      null,
      2,
    ),
  );
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  await fs.rm(root, { recursive: true, force: true });
}
