import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { GatewayClient } from "../../packages/gateway-client/src/client.ts";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.ts";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  gatewayBenchCpuProfileArgs,
  summarizeNumbers,
} from "../lib/gateway-bench-runtime.ts";

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    candidate: { type: "string" },
    output: { type: "string" },
    rounds: { type: "string", default: "5" },
    "tree-files": { type: "string", default: "50000" },
    "settle-ms": { type: "string", default: "60000" },
    polling: { type: "boolean", default: false },
    "cpu-prof": { type: "boolean", default: false },
    "poll-interval-ms": { type: "string", default: "2000" },
  },
});
assert(values.baseline && values.candidate, "--baseline and --candidate name openclaw.mjs entries");
assert(values.output, "--output must name a new directory");
assert.equal(process.platform, "linux", "Thread and memory samples read /proc");
const output = path.resolve(values.output);
const rounds = Number(values.rounds);
const treeFiles = Number(values["tree-files"]);
const settleMs = Number(values["settle-ms"]);
assert(Number.isSafeInteger(rounds) && rounds > 0);
assert(Number.isSafeInteger(treeFiles) && treeFiles >= 0);
const arms = { baseline: path.resolve(values.baseline), candidate: path.resolve(values.candidate) };
const token = "synthetic-memory-watch-measure-token";
const tree = path.join(output, "tree");
const indexWaitMs = values.polling ? 120_000 : 60_000;
const probes = treeFiles > 0 ? (["memory", "extra"] as const) : (["memory"] as const);

type Sample = Awaited<ReturnType<typeof runGateway>>;

await fs.mkdir(output);
await seedTree();
const samples: Sample[] = [];
for (let round = 1; round <= rounds; round++) {
  for (const phase of ["cold", "warm"] as const) {
    for (const arm of ["baseline", "candidate"] as const) {
      samples.push(await runGateway(round, arm, phase));
    }
  }
}
const summary = summarize(samples);
await fs.writeFile(path.join(output, "samples.json"), `${JSON.stringify(samples, null, 2)}\n`);
await fs.writeFile(path.join(output, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));

async function seedTree() {
  await fs.mkdir(tree);
  for (let index = 0; index < treeFiles; index++) {
    const dir = path.join(tree, `dir-${Math.floor(index / 100)}`);
    if (index % 100 === 0) {
      await fs.mkdir(dir, { recursive: true });
    }
    const markdown = index % 10 === 0;
    await fs.writeFile(
      path.join(dir, `file-${index}.${markdown ? "md" : "txt"}`),
      markdown ? `# Reference ${index}\nSynthetic reference note ${index}.\n` : "x".repeat(512),
    );
  }
}

async function seedWorkspace(workspace: string) {
  await fs.mkdir(path.join(workspace, "memory"), { recursive: true });
  await fs.writeFile(path.join(workspace, "MEMORY.md"), "# Memory\nSynthetic long-term note.\n");
  for (let index = 0; index < 20; index++) {
    await fs.writeFile(
      path.join(workspace, "memory", `2026-12-${String(index + 1).padStart(2, "0")}.md`),
      `# Day ${index}\nSynthetic daily note ${index}.\n`,
    );
  }
}

async function readProc(pid: number) {
  const status = await fs.readFile(`/proc/${pid}/status`, "utf8");
  const field = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "mu").exec(status)?.[1]);
  const cpuMs = (stat: string) => {
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(fields[11]) + Number(fields[12])) * 10;
  };
  const threads = await Promise.all(
    (await fs.readdir(`/proc/${pid}/task`)).map(async (id) => {
      try {
        const [name, stat] = await Promise.all([
          fs.readFile(`/proc/${pid}/task/${id}/comm`, "utf8"),
          fs.readFile(`/proc/${pid}/task/${id}/stat`, "utf8"),
        ]);
        return { id: Number(id), name: name.trim(), cpuMs: cpuMs(stat) };
      } catch {
        return { id: Number(id), name: "", cpuMs: 0 };
      }
    }),
  );
  return {
    rssAnonMiB: field("RssAnon") / 1024,
    rssMiB: field("VmRSS") / 1024,
    peakRssMiB: field("VmHWM") / 1024,
    threads: threads.length,
    memoryFilesThreads: threads.filter(({ name }) => name === "memory-files").length,
    workerThreads: threads.filter(({ name }) => name === "WorkerThread").length,
    processCpuMs: cpuMs(await fs.readFile(`/proc/${pid}/stat`, "utf8")),
    mainThreadCpuMs: threads.find(({ id }) => id === pid)?.cpuMs ?? 0,
  };
}

function indexed(database: string, needle: string): boolean {
  try {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const row = db
        .prepare("select count(*) as n from memory_index_chunks where text like ?")
        .get(`%${needle}%`) as { n: number };
      return row.n > 0;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

async function connect(port: number, exited: Promise<unknown>) {
  const deadline = performance.now() + 120_000;
  while (performance.now() < deadline) {
    const hello = Promise.withResolvers<void>();
    const client = new GatewayClient({
      url: `ws://127.0.0.1:${port}`,
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      clientName: "gateway-client",
      clientDisplayName: "memory-watch-lean-measure",
      platform: process.platform,
      mode: "backend",
      role: "operator",
      scopes: ["operator.read", "operator.admin"],
      token,
      caps: [],
      deviceIdentity: null,
      requestTimeoutMs: 120_000,
      onHelloOk: () => hello.resolve(),
      onConnectError: (error) => hello.reject(error),
    });
    client.start();
    try {
      await Promise.race([
        hello.promise,
        delay(2_000).then(() => {
          throw new Error("connect timeout");
        }),
        exited.then(() => {
          throw new Error("Gateway exited before readiness");
        }),
      ]);
      return client;
    } catch (error) {
      client.stop();
      if (error instanceof Error && error.message.startsWith("Gateway exited")) {
        throw error;
      }
      await delay(250);
    }
  }
  throw new Error("Gateway did not accept a connection");
}

async function runGateway(round: number, arm: keyof typeof arms, phase: "cold" | "warm") {
  const name = `${round}-${arm}`;
  const root = path.join(output, "runs", name);
  const runDir = path.join(root, phase);
  const workspace = path.join(root, "workspace");
  if (phase === "cold") {
    await seedWorkspace(workspace);
  }
  await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(path.join(tree, "probe.md"), "# Probe\nExtra path probe.\n");
  const configPath = path.join(root, "openclaw.json");
  await fs.writeFile(
    configPath,
    `${JSON.stringify(
      {
        ...BASE_GATEWAY_BENCH_CONFIG,
        gateway: {
          ...BASE_GATEWAY_BENCH_CONFIG.gateway,
          auth: { mode: "token", token },
          resources: { profile: "lean" },
        },
        agents: { entries: { main: { workspace } } },
        memory: {
          search: { enabled: true, provider: "none", extraPaths: treeFiles > 0 ? [tree] : [] },
        },
        cron: { enabled: false },
      },
      null,
      2,
    )}\n`,
  );
  const port = await getFreePort();
  const load = os.loadavg();
  const startedAt = performance.now();
  const child = spawn(
    process.execPath,
    buildGatewayBenchChildArgs(
      arms[arm],
      port,
      gatewayBenchCpuProfileArgs(values["cpu-prof"] ? path.join(runDir, "cpu") : undefined),
      "token",
    ),
    {
      env: {
        ...createGatewayBenchEnv(path.join(root, "home"), configPath, {
          startupTrace: false,
          caseEnv: {
            OPENCLAW_SKIP_CHANNELS: "1",
            ...(values.polling
              ? { CHOKIDAR_USEPOLLING: "1", CHOKIDAR_INTERVAL: values["poll-interval-ms"] }
              : {}),
          },
        }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  assert(child.pid && child.stdout && child.stderr);
  const pid = child.pid;
  const log = createWriteStream(path.join(runDir, "gateway.log"));
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  const exited = once(child, "close");
  void exited.catch(() => {});
  let client: GatewayClient | undefined;
  const heartbeatState = { running: true };
  let heartbeat: Promise<void> | undefined;
  try {
    client = await connect(port, exited);
    const connectedMs = performance.now() - startedAt;
    const ready = await readProc(pid);
    const health: Array<{ start: number; end: number }> = [];
    const gateway = client;
    heartbeat = (async () => {
      while (heartbeatState.running) {
        const start = performance.now();
        await gateway.request("health", {});
        health.push({ start, end: performance.now() });
        await delay(25);
      }
    })();
    const searchStart = performance.now();
    await client.request("memory.search", { query: "synthetic", agentId: "main" });
    const searchMs = performance.now() - searchStart;
    const needles = { memory: `memory-${name}-${phase}`, extra: `extra-${name}-${phase}` };
    const editAt = performance.now();
    await fs.appendFile(path.join(workspace, "memory", "2026-12-01.md"), `\n${needles.memory}\n`);
    if (treeFiles > 0) {
      await fs.appendFile(path.join(tree, "probe.md"), `\n${needles.extra}\n`);
    }
    const database = path.join(
      root,
      "home",
      "state",
      "agents",
      "main",
      "agent",
      "openclaw-agent.sqlite",
    );
    const indexedMs: Record<keyof typeof needles, number | null> = { memory: null, extra: null };
    while (performance.now() - editAt < indexWaitMs) {
      for (const key of probes) {
        if (indexedMs[key] === null && indexed(database, needles[key])) {
          indexedMs[key] = performance.now() - editAt;
        }
      }
      if (probes.every((key) => indexedMs[key] !== null)) {
        break;
      }
      await delay(100);
    }
    const windowEnd = performance.now();
    heartbeatState.running = false;
    await heartbeat;
    const window = health
      .filter((sample) => sample.start >= searchStart && sample.start < windowEnd)
      .map((sample) => sample.end - sample.start);
    await delay(settleMs);
    const settled = await readProc(pid);
    client.stop();
    client = undefined;
    const stopStart = performance.now();
    child.kill("SIGTERM");
    const [code, signal] = await exited;
    const stopMs = performance.now() - stopStart;
    log.end();
    const logText = await fs.readFile(path.join(runDir, "gateway.log"), "utf8");
    const sample = {
      round,
      arm,
      phase,
      polling: values.polling,
      treeFiles,
      load,
      connectedMs,
      searchMs,
      indexedMs,
      health: { requests: window.length, ...summarizeNumbers(window) },
      ready,
      settled,
      cpuMs: {
        process: settled.processCpuMs - ready.processCpuMs,
        mainThread: settled.mainThreadCpuMs - ready.mainThreadCpuMs,
      },
      exit: { code, signal, stopMs },
      watcherWarnings: logText
        .split("\n")
        .filter((line) =>
          /memory file worker|memory workspace watcher|memory sync failed/iu.test(line),
        ).length,
    };
    await fs.writeFile(path.join(runDir, "result.json"), `${JSON.stringify(sample, null, 2)}\n`);
    console.error(
      `${name} ${phase}: settled anon ${settled.rssAnonMiB.toFixed(0)} MiB, threads ${settled.threads}, memory-files ${settled.memoryFilesThreads}, cpu ${sample.cpuMs.process}/${sample.cpuMs.mainThread} ms, health p95 ${sample.health.p95?.toFixed(1)} ms, indexed ${indexedMs.memory?.toFixed(0)}/${indexedMs.extra?.toFixed(0)} ms`,
    );
    return sample;
  } finally {
    heartbeatState.running = false;
    await heartbeat?.catch(() => {});
    client?.stop();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited.catch(() => {});
    }
    log.end();
  }
}

function summarize(all: Sample[]) {
  const metrics: Record<string, (sample: Sample) => number | null | undefined> = {
    settledRssAnonMiB: (sample) => sample.settled.rssAnonMiB,
    settledRssMiB: (sample) => sample.settled.rssMiB,
    peakRssMiB: (sample) => sample.settled.peakRssMiB,
    readyRssAnonMiB: (sample) => sample.ready.rssAnonMiB,
    settledThreads: (sample) => sample.settled.threads,
    settledMemoryFilesThreads: (sample) => sample.settled.memoryFilesThreads,
    processCpuMs: (sample) => sample.cpuMs.process,
    mainThreadCpuMs: (sample) => sample.cpuMs.mainThread,
    healthP50Ms: (sample) => sample.health.p50,
    healthP95Ms: (sample) => sample.health.p95,
    healthMaxMs: (sample) => sample.health.max,
    searchMs: (sample) => sample.searchMs,
    memoryIndexedMs: (sample) => sample.indexedMs.memory,
    extraIndexedMs: (sample) => sample.indexedMs.extra,
    connectedMs: (sample) => sample.connectedMs,
    stopMs: (sample) => sample.exit.stopMs,
  };
  const result: Record<string, Record<string, unknown>> = {};
  for (const phase of ["cold", "warm"] as const) {
    for (const arm of ["baseline", "candidate"] as const) {
      const group = all.filter((sample) => sample.phase === phase && sample.arm === arm);
      result[`${phase}/${arm}`] = {
        samples: group.length,
        cleanExits: group.filter((sample) => sample.exit.code === 0).length,
        missedIndex: group.filter(
          (sample) =>
            sample.indexedMs.memory === null ||
            (sample.treeFiles > 0 && sample.indexedMs.extra === null),
        ).length,
        watcherWarnings: group.reduce((total, sample) => total + sample.watcherWarnings, 0),
        ...Object.fromEntries(
          Object.entries(metrics).map(([key, read]) => [
            key,
            summarizeNumbers(
              group.map(read).filter((value): value is number => typeof value === "number"),
            ),
          ]),
        ),
      };
    }
  }
  return {
    node: process.version,
    cpus: os.cpus().length,
    polling: values.polling,
    treeFiles,
    rounds,
    settleMs,
    order: "per round: cold baseline, cold candidate, warm baseline, warm candidate",
    groups: result,
  };
}
