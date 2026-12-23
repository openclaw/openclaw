#!/usr/bin/env node
// Health latency of a real loopback Gateway while models.list scans 1,000 configured models.
//
//   pnpm build:runtime   # in both checkouts
//   node --import ./scripts/tsx.mjs scripts/perf/models-list-responsiveness-measure.mjs \
//     --baseline <checkout> --candidate <checkout> [--runs 6] [--warm 5] [--auth none]
//     [--new-connections] [--view provider-config] [--no-control-ui] [--lean]
//
// --new-connections opens a connection for every /healthz probe instead of reusing them.
// --replace swaps one model in the config five times while lists are read, instead of timing them.
// --no-control-ui and --lean make the Gateway put off its full catalog refresh until the first list.
// NODE_OPTIONS reaches the Gateway. To profile it, set NODE_OPTIONS="--cpu-prof
// --cpu-prof-dir=<absolute dir>"; profile names contain the Gateway pid that each result prints.
//
// Acceptance rule: for the warm list, the candidate median of the worst /healthz and of the worst
// health RPC latency is at most 80% of baseline, at least 50 ms lower, and lower in 5 of 6 pairs.
// Both builds return the same list, no probe fails, and list duration, CPU and RSS stay
// less than 20% worse. With --replace, each reply is the complete old or new list or a retryable
// error, no old list follows a new one, and every round has a refresh that was sent before the
// Gateway announced the switch and answered after it.
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { cpus, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/index.ts";
import { stopChild } from "../lib/gateway-bench-child.ts";
import { getFreePort, readProcessRssMb } from "../lib/gateway-bench-probes.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";

const MODELS = 1000;
const TOKEN = "synthetic-not-a-secret";
const SLOT_MS = 3000;
const VERSIONS = ["baseline", "candidate"];
const now = () => Number(process.hrtime.bigint()) / 1e6; // Monotonic across both processes.

function config(port, { auth, lean, "no-control-ui": noControlUi }) {
  const providers = {};
  const models = {};
  for (let index = 0; index < MODELS; index++) {
    const provider = `synthetic-${index % 10}`;
    const id = `synthetic-model-${String(index).padStart(4, "0")}`;
    providers[provider] ??= {
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-completions",
      apiKey: "synthetic-not-a-key",
      models: [],
    };
    providers[provider].models.push({ id, name: id, contextWindow: 32000 });
    models[`${provider}/${id}`] = { agentRuntime: { id: "openclaw" } };
  }
  return {
    gateway: {
      mode: "local",
      bind: "loopback",
      port,
      tailscale: { mode: "off" },
      auth: { mode: auth, ...(auth === "token" ? { token: TOKEN } : {}) },
      ...(noControlUi ? { controlUi: { enabled: false } } : {}),
      ...(lean ? { resources: { profile: "lean" } } : {}),
    },
    tools: { profile: "messaging", codeMode: false },
    acp: { enabled: false },
    models: { mode: "replace", providers },
    agents: { defaults: { model: { primary: Object.keys(models)[0] }, models } },
  };
}

async function connect(port, onEvent) {
  const client = createGatewayWsClient({ url: `ws://127.0.0.1:${port}`, onEvent });
  await client.waitOpen();
  const hello = await client.request("connect", {
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: { id: "gateway-client", version: "1", platform: process.platform, mode: "backend" },
    role: "operator",
    auth: { token: TOKEN },
    scopes: ["operator.read", "operator.write", "operator.admin"],
  });
  assert(hello.ok, JSON.stringify(hello.error));
  return client;
}

function httpStatus(port, pathname, agent = false) {
  return new Promise((resolve) => {
    const options = { host: "127.0.0.1", port, path: pathname, agent, timeout: 10_000 };
    const request = http.get(options, (response) => {
      response.resume().on("end", () => resolve(response.statusCode));
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", ({ code, message }) => resolve(code ?? message));
  });
}

// Runs in its own process. Latency counts from the scheduled time, so a blocked Gateway cannot
// hide the probes that were due while it was blocked.
async function probe(port, newConnections) {
  process.once("disconnect", () => process.exit(1));
  // fifo keeps every pooled connection in use, so none reaches the Gateway keep-alive timeout.
  const agent = !newConnections && new http.Agent({ keepAlive: true, scheduling: "fifo" });
  const client = await connect(port);
  const samples = [];
  const calls = [];
  const stop = new AbortController();
  const loop = async (kind, everyMs, call) => {
    for (let due = now() + everyMs; !stop.signal.aborted; due += everyMs) {
      await sleep(Math.max(0, due - now()));
      calls.push(call().then((status) => samples.push({ kind, due, ended: now(), status })));
    }
  };
  const loops = [
    loop("healthz", 10, () => httpStatus(port, "/healthz", agent)),
    loop("health", 20, async () => {
      const { ok, error } = await client.request("health");
      return ok ? 200 : error.code;
    }),
  ];
  process.send("ready");
  await once(process, "message");
  stop.abort();
  await Promise.all(loops);
  await Promise.all(calls);
  process.send(samples, () => process.exit(0));
}

const mainThreadCpuMs = (pid) =>
  Number(readFileSync(`/proc/${pid}/task/${pid}/schedstat`, "utf8").split(" ")[0]) / 1e6;

let cleanup = async () => {};
for (const [signal, exitCode] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, () => void exitAfterCleanup(exitCode));
}

async function exitAfterCleanup(exitCode) {
  try {
    await cleanup();
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
  process.exit(exitCode);
}

async function withGateway(checkout, settings, run) {
  const root = mkdtempSync(path.join(tmpdir(), "models-list-"));
  const children = [];
  let cleaning;
  cleanup = () =>
    (cleaning ??= (async () => {
      const stopped = await Promise.all(
        children.map((child) => stopChild(child, { teardownGraceMs: 15_000 })),
      );
      rmSync(root, { recursive: true, force: true });
      assert(
        stopped.every(({ exitCode, signal }) => exitCode !== null || signal !== null),
        "a child process did not exit",
      );
    })());
  try {
    const port = await getFreePort();
    const configPath = path.join(root, "openclaw.json");
    writeFileSync(configPath, JSON.stringify(config(port, settings)));
    const env = {
      PATH: process.env.PATH,
      NODE_OPTIONS: process.env.NODE_OPTIONS ?? "",
      NODE_DISABLE_COMPILE_CACHE: "1",
      HOME: root,
      TMPDIR: root,
      OPENCLAW_STATE_DIR: root,
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_DISABLE_BONJOUR: "1",
      OPENCLAW_NO_AUTO_UPDATE: "1",
      OPENCLAW_NO_RESPAWN: "1",
    };
    const args = ["dist/index.js", "gateway", "run", "--port", String(port)];
    const options = { cwd: checkout, detached: true, env, stdio: "ignore" };
    const gateway = spawn(process.execPath, args, options);
    children.push(gateway);
    const deadline = now() + 90_000;
    while ((await httpStatus(port, "/readyz")) !== 200) {
      assert(gateway.exitCode === null && now() < deadline, "Gateway did not become ready");
      await sleep(50);
    }
    return await run({ port, gateway, configPath, children });
  } finally {
    await cleanup();
  }
}

function measure(checkout, settings) {
  const { view, warm, "new-connections": newConnections } = settings;
  return withGateway(checkout, settings, async ({ port, gateway, children }) => {
    const client = await connect(port);
    const prober = fork(fileURLToPath(import.meta.url), [
      "--probe",
      String(port),
      ...(newConnections ? ["--new-connections"] : []),
    ]);
    children.push(prober);
    const message = () =>
      Promise.race([
        once(prober, "message", { signal: AbortSignal.timeout(60_000) }).then(([value]) => value),
        once(prober, "exit").then(() => assert.fail("prober exited")),
      ]);
    await message();
    await sleep(SLOT_MS);
    const slots = [];
    // cold is the first list of this process. warm sends refresh, because a plain repeat can be
    // served from the prepared list without a scan. idle is the same slot with probes only.
    for (const kind of ["cold", "idle", ...Array(Number(warm)).fill("warm")]) {
      const cpuBefore = mainThreadCpuMs(gateway.pid);
      const started = now();
      const params = { cold: { view }, warm: { view, refresh: true } }[kind];
      const reply = params && (await client.request("models.list", params));
      const ended = reply ? now() : started + SLOT_MS;
      const busyBeforeReplyMs = mainThreadCpuMs(gateway.pid) - cpuBefore;
      await sleep(started + SLOT_MS - now());
      const cpuMs = mainThreadCpuMs(gateway.pid) - cpuBefore;
      const slot = { kind, started, ended, cpuMs, busyBeforeReplyMs };
      if (reply) {
        assert(reply.ok, JSON.stringify(reply.error));
        const { models } = reply.payload;
        assert.equal(models.length, MODELS);
        assert.equal(new Set(models.map(({ provider, id }) => `${provider}/${id}`)).size, MODELS);
        slot.sha256 = createHash("sha256").update(JSON.stringify(models)).digest("hex");
      }
      slots.push(slot);
    }
    const rssMb = readProcessRssMb(gateway.pid);
    const finished = message();
    prober.send("stop");
    const samples = await finished;
    client.close();
    const idle = slots[1];
    const worst = (kind, { started, ended }) =>
      Math.max(
        ...samples
          .filter((s) => s.kind === kind && s.status === 200 && s.due < ended && s.ended > started)
          .map((s) => s.ended - s.due),
      );
    const failures = samples.filter(({ status }) => status !== 200);
    return {
      pid: gateway.pid,
      load1: loadavg()[0],
      rssMb,
      probes: samples.length,
      failedProbes: failures.length,
      failures: [...new Set(failures.map(({ kind, status }) => `${kind} ${status}`))],
      idleHealthzMs: worst("healthz", idle),
      lists: slots
        .filter(({ sha256 }) => sha256)
        .map((slot) => ({
          kind: slot.kind,
          startedMs: slot.started,
          sha256: slot.sha256,
          healthzMs: worst("healthz", slot),
          healthRpcMs: worst("health", slot),
          listMs: slot.ended - slot.started,
          mainThreadCpuMs: slot.cpuMs - idle.cpuMs,
          busyBeforeReplyMs: slot.busyBeforeReplyMs,
          busyIn3sMs: slot.cpuMs,
        })),
    };
  });
}

const extraModel = (round) => `synthetic-9/synthetic-extra-${round}`;

function swapModel(configPath, round) {
  const next = JSON.parse(readFileSync(configPath, "utf8"));
  const { defaults } = next.agents;
  const { models } = next.models.providers["synthetic-9"];
  const id = extraModel(round).split("/")[1];
  models.splice(MODELS / 10, 1, { ...models[0], id, name: id });
  delete defaults.models[extraModel(round - 1)];
  defaults.models[extraModel(round)] = { agentRuntime: { id: "openclaw" } };
  // The first Gateway start copies the model map into this allowlist.
  const { allow } = defaults.modelPolicy;
  defaults.modelPolicy.allow = [
    ...allow.filter((ref) => ref !== extraModel(round - 1)),
    extraModel(round),
  ];
  writeFileSync(`${configPath}.next`, JSON.stringify(next));
  renameSync(`${configPath}.next`, configPath);
}

function replaceModels(checkout, settings) {
  return withGateway(checkout, settings, async ({ port, configPath }) => {
    const { view } = settings;
    const switches = [];
    // The Gateway broadcasts this once, right after it adopts the changed config. The refresh
    // connection receives it, so it is ordered against the refresh replies.
    const onEvent = ({ event, payload }) => {
      if (event === "chat.metadata.changed" && payload?.modelSelectionChanged) {
        switches.push(now());
      }
    };
    const clients = await Promise.all([connect(port), connect(port, onEvent)]);
    const base = Object.keys(config(port, settings).agents.defaults.models);
    const listOf = (round) =>
      [...base, ...(round ? [extraModel(round)] : [])].toSorted().join("\n");
    const rounds = [];
    for (let round = 1; round <= 5; round++) {
      const replies = [];
      const reading = new AbortController();
      const read = async (client, kind, params) => {
        while (!reading.signal.aborted) {
          const started = now();
          const { ok, error, payload } = await client.request("models.list", params);
          const ended = now();
          const keys = payload?.models?.map(({ provider, id }) => `${provider}/${id}`);
          const list = keys?.toSorted().join("\n");
          const outcome = !ok
            ? `${error.retryable ? "retryable" : "FATAL"} ${error.code}`
            : list === ""
              ? "EMPTY"
              : list === listOf(round)
                ? "new"
                : list === listOf(round - 1)
                  ? "old"
                  : "MIXED";
          replies.push({ kind, started, ended, outcome });
          await sleep(20);
        }
      };
      const readers = Promise.all([
        read(clients[0], "read", { view }),
        read(clients[1], "refresh", { view, refresh: true }),
      ]);
      const swap = async () => {
        await sleep(500);
        swapModel(configPath, round);
        const written = now();
        const settled = (kind, count) => {
          const last = replies.filter((r) => r.kind === kind && r.started > written).slice(-count);
          return last.length === count && last.every(({ outcome }) => outcome === "new");
        };
        while (!(settled("read", 5) && settled("refresh", 1)) && now() < written + 20_000) {
          await sleep(20);
        }
        const recovered = settled("read", 5) && settled("refresh", 1);
        reading.abort();
        return { written, recovered };
      };
      const [{ written, recovered }] = await Promise.all([swap(), readers]);
      const after = replies.filter(({ ended }) => ended > written);
      const [switched, ...extra] = switches.splice(0).filter((at) => at > written);
      const sinceChange = ({ started, ended, outcome }) =>
        `${(started - written).toFixed(0)}-${(ended - written).toFixed(0)} ${outcome}`;
      const reads = after.filter(({ kind }) => kind === "read");
      const firstNew = Math.min(...after.filter((r) => r.outcome === "new").map((r) => r.ended));
      const counts = {};
      for (const { kind, outcome } of after) {
        counts[`${kind} ${outcome}`] = (counts[`${kind} ${outcome}`] ?? 0) + 1;
      }
      rounds.push({
        round,
        recovered,
        firstNewMs: firstNew - written,
        counts,
        switchMs: extra.length ? undefined : switched - written,
        // Sent before the switch and answered after it.
        spanningRefresh: after
          .filter((r) => r.kind === "refresh" && r.started < switched && r.ended > switched)
          .map(sinceChange),
        lastOldRead: reads
          .filter((r) => r.outcome === "old")
          .slice(-1)
          .map(sinceChange),
        firstChangedRead: reads
          .filter((r) => r.outcome !== "old")
          .slice(0, 1)
          .map(sinceChange),
        oldAfterNew: after.filter((r) => r.outcome === "old" && r.started > firstNew).length,
      });
      await sleep(1000);
    }
    clients.forEach((client) => client.close());
    return rounds;
  });
}

const replaceProblems = (rounds) => [
  ...new Set(
    rounds.flatMap(({ recovered, counts, switchMs, spanningRefresh, oldAfterNew }) => [
      ...(switchMs ? [] : ["not exactly one switch"]),
      ...(recovered ? [] : ["no recovery in 20 s"]),
      ...(oldAfterNew ? ["old list after a new one"] : []),
      ...(spanningRefresh.length ? [] : ["no refresh spanned the switch"]),
      ...Object.keys(counts).filter((key) => /EMPTY|MIXED|FATAL/u.test(key)),
    ]),
  ),
];

function summarize(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (q) => {
    const rank = q * (sorted.length - 1);
    const low = sorted[Math.floor(rank)];
    return low + (sorted[Math.ceil(rank)] - low) * (rank % 1);
  };
  const [median, p95, min, max] = [0.5, 0.95, 0, 1].map((q) => at(q));
  const text = [median, p95].map((value) => value.toFixed(1)).join(" / ");
  return { median, text: `${text} (${min.toFixed(1)}-${max.toFixed(1)})` };
}

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    candidate: { type: "string" },
    runs: { type: "string", default: "6" },
    warm: { type: "string", default: "5" },
    auth: { type: "string", default: "token" },
    view: { type: "string", default: "configured" },
    "no-control-ui": { type: "boolean", default: false },
    lean: { type: "boolean", default: false },
    "new-connections": { type: "boolean", default: false },
    replace: { type: "boolean", default: false },
    probe: { type: "string" },
  },
});
if (values.probe) {
  await probe(Number(values.probe), values["new-connections"]);
} else {
  assert(process.platform === "linux", "main-thread CPU is read from Linux /proc");
  assert(values.baseline && values.candidate, "--baseline and --candidate are required");
  console.log(`Node ${process.version}, ${cpus()[0].model}, ${cpus().length} threads`);
  await (values.replace ? runReplace() : runLatency());
}

async function runReplace() {
  for (const version of VERSIONS) {
    const rounds = await replaceModels(path.resolve(values[version]), values);
    for (const round of rounds) {
      console.log(JSON.stringify({ version, ...round }));
    }
    const problems = replaceProblems(rounds);
    console.log(`${version}: rule ${problems.length ? `NOT MET: ${problems.join("; ")}` : "met"}`);
  }
}

async function runLatency() {
  const results = { baseline: [], candidate: [] };
  for (let run = 0; run < Number(values.runs); run++) {
    for (const version of VERSIONS) {
      const result = await measure(path.resolve(values[version]), values);
      results[version].push(result);
      console.log(JSON.stringify({ run, version, ...result }));
    }
  }
  const hashes = VERSIONS.flatMap((version) =>
    results[version].flatMap(({ lists }) => lists.map(({ sha256 }) => sha256)),
  );
  assert.equal(new Set(hashes).size, 1, "the builds returned different lists");
  const problems = [];
  console.log(`\n| median / p95 (min-max) | baseline | candidate | ratio | lower in pairs |`);
  console.log("| --- | --- | --- | --- | --- |");
  const row = (name, role, pick) => {
    const [before, after] = VERSIONS.map((version) => summarize(results[version].flatMap(pick)));
    const pairs = results.baseline.map((result, index) =>
      [result, results.candidate[index]].map((entry) => summarize(pick(entry)).median),
    );
    const lower = pairs.filter(([baseline, candidate]) => candidate < baseline).length;
    const ratio = after.median / before.median;
    const improved =
      ratio <= 0.8 && before.median - after.median >= 50 && lower >= (pairs.length * 5) / 6;
    if ((role === "target" && !improved) || (role === "cost" && !(ratio < 1.2))) {
      problems.push(name);
    }
    console.log(
      `| ${name} | ${before.text} | ${after.text} | ${ratio.toFixed(2)} | ${lower}/${pairs.length} |`,
    );
  };
  for (const kind of ["cold", "warm"]) {
    for (const [metric, role] of [
      ["healthzMs", kind === "warm" && "target"],
      ["healthRpcMs", kind === "warm" && "target"],
      ["listMs", "cost"],
      ["mainThreadCpuMs", "cost"],
      ["busyBeforeReplyMs"],
      ["busyIn3sMs"],
    ]) {
      row(`${kind} ${metric}`, role, ({ lists }) =>
        lists.filter((entry) => entry.kind === kind).map((entry) => entry[metric]),
      );
    }
  }
  row("idleHealthzMs", undefined, (result) => [result.idleHealthzMs]);
  row("rssMb", "cost", (result) => [result.rssMb]);
  const total = (version, pick) => results[version].reduce((sum, entry) => sum + pick(entry), 0);
  for (const version of VERSIONS) {
    const [lists, probes, failed] = [
      ({ lists: entries }) => entries.length,
      (entry) => entry.probes,
      (entry) => entry.failedProbes,
    ].map((pick) => total(version, pick));
    console.log(`${version}: ${lists} identical lists, ${probes} probes, ${failed} failed`);
  }
  if (VERSIONS.some((version) => total(version, (entry) => entry.failedProbes))) {
    problems.push("failed probes");
  }
  console.log(`Acceptance rule ${problems.length ? `NOT MET: ${problems.join("; ")}` : "met"}`);
}
