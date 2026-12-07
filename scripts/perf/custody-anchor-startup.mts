// Build: node --import ./scripts/tsx.mjs scripts/perf/custody-anchor-startup.mts build <output>
// Measure: node scripts/perf/custody-anchor-startup.mts measure <output> <anchor.js> [anchor.js...]
// Five interleaved fresh processes per entry after priming, with a shared warm compile cache.
// --cold gives each process an empty compile cache; --profile records loads/CPU separately.
// --throttle alternates SIGSTOP/SIGCONT every 5 ms until ready (a 50% duty-cycle proxy).
// Accept lower median/p95 spawn-to-ready, preserving worker start gating and clean retirement.
// Linux exercises native subreaper custody; macOS is only a process-group startup proxy.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ServiceChildAnchorMessage } from "../../src/process/supervisor/service-child-protocol.js";

const profile = process.argv.includes("--profile");
const cold = process.argv.includes("--cold");
const throttle = process.argv.includes("--throttle");
const [mode, output, ...entries] = process.argv
  .slice(2)
  .filter((arg) => !["--profile", "--cold", "--throttle"].includes(arg));
assert(output && path.isAbsolute(output), "Pass an absolute output directory");
await mkdir(output, { recursive: true });
if (mode === "build") {
  const { build } = await import("tsdown");
  const { default: configs } = await import("../../tsdown.config.ts");
  const name = "process/supervisor/service-child-group-anchor";
  const config = configs.find(
    (entry) =>
      entry.entry &&
      typeof entry.entry === "object" &&
      !Array.isArray(entry.entry) &&
      Object.hasOwn(entry.entry, name),
  );
  assert(config, "Missing native custody anchor build config");
  const { bundles } = await build({ ...config, config: false, outDir: output, clean: false });
  for (const bundle of bundles) {
    await bundle[Symbol.asyncDispose]();
  }
  await symlink(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    path.join(output, "node_modules"),
  );
} else {
  assert(mode === "measure" && entries.length > 0, "Pass measure and built anchor entries");
  assert(process.platform === "linux" || process.platform === "darwin", "Requires Linux or macOS");
  const home = path.join(output, "home");
  const state = path.join(output, "state");
  await mkdir(home, { recursive: true });
  await mkdir(state, { recursive: true });
  const rows: {
    entry: string;
    sample: number;
    readyMs: number;
    throttle: boolean;
    load: number[];
  }[] = [];
  for (let sample = -1; sample < (profile ? 0 : 5); sample++) {
    for (const entry of sample % 2 === 0 ? entries.toReversed() : entries) {
      let measuredEntry = path.resolve(entry);
      if (profile) {
        const prefix = path.join(output, `entry-${entries.indexOf(entry)}`);
        measuredEntry = `${prefix}.mjs`;
        await writeFile(
          measuredEntry,
          `
import cp from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
const loaded = [];
registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
const session = new Session(); session.connect();
session.post('Profiler.enable'); session.post('Profiler.start');
const spawn = cp.spawn;
cp.spawn = function(...args) {
  const cpu = process.cpuUsage();
  writeFileSync(${JSON.stringify(`${prefix}-loads.json`)}, JSON.stringify({
    loaded, cpuMs: (cpu.user + cpu.system) / 1000, maxRSS: process.resourceUsage().maxRSS
  }));
  session.post('Profiler.stop', (error, result) => {
    if (error) throw error;
    writeFileSync(${JSON.stringify(`${prefix}.cpuprofile`)}, JSON.stringify(result.profile));
    session.disconnect();
  });
  return spawn.apply(this, args);
};
syncBuiltinESMExports();
await import(${JSON.stringify(pathToFileURL(path.resolve(entry)).href)});
`,
        );
      }
      const started = performance.now();
      const child: ChildProcess = spawn(process.execPath, [measuredEntry], {
        detached: true,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          OPENCLAW_HOME: home,
          OPENCLAW_STATE_DIR: state,
          OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
          NODE_COMPILE_CACHE: path.join(
            output,
            cold ? `compile-cache-${entries.indexOf(entry)}-${sample}` : "compile-cache",
          ),
        },
        stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "ipc"],
      });
      const exited = once(child, "exit");
      let stopped = false;
      const limiter = throttle
        ? setInterval(() => {
            stopped = !stopped;
            child.kill(stopped ? "SIGSTOP" : "SIGCONT");
          }, 5)
        : undefined;
      const releaseCpu = () => {
        clearInterval(limiter);
        if (stopped) {
          child.kill("SIGCONT");
          stopped = false;
        }
      };
      const control = child.stdio[3];
      const lineage = child.stdio[4];
      assert(control instanceof Duplex && lineage instanceof Duplex);
      let sequence = 0;
      const generation = "anchor-startup-measure";
      const send = (payload: object) =>
        control.write(JSON.stringify({ ...payload, generation, sequence: ++sequence }) + "\n");
      let stderr = "";
      child.stderr!.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdout!.resume();
      control.on("error", () => {});
      lineage.on("end", () => send({ type: "lineage-closed" }));
      lineage.resume();
      let pending = "";
      let readyMs: number | undefined;
      let rootExited = false;
      let closed = false;
      control.on("data", (chunk: Buffer) => {
        pending += chunk.toString();
        for (let end; (end = pending.indexOf("\n")) >= 0;) {
          const message = JSON.parse(pending.slice(0, end)) as ServiceChildAnchorMessage;
          pending = pending.slice(end + 1);
          if (message.type === "ready") {
            readyMs = performance.now() - started;
            releaseCpu();
            send({ type: "worker-start" });
          } else if (message.type === "root-result") {
            assert.equal(message.code, 0);
            rootExited = true;
          } else if (message.type === "closing") {
            if (process.platform === "linux") {
              assert.equal(message.descendantsReaped, true);
            }
            closed = true;
            send({ type: "closing-ack", closingSequence: message.sequence });
          } else if (message.type === "startup-error") {
            send({ type: "startup-error-ack" });
          }
        }
      });
      try {
        child.send({
          type: "start",
          generation,
          command: process.execPath,
          args: ["-e", "process.once('message', () => process.disconnect());"],
          env: {},
          stdinMode: "pipe-closed",
          controlFd: 3,
          lineageFd: 4,
          parentLineageFds: [],
          acknowledgeClosing: true,
          ownedWorker: true,
          ...(process.platform === "linux" ? { treeOwnership: "linux-subreaper" } : {}),
          cleanupBinding: {
            databasePath: path.join(output, "absent-state.sqlite"),
            externallySupervised: false,
            launchId: "synthetic-startup",
            planHash: "a".repeat(64),
            supervisor: { pid: process.pid, startTime: 1 },
          },
        });
        const [code, signal] = await exited;
        assert.equal(code, process.platform === "linux" ? 0 : null, stderr);
        assert.equal(signal, process.platform === "linux" ? null : "SIGKILL", stderr);
        assert(readyMs !== undefined && rootExited && closed, stderr);
        const row = { entry, sample, readyMs, throttle, load: loadavg() };
        rows.push(row);
        console.log(JSON.stringify(row));
      } finally {
        releaseCpu();
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        await exited;
      }
    }
  }
  await writeFile(path.join(output, "results.json"), JSON.stringify(rows, null, 2) + "\n");
}
