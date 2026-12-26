import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.ts";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import { stopChild } from "../lib/gateway-bench-child.ts";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  waitForInitialProbe,
  summarizeNumbers,
  writePluginFixtures,
} from "../lib/gateway-bench-runtime.ts";
import { createGatewayWsClient } from "../lib/gateway-ws-client.ts";

const [base, head, agents = "1000", roundsArg = "10"] = process.argv.slice(2);
const size = Number(agents);
const rounds = Number(roundsArg);
assert(base && head && Number.isSafeInteger(size) && size >= 1 && size <= 1000);
assert(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 20);
const counts = process.argv.includes("--counts");
const profile = process.argv.includes("--profile");
const preload = fileURLToPath(new URL("./plugin-roster-preload.mjs", import.meta.url));
const pluginId = "bench-plugin-01";
const cleanup = new AsyncDisposableStack();
let closing: Promise<void> | undefined;
function closeAll() {
  return (closing ??= cleanup.disposeAsync());
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void closeAll().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  });
}

async function setup(cwd: string) {
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const build: unknown = JSON.parse(
    readFileSync(path.resolve(cwd, "dist/build-info.json"), "utf8"),
  );
  assert(
    isRecord(build) && build.commit === revision,
    "Build sourcePerformance at HEAD before measuring",
  );
  const root = mkdtempSync(path.join(tmpdir(), "roster-"));
  if (!process.argv.includes("--keep") && !profile) {
    cleanup.defer(() => rmSync(root, { recursive: true, force: true }));
  }
  const port = await getFreePort();
  assert(!cleanup.disposed, "Interrupted while reserving a port");
  const entry = path.resolve(cwd, "dist/entry.js");
  const trace = path.join(root, "metadata.jsonl");
  const config = path.join(root, "openclaw.json");
  const token = randomUUID();
  const fixture = writePluginFixtures(root, { count: 1 });
  const home = path.join(root, "home");
  mkdirSync(home);
  const entries = Object.fromEntries(
    Array.from({ length: size }, (_, i) => {
      const workspace = path.join(root, "work-" + i);
      const id = i === 0 ? "main" : "worker-" + i;
      mkdirSync(workspace);
      mkdirSync(path.join(home, "state", "agents", id, "agent"), { recursive: true });
      return [id, { workspace }];
    }),
  );
  writeFileSync(
    config,
    JSON.stringify({
      ...BASE_GATEWAY_BENCH_CONFIG,
      gateway: {
        ...BASE_GATEWAY_BENCH_CONFIG.gateway,
        port,
        auth: { mode: "token", token },
        reload: { mode: "hot" },
      },
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" }, skipBootstrap: true, skills: [] },
        entries,
      },
      cron: { enabled: false },
      skills: { load: { watch: false } },
      logging: { file: path.join(root, "gateway.log") },
      plugins: {
        enabled: true,
        allow: fixture.pluginIds,
        load: { paths: [fixture.pluginsDir] },
        slots: { memory: "none" },
        entries: { [pluginId]: { enabled: true } },
      },
    }),
  );
  const identity = path.basename(root);
  const env = createGatewayBenchEnv(home, config, {
    startupTrace: false,
    caseEnv: {
      OPENCLAW_PROFILE: identity,
      OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway-" + identity,
      OPENCLAW_LAUNCHD_LABEL: "ai.openclaw." + identity,
      OPENCLAW_GATEWAY_PORT: String(port),
      TMPDIR: root,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_ROSTER_ENTRY: entry,
      OPENCLAW_ROSTER_TRACE: trace,
      OPENCLAW_ROSTER_COUNTS: counts ? "1" : "0",
    },
  });
  const log = openSync(path.join(root, "foreground.log"), "w", 0o600);
  const args = buildGatewayBenchChildArgs(
    entry,
    port,
    [
      "--max-old-space-size=896",
      "--import",
      preload,
      ...(profile ? ["--cpu-prof", "--cpu-prof-dir=" + root] : []),
    ],
    "token",
  );
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", log, log] });
  closeSync(log);
  cleanup.defer(async () => {
    await stopChild(child, { teardownGraceMs: 10000 });
  });
  const ready = await waitForInitialProbe({
    port,
    path: "/readyz",
    startAt: performance.now(),
    deadlineAt: performance.now() + 120000,
    isDone: () => child.exitCode !== null,
  });
  assert(!cleanup.disposed, "Interrupted during startup");
  assert.equal(ready.status, 200);
  const client = createGatewayWsClient({ url: "ws://127.0.0.1:" + port });
  cleanup.defer(() => client.close());
  await client.waitOpen();
  const connected = await client.request("connect", {
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: { id: "gateway-client", version: "1.0.0", platform: process.platform, mode: "backend" },
    auth: { token },
    role: "operator",
    scopes: ["operator.read", "operator.write", "operator.admin"],
  });
  assert(connected.ok, JSON.stringify(connected.error));
  return async () => {
    writeFileSync(trace, "");
    const start = performance.now();
    const result = await client.request(
      "plugins.reload",
      { plugins: [{ pluginId }], waitForDrain: true },
      120000,
    );
    const ms = performance.now() - start;
    assert(result.ok && isRecord(result.payload), JSON.stringify(result.error));
    assert.equal(result.payload.restartRequired, false);
    assert.deepEqual(result.payload.pluginIds, [pluginId]);
    const metadata = readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const event: unknown = JSON.parse(line);
        assert(isRecord(event) && Array.isArray(event.dirs) && typeof event.ms === "number");
        return {
          ms: event.ms,
          hit: event.hit,
          selected: event.selected,
          dirs: event.dirs.map((dir: unknown) => {
            assert(isRecord(dir) && typeof dir.ms === "number");
            return { size: dir.size, ms: dir.ms, frozen: dir.frozen, reads: dir.reads };
          }),
        };
      });
    assert(
      metadata.some(
        (event) =>
          event.selected &&
          typeof event.hit === "boolean" &&
          event.dirs.some((dir) => dir.size === size),
      ),
    );
    return { ms, pluginId, metadata, revision };
  };
}
try {
  const before = await setup(base);
  const after = await setup(head);
  if (size === 1) {
    await delay(6500);
  }
  const results = {
    base: [] as Awaited<ReturnType<typeof before>>[],
    head: [] as Awaited<ReturnType<typeof after>>[],
  };
  for (let i = 0; i <= rounds; i++) {
    for (const [arm, run] of [
      ["base", before],
      ["head", after],
    ] as const) {
      const result = await run();
      console.log(JSON.stringify({ arm, i, size, counts, load: loadavg()[0], ...result }));
      if (i > 0) {
        results[arm].push(result);
      }
    }
  }
  for (const [arm, rows] of Object.entries(results)) {
    const misses = rows.map(({ metadata }) => {
      const cold = metadata.filter((event) => event.hit === false);
      assert.equal(cold.length, 2, "Expected two metadata misses per reload");
      return cold;
    });
    const summary = (samples: (typeof rows)[number]["metadata"]) => {
      return {
        n: samples.length,
        metadata: summarizeNumbers(samples.map((e) => e.ms)),
        workspaces: summarizeNumbers(samples.flatMap((e) => e.dirs.map((d) => d.ms))),
      };
    };
    console.log(
      JSON.stringify({
        arm,
        size,
        rounds,
        rpc: summarizeNumbers(rows.map((row) => row.ms)),
        firstMiss: summary(misses.flatMap((cold) => cold.slice(0, 1))),
        lastMiss: summary(misses.flatMap((cold) => cold.slice(-1))),
        hit: summary(
          rows.flatMap(({ metadata }) => metadata.filter((event) => event.hit === true)),
        ),
      }),
    );
  }
} finally {
  await closeAll();
}
