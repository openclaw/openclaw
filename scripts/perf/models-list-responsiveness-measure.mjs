#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { rawDataToString } from "../../packages/gateway-client/src/websocket-data.ts";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/index.ts";
import { summarizeStreamingDistribution } from "../lib/control-ui-streaming-statistics.ts";
import { stopChild } from "../lib/gateway-bench-child.ts";
import { getFreePort, readProcessRssMb } from "../lib/gateway-bench-probes.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";

const MODELS = 1000;
const TOKEN = "synthetic-not-a-secret";
const WINDOW_MS = 3000;
const VERSIONS = ["baseline", "candidate"];
const now = () => performance.now();

const { values: options } = parseArgs({
  options: {
    baseline: { type: "string" },
    candidate: { type: "string" },
    runs: { type: "string", default: "6" },
    warm: { type: "string", default: "5" },
    auth: { type: "string", default: "token" },
    view: { type: "string", default: "configured" },
    "no-control-ui": { type: "boolean", default: false },
    replace: { type: "boolean", default: false },
  },
});

const modelRefs = (round) => [
  ...Array.from({ length: MODELS }, (_, i) => `synthetic-${i % 10}/model-${i}`),
  ...(round ? [`synthetic-9/extra-${round}`] : []),
];

function config(port, round = 0) {
  const refs = modelRefs(round);
  const providers = {};
  for (const [provider, id] of refs.map((ref) => ref.split("/"))) {
    providers[provider] ??= {
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-completions",
      apiKey: "synthetic-not-a-key",
      models: [],
    };
    providers[provider].models.push({ id, name: id, contextWindow: 32000 });
  }
  return {
    gateway: {
      mode: "local",
      bind: "loopback",
      port,
      tailscale: { mode: "off" },
      auth: { mode: options.auth, ...(options.auth === "token" ? { token: TOKEN } : {}) },
      ...(options["no-control-ui"] ? { controlUi: { enabled: false } } : {}),
    },
    tools: { profile: "messaging", codeMode: false },
    acp: { enabled: false },
    models: { mode: "replace", providers },
    agents: {
      defaults: {
        model: { primary: refs[0] },
        models: Object.fromEntries(refs.map((ref) => [ref, { agentRuntime: { id: "openclaw" } }])),
        modelPolicy: { allow: refs },
      },
    },
  };
}

async function connect(port) {
  const client = createGatewayWsClient({ url: `ws://127.0.0.1:${port}` });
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

async function httpOk(port, pathname) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
  await response.arrayBuffer();
  return response.status === 200;
}

let cleanup = async () => {};
for (const [signal, exitCode] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, () => {
    void cleanup()
      .catch(console.error)
      .finally(() => process.exit(exitCode));
  });
}

async function withGateway(checkout, run) {
  const root = mkdtempSync(path.join(tmpdir(), "models-list-"));
  const port = await getFreePort();
  const configPath = path.join(root, "openclaw.json");
  writeFileSync(configPath, JSON.stringify(config(port)));
  const args = ["dist/index.js", "gateway", "run", "--port", String(port)];
  const gateway = spawn(process.execPath, args, {
    cwd: path.resolve(checkout),
    detached: true,
    stdio: "ignore",
    env: {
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
    },
  });
  let stopping;
  cleanup = () =>
    (stopping ??= stopChild(gateway, { teardownGraceMs: 15_000 }).finally(() =>
      rmSync(root, { recursive: true, force: true }),
    ));
  try {
    const deadline = now() + 90_000;
    while (!(await httpOk(port, "/readyz").catch(() => false))) {
      assert(gateway.exitCode === null && now() < deadline, "Gateway did not become ready");
      await sleep(50);
    }
    return await run({ port, pid: gateway.pid, configPath });
  } finally {
    await cleanup();
  }
}

function cpuMs(pid) {
  const mainThread = readFileSync(`/proc/${pid}/task/${pid}/schedstat`, "utf8").split(" ")[0];
  const [user, system] = readFileSync(`/proc/${pid}/stat`, "utf8")
    .split(") ")
    .at(-1)
    .split(" ")
    .slice(11, 13);
  return { mainThread: mainThread / 1e6, process: (Number(user) + Number(system)) * 10 };
}

async function observe({ client, port, pid }, params) {
  const before = cpuMs(pid);
  const started = now();
  const list = { ended: params ? Infinity : started };
  const probe = async (everyMs, call) => {
    const calls = [];
    for (let due = started; due < started + WINDOW_MS || list.ended === Infinity; due += everyMs) {
      await sleep(Math.max(0, due - now()));
      const result = call().catch(() => false);
      calls.push(result.then((ok) => ({ due, ok, ms: now() - due })));
    }
    return Promise.all(calls);
  };
  const readList = () =>
    client.request("models.list", params).finally(() => {
      list.ended = now();
    });
  const [reply, after, ...probes] = await Promise.all([
    params && readList(),
    sleep(WINDOW_MS).then(() => cpuMs(pid)),
    probe(10, () => httpOk(port, "/healthz")),
    probe(20, () => client.request("health").then(({ ok }) => ok)),
  ]);
  if (!reply) {
    return undefined;
  }
  assert(reply.ok, JSON.stringify(reply.error));
  assert.equal(reply.payload.models.length, MODELS);
  const [healthzMs, healthRpcMs] = probes.map((samples) =>
    Math.max(...samples.filter(({ due }) => due < list.ended).map(({ ms }) => ms)),
  );
  return {
    healthzMs,
    healthRpcMs,
    listMs: list.ended - started,
    mainThreadIn3sMs: after.mainThread - before.mainThread,
    processCpuIn3sMs: after.process - before.process,
    probes: probes.flat().length,
    failedProbes: probes.flat().filter(({ ok }) => !ok).length,
    sha256: createHash("sha256").update(JSON.stringify(reply.payload.models)).digest("hex"),
  };
}

function measure(checkout) {
  return withGateway(checkout, async ({ port, pid }) => {
    const gateway = { client: await connect(port), port, pid };
    await observe(gateway);
    const { view } = options;
    const cold = [await observe(gateway, { view })];
    const warm = [];
    while (warm.length < Number(options.warm)) {
      warm.push(await observe(gateway, { view, refresh: true }));
    }
    gateway.client.close();
    return { load1: loadavg()[0], rssMb: readProcessRssMb(pid), cold, warm };
  });
}

function replaceModels(checkout) {
  return withGateway(checkout, async ({ port, configPath }) => {
    const switches = [];
    const arrivals = new Map();
    const client = await connect(port);
    client.ws.on("message", (data) => {
      const { id, event, payload } = JSON.parse(rawDataToString(data));
      if (id) {
        arrivals.set(id, now());
      } else if (event === "chat.metadata.changed" && payload?.modelSelectionChanged) {
        switches.push(now());
      }
    });
    const rounds = [];
    for (let round = 1; round <= 5; round++) {
      const [oldList, newList] = [round - 1, round].map((at) =>
        modelRefs(at).toSorted().join("\n"),
      );
      const replies = [];
      let written = Infinity;
      switches.length = 0;
      const deadline = now() + 20_000;
      const settled = (kind, count) => {
        const last = replies
          .filter((r) => r.kind === kind && r.sent > written && r.received < deadline)
          .slice(-count);
        return last.length === count && last.every(({ outcome }) => outcome === "new");
      };
      const recovered = () => settled("read", 5) && settled("refresh", 1);
      const read = async (kind, params) => {
        while (!recovered() && now() < deadline) {
          const sent = now();
          const { id: replyId, ok, error, payload } = await client.request("models.list", params);
          const received = arrivals.get(replyId);
          const list = payload?.models?.map(({ provider, id }) => `${provider}/${id}`);
          const known = { [oldList]: "old", [newList]: "new", "": "EMPTY" };
          const outcome = ok
            ? (known[list.toSorted().join("\n")] ?? "MIXED")
            : `${error.retryable ? "retryable" : "FATAL"} ${error.code}`;
          replies.push({ kind, sent, received, outcome });
          await sleep(20);
        }
      };
      const swap = async () => {
        await sleep(500);
        const current = JSON.parse(readFileSync(configPath, "utf8"));
        const next = config(port, round);
        current.models = next.models;
        Object.assign(current.agents.defaults, next.agents.defaults);
        writeFileSync(`${configPath}.next`, JSON.stringify(current));
        renameSync(`${configPath}.next`, configPath);
        written = now();
      };
      const { view } = options;
      await Promise.all([read("read", { view }), read("refresh", { view, refresh: true }), swap()]);
      const counts = {};
      for (const { kind, outcome } of replies) {
        counts[`${kind} ${outcome}`] = (counts[`${kind} ${outcome}`] ?? 0) + 1;
      }
      replies.sort((left, right) => left.received - right.received);
      const firstNew = replies.findIndex(({ outcome }) => outcome === "new");
      const [switched] = switches;
      const crossing = replies
        .filter((r) => r.kind === "refresh" && r.sent < switched && r.received > switched)
        .map((r) => [r.sent - switched, r.received - switched, r.outcome]);
      const problems = [
        ...(switches.length === 1 ? [] : ["not exactly one switch"]),
        ...(crossing.length ? [] : ["no refresh crossed the switch"]),
        ...(recovered() ? [] : ["no recovery in 20 s"]),
        ...(firstNew >= 0 && replies.slice(firstNew).some(({ outcome }) => outcome === "old")
          ? ["old list after a new one"]
          : []),
        ...Object.keys(counts).filter((key) => /EMPTY|MIXED|FATAL/u.test(key)),
      ];
      rounds.push({ round, switchMs: switched - written, crossing, counts, problems });
      await sleep(1000);
    }
    client.close();
    return rounds;
  });
}

const verdict = (problems) =>
  problems.length ? `NOT MET: ${[...new Set(problems)].join("; ")}` : "met";

async function runReplace() {
  for (const version of VERSIONS) {
    const rounds = await replaceModels(options[version]);
    rounds.forEach((round) => console.log(JSON.stringify({ version, ...round })));
    console.log(`${version}: rule ${verdict(rounds.flatMap(({ problems }) => problems))}`);
  }
}

async function runLatency() {
  const results = { baseline: [], candidate: [] };
  for (let run = 0; run < Number(options.runs); run++) {
    for (const version of VERSIONS) {
      const result = await measure(options[version]);
      results[version].push(result);
      console.log(JSON.stringify({ run, version, ...result }));
    }
  }
  const problems = [];
  console.log("\n| median / p95 (min-max) | baseline | candidate | ratio | lower in pairs |");
  console.log("| --- | --- | --- | --- | --- |");
  const row = (name, role, pick) => {
    const [before, after] = VERSIONS.map((version) =>
      summarizeStreamingDistribution(results[version].flatMap(pick)),
    );
    const lower = results.baseline.filter((result, index) => {
      const pair = [result, results.candidate[index]].map(
        (entry) => summarizeStreamingDistribution(pick(entry)).median,
      );
      return pair[1] < pair[0];
    }).length;
    const pairs = results.baseline.length;
    const ratio = after.median / before.median;
    const improved = ratio <= 0.8 && before.median - after.median >= 50 && lower >= (pairs * 5) / 6;
    if ((role === "target" && !improved) || (role === "cost" && !(ratio < 1.2))) {
      problems.push(name);
    }
    const cells = [before, after].map(({ median, p95, min, max }) => {
      const [mid, high, low, top] = [median, p95, min, max].map((value) => value.toFixed(1));
      return `${mid} / ${high} (${low}-${top})`;
    });
    console.log(`| ${name} | ${cells.join(" | ")} | ${ratio.toFixed(2)} | ${lower}/${pairs} |`);
  };
  for (const kind of ["cold", "warm"]) {
    const target = kind === "warm" ? "target" : undefined;
    for (const [metric, role] of [
      ["healthzMs", target],
      ["healthRpcMs", target],
      ["listMs", "cost"],
      ["mainThreadIn3sMs", "cost"],
      ["processCpuIn3sMs"],
    ]) {
      row(`${kind} ${metric}`, role, (result) => result[kind].map((list) => list[metric]));
    }
  }
  row("rssMb", "cost", ({ rssMb }) => [rssMb]);
  const hashes = new Set();
  for (const version of VERSIONS) {
    const lists = results[version].flatMap(({ cold, warm }) => cold.concat(warm));
    lists.forEach(({ sha256 }) => hashes.add(sha256));
    const [probes, failed] = ["probes", "failedProbes"].map((key) =>
      lists.reduce((sum, list) => sum + list[key], 0),
    );
    console.log(`${version}: ${lists.length} lists, ${probes} probes, ${failed} failed`);
    if (failed) {
      problems.push("failed probes");
    }
  }
  if (hashes.size !== 1) {
    problems.push("different lists");
  }
  const judged = results.baseline.length >= 6;
  console.log(
    judged
      ? `Acceptance rule ${verdict(problems)}`
      : `Not judged: fewer than 6 pairs. Problems seen: ${problems.join("; ") || "none"}`,
  );
}

assert(process.platform === "linux", "CPU time is read from Linux /proc");
assert(options.baseline && options.candidate, "--baseline and --candidate are required");
console.log(`Node ${process.version}, ${cpus()[0].model}, ${cpus().length} threads`);
await (options.replace ? runReplace() : runLatency());
