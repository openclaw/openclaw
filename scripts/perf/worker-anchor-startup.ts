// Build each revision with: node --import ./scripts/tsx.mjs scripts/perf/worker-anchor-startup.ts build <root>
// Measure interleaved fresh anchors: node --import ./scripts/tsx.mjs scripts/perf/worker-anchor-startup.ts measure <baseline-root> <candidate-root>
// Linux: run under strace -f -ttt -T -e trace=process -o <trace> to join clone timestamps by the printed PIDs.
// The wall-time field ends at the ready receipt; kernel clone timestamps give spawn-to-spawn time.
// Acceptance: no candidate compile-cache misses before spawn; lower median and p95 spawn latency.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ServiceChildStart } from "../../src/process/supervisor/service-child-protocol.js";

const [mode, ...roots] = process.argv.slice(2);
const entry = "process/supervisor/service-child-group-anchor";
assert(roots.length > 0 && roots.every(path.isAbsolute), "Pass absolute installed bundle roots");
if (mode === "build") {
  const [{ build }, { default: configs }] = await Promise.all([
    import("tsdown"),
    import("../../tsdown.config.ts"),
  ]);
  const config = configs.find(
    (value) =>
      value.entry &&
      !Array.isArray(value.entry) &&
      typeof value.entry === "object" &&
      Object.hasOwn(value.entry, entry),
  );
  assert(config, "Missing production anchor build");
  await mkdir(roots[0]!, { recursive: true });
  const { bundles } = await build({ ...config, config: false, outDir: roots[0], clean: false });
  for (const bundle of bundles) {
    await bundle[Symbol.asyncDispose]();
  }
  await writeFile(path.join(roots[0]!, "package.json"), '{"type":"module"}\n');
  await symlink(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    path.join(roots[0]!, "node_modules"),
  );
} else {
  assert(mode === "measure" && roots.length === 2, "Use measure <baseline-root> <candidate-root>");
  const rows: Array<{
    arm: string;
    sample: number;
    milliseconds: number;
    hits: number;
    misses: number;
  }> = [];
  const executeFile = promisify(execFile);
  const probeRoot = await mkdtemp(path.join(roots[0]!, "measure-"));
  const environments = roots.map((root) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_COMPILE_CACHE: path.join(probeRoot, path.basename(root)),
      NODE_DEBUG_NATIVE: "COMPILE_CACHE",
    };
    delete env.NODE_DISABLE_COMPILE_CACHE;
    delete env.NODE_OPTIONS;
    return env;
  });
  await executeFile(
    process.execPath,
    [path.join(roots[1]!, `${entry}.js`), "--internal-worker-prewarm"],
    { env: environments[1] },
  );
  for (let sample = 0; sample < 7; sample++) {
    for (const [index, root] of roots.entries()) {
      const arm = index === 0 ? "baseline" : "candidate";
      const started = performance.timeOrigin + performance.now();
      const child = spawn(process.execPath, [path.join(root, `${entry}.js`)], {
        detached: true,
        env: environments[index],
        stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "ipc"],
      });
      const closed = once(child, "close");
      const control = child.stdio[3];
      const lineage = child.stdio[4];
      assert(control instanceof Duplex && lineage instanceof Duplex);
      let stderr = "";
      let spawnTime = "";
      let workerPid: number | undefined;
      child.stdout!.resume();
      child.stderr!.on("data", (chunk) => {
        stderr += String(chunk);
      });
      lineage.resume();
      const start: ServiceChildStart = {
        type: "start",
        generation: "anchor-benchmark",
        ownedWorker: true,
        cleanupBinding: {
          databasePath: path.join(probeRoot, "unused.sqlite"),
          externallySupervised: false,
          launchId: "benchmark",
          planHash: "a".repeat(64),
          supervisor: { pid: process.pid, startTime: 0 },
        },
        command: process.execPath,
        args: ["-e", "process.on('message', () => {})"],
        env: {},
        stdinMode: "pipe-closed",
        controlFd: 3,
        lineageFd: 4,
        acknowledgeClosing: true,
        ...(process.platform === "linux" ? { treeOwnership: "linux-subreaper" } : {}),
      };
      let pending = "";
      control.on("data", (chunk) => {
        pending += String(chunk);
        for (let newline; (newline = pending.indexOf("\n")) >= 0;) {
          const message = JSON.parse(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
          if (message.type === "ready" || message.type === "startup-error") {
            if (message.type === "ready") {
              spawnTime = String(performance.timeOrigin + performance.now());
              workerPid = message.commandPid;
            } else {
              stderr += message.error;
            }
            process.kill(-child.pid!, "SIGKILL");
          }
        }
      });
      try {
        child.send(start);
        await closed;
        assert(spawnTime, stderr);
        const row = {
          arm,
          sample,
          anchorPid: child.pid!,
          workerPid,
          milliseconds: Number(spawnTime) - started,
          hits: (stderr.match(/\[compile cache\] V8 code cache .* was accepted/gu) ?? []).length,
          misses: (
            stderr.match(/\[compile cache\] reading cache .*no such file or directory/gu) ?? []
          ).length,
        };
        rows.push(row);
        await writeFile(path.join(probeRoot, `${arm}-${sample}.log`), stderr);
        console.log(JSON.stringify(row));
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          process.kill(-child.pid!, "SIGKILL");
        }
        await closed;
      }
    }
  }
  for (const arm of ["baseline", "candidate"]) {
    const samples = rows
      .filter((row) => row.arm === arm)
      .map((row) => row.milliseconds)
      .toSorted((a, b) => a - b);
    console.log(
      JSON.stringify({
        arm,
        median: samples[3],
        p95: samples[6],
        min: samples[0],
        max: samples[6],
        load: loadavg(),
        node: process.version,
        logs: probeRoot,
      }),
    );
  }
}
