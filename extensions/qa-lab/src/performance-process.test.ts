import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { runQaGatewayCliCommand } from "./gateway-child-command.js";
import { QaGatewayChildLifecycle } from "./gateway-child-lifecycle.js";
import { resolveQaNodeExecPath } from "./node-exec.js";
import { assertQaPerformanceAnswer } from "./performance-answer.js";
import { compressQaPerformanceTraces, qaPerformanceTraceArgs } from "./performance-artifacts.js";
import { createQaPerformanceSampler } from "./performance-sampling.js";
import { readProcessTreeRssBytes } from "./process-tree-cpu.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup().catch((error: unknown) => errors.push(error));
  }
  if (errors.length) {
    throw new AggregateError(errors, "performance fixture cleanup failed");
  }
});

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

describe("QA performance real process boundaries", () => {
  it(
    "samples a real CLI process tree and confirms descendants die on cancellation",
    { timeout: 20_000 },
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qa-performance-process-"));
      cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
      const childFile = path.join(dir, "child-pid");
      const lifetime = new QaGatewayChildLifecycle();
      cleanups.push(() => lifetime.stop());
      let rootPid: number | null = null;
      lifetime.onProcessSpawn = ({ pid }) => {
        rootPid = pid;
      };
      const pending = runQaGatewayCliCommand({
        lifetime,
        executablePath: await resolveQaNodeExecPath(),
        cwd: dir,
        env: process.env,
        argsPrefix: [
          "--input-type=module",
          "--eval",
          `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const child = spawn(process.execPath, ["-e", "globalThis.bytes=Buffer.alloc(16*1024*1024,1);process.stdout.write('ready');setInterval(()=>{},1000)"], { stdio: ["ignore", "pipe", "ignore"] });
        child.stdout.once("data", () => writeFileSync(${JSON.stringify(childFile)}, String(child.pid)));
        setInterval(()=>{},1000);
      `,
        ],
        args: [],
      }).then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error }),
      );
      const deadline = Date.now() + 10_000;
      let childPid: number | undefined;
      while (Date.now() < deadline) {
        try {
          childPid = Number(await fs.readFile(childFile, "utf8"));
          break;
        } catch {
          await sleep(25);
        }
      }
      expect(rootPid).toBeGreaterThan(1);
      expect(childPid).toBeGreaterThan(1);
      const sampler = createQaPerformanceSampler({
        name: "cold-agent-turn",
        role: "agent-cli-tree",
        rootPid: () => rootPid,
        intervalMs: 50,
      });
      sampler.take();
      const phase = sampler.stop();
      expect(phase.resources.length).toBeGreaterThanOrEqual(2);
      expect(phase.sampling.observedPeakRssBytes).toBeGreaterThan(
        readProcessTreeRssBytes(childPid) ?? Infinity,
      );
      expect(phase.resources.every((row) => row.rootPid === rootPid)).toBe(true);
      expect(phase.sampling.collectionMs).toBe(
        phase.resources.reduce((sum, row) => sum + row.collectionMs, 0),
      );
      const stopped = await lifetime.stop();
      expect(stopped.errors).toEqual([]);
      expect(stopped.process).toBe("confirmed-stopped");
      expect((await pending).error).toBeInstanceOf(Error);
      expect(alive(rootPid!)).toBe(false);
      expect(alive(childPid!)).toBe(false);
    },
  );

  it(
    "observes a real provider response body window without persisting request content",
    { timeout: 20_000 },
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qa-performance-provider-"));
      cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
      const output = path.join(dir, "timings.jsonl");
      const server = createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("part");
        setTimeout(() => res.end("done"), 100);
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      cleanups.push(
        () =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => {
              if (error) {
                reject(error);
              } else {
                resolve();
              }
            });
          }),
      );
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("fixture listener missing");
      }
      const origin = `http://127.0.0.1:${address.port}`;
      const lifetime = new QaGatewayChildLifecycle();
      cleanups.push(() => lifetime.stop());
      await runQaGatewayCliCommand({
        lifetime,
        executablePath: await resolveQaNodeExecPath(),
        cwd: dir,
        env: {
          ...process.env,
          OPENCLAW_QA_PERFORMANCE_PROVIDER_TIMINGS: output,
          OPENCLAW_QA_PERFORMANCE_PROVIDER_ORIGIN: origin,
        },
        argsPrefix: [
          "--import",
          fileURLToPath(new URL("./performance-observer.mjs", import.meta.url)),
          "--input-type=module",
          "--eval",
          `await (await fetch("${origin}/private?token=never-record", {method:"POST",body:"private-prompt"})).text();`,
        ],
        args: [],
      });
      const raw = await fs.readFile(output, "utf8");
      const rows = raw
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              startedAt: number;
              finishedAt: number;
              headersAt: number;
              status: string;
            },
        );
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (!row) {
        throw new Error("missing provider observation");
      }
      expect(row.status).toBe("complete");
      expect(row.finishedAt - row.startedAt).toBeGreaterThanOrEqual(90);
      expect(row.headersAt).toBeGreaterThanOrEqual(row.startedAt);
      expect(raw).not.toContain("never-record");
      expect(raw).not.toContain("private-prompt");
    },
  );

  it(
    "captures CPU, heap and trace diagnostics while worker threads do heavy file I/O",
    { timeout: 20_000 },
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qa-performance-profile-"));
      cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
      const lifetime = new QaGatewayChildLifecycle();
      cleanups.push(() => lifetime.stop());
      await runQaGatewayCliCommand({
        lifetime,
        executablePath: await resolveQaNodeExecPath(),
        cwd: dir,
        env: { ...process.env, OPENCLAW_QA_PERFORMANCE_PROFILE_DIR: dir },
        argsPrefix: [
          ...qaPerformanceTraceArgs(dir),
          "--import",
          fileURLToPath(new URL("./performance-profiler.mjs", import.meta.url)),
          "--input-type=module",
          "--eval",
          `import { Worker } from "node:worker_threads";
          const source = 'const { existsSync } = require("node:fs"); for (let i = 0; i < 100_000; i++) existsSync("/missing");';
          for (let i = 0; i < 6; i++) new Worker(source, { eval: true, execArgv: [] });`,
        ],
        args: ["--", "agent", "--local"],
      });
      await compressQaPerformanceTraces(dir);
      const files = await fs.readdir(dir);
      const cpu = files.find((file) => file.endsWith(".cpuprofile"));
      const heap = files.find((file) => file.endsWith(".heapsnapshot.br"));
      const trace = files.find((file) => file.startsWith("trace-") && file.endsWith(".json.gz"));
      if (!cpu || !heap || !trace) {
        throw new Error("real profiling artifacts missing");
      }
      const profile = JSON.parse(await fs.readFile(path.join(dir, cpu), "utf8")) as {
        nodes: unknown[];
      };
      const snapshot = JSON.parse(
        brotliDecompressSync(await fs.readFile(path.join(dir, heap))).toString("utf8"),
      ) as { snapshot: unknown; nodes: unknown[] };
      const events = JSON.parse(
        gunzipSync(await fs.readFile(path.join(dir, trace))).toString("utf8"),
      ) as {
        traceEvents: unknown[];
      };
      expect(profile.nodes.length).toBeGreaterThan(0);
      expect(snapshot.snapshot).toBeTruthy();
      expect(snapshot.nodes.length).toBeGreaterThan(0);
      expect(events.traceEvents.length).toBeGreaterThan(0);
      expect(files.some((file) => file.endsWith(".heapsnapshot"))).toBe(false);
    },
  );

  it("rejects stale history matches, metadata markers, and wrong final payloads", () => {
    expect(() =>
      assertQaPerformanceAnswer({
        messages: [
          { role: "assistant", content: "QA_PERFORMANCE_OK" },
          { role: "assistant", content: "wrong" },
        ],
      }),
    ).toThrow(/final assistant/);
    expect(() =>
      assertQaPerformanceAnswer({
        payloads: [{ text: "wrong" }],
        meta: { role: "assistant", content: "QA_PERFORMANCE_OK" },
      }),
    ).toThrow(/final assistant/);
    expect(() =>
      assertQaPerformanceAnswer({ payloads: [{ text: "QA_PERFORMANCE_OK" }, { text: "wrong" }] }),
    ).toThrow(/final assistant/);
    expect(() =>
      assertQaPerformanceAnswer({
        messages: [{ role: "assistant", content: [{ type: "text", text: "QA_PERFORMANCE_OK" }] }],
      }),
    ).not.toThrow();
    expect(() =>
      assertQaPerformanceAnswer({ result: { payloads: [{ text: "QA_PERFORMANCE_OK" }] } }),
    ).not.toThrow();
  });
});

it(
  "does not report worker event loops as the root process event loop",
  { timeout: 20_000 },
  async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qa-performance-worker-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const output = path.join(dir, "worker-observations.jsonl");
    const worker = path.join(dir, "worker.mjs");
    const main = path.join(dir, "main.mjs");
    await fs.writeFile(worker, "await new Promise(resolve => setTimeout(resolve, 300));");
    await fs.writeFile(
      main,
      `import { Worker } from "node:worker_threads";
    const worker = new Worker(${JSON.stringify(worker)}, { env: { ...process.env, OPENCLAW_QA_PERFORMANCE_RUNTIME_SAMPLES: ${JSON.stringify(output)} } });
    await new Promise((resolve, reject) => { worker.once("exit", resolve); worker.once("error", reject); });`,
    );
    const lifetime = new QaGatewayChildLifecycle();
    cleanups.push(() => lifetime.stop());
    await runQaGatewayCliCommand({
      lifetime,
      executablePath: await resolveQaNodeExecPath(),
      cwd: dir,
      env: { ...process.env, OPENCLAW_QA_PERFORMANCE_RUNTIME_SAMPLES: undefined },
      argsPrefix: [
        "--import",
        fileURLToPath(new URL("./performance-observer.mjs", import.meta.url)),
        main,
      ],
      args: [],
    });
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it(
  "collects Gateway profiles only after the explicit finish signal",
  { timeout: 20_000 },
  async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qa-gateway-profile-trigger-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const output = path.join(dir, "profiles");
    await fs.mkdir(output);
    const main = path.join(dir, "main.mjs");
    await fs.writeFile(
      main,
      `
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
const directory = process.env.OPENCLAW_QA_PERFORMANCE_PROFILE_DIR;
process.emit("beforeExit", 0);
await sleep(250);
assert.deepEqual(await fs.readdir(directory), []);
process.kill(process.pid,"SIGUSR1");
const marker = directory+"/complete-"+process.pid+".json";
for (let attempt = 0; ; attempt++) {
  try { await fs.access(marker); break; } catch {
    if (attempt === 199) throw Error("profile completion marker missing");
    await sleep(25);
  }
}
assert.equal(JSON.parse(await fs.readFile(marker,"utf8")).pid,process.pid);
`,
    );
    const lifetime = new QaGatewayChildLifecycle();
    cleanups.push(() => lifetime.stop());
    await runQaGatewayCliCommand({
      lifetime,
      executablePath: await resolveQaNodeExecPath(),
      cwd: dir,
      env: { ...process.env, OPENCLAW_QA_PERFORMANCE_PROFILE_DIR: output },
      argsPrefix: [
        "--import",
        fileURLToPath(new URL("./performance-profiler.mjs", import.meta.url)),
        main,
      ],
      args: ["gateway", "run"],
    });
    const files = await fs.readdir(output);
    expect(files.some((file) => file.endsWith(".cpuprofile"))).toBe(true);
    expect(files.some((file) => file.endsWith(".heapsnapshot.br"))).toBe(true);
  },
);
