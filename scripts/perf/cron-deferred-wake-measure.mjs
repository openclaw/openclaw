import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { stopChild } from "../lib/gateway-bench-child.ts";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  summarizeNumbers,
} from "../lib/gateway-bench-runtime.ts";

const lifetime = new AbortController();
const year = new Date().getUTCFullYear() + 1;
const secondSundayOfMarch = 8 + ((7 - new Date(Date.UTC(year, 2, 8)).getUTCDay()) % 7);
const utc = (month, day, hour, minute) =>
  new Date(Date.UTC(year, month - 1, day, hour, minute, 17)).toISOString();
const scenarios = [
  { name: "after-hours", slot: utc(12, 14, 23, 2), pickup: utc(12, 15, 14, 0) },
  { name: "in-window", slot: utc(12, 14, 15, 2), pickup: utc(12, 14, 15, 2) },
  {
    name: "spring-forward",
    slot: utc(3, secondSundayOfMarch - 1, 23, 2),
    pickup: utc(3, secondSundayOfMarch, 13, 0),
  },
];
const warmups = 2;
const samples = 17;
const expectedNotices = warmups + samples + 1;
const receiver = "job-000";
const profilePrefix = "wake-measure-";
const timezone = "America/New_York";

function installProbe() {
  subscribe("http.server.request.start", ({ request, response }) => {
    if (request.url === "/readyz") {
      response.setHeader("x-wake-profile", process.env.OPENCLAW_PROFILE);
    }
    if (request.url !== "/hooks/wake" || request.headers["x-count-formats"] !== "1") {
      return;
    }
    const proto = Intl.DateTimeFormat.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, "format");
    const wrappers = new WeakMap();
    let calls = 0;
    Object.defineProperty(proto, "format", {
      ...original,
      get() {
        if (!wrappers.has(this)) {
          const format = original.get.call(this);
          const options = this.resolvedOptions();
          const track = options.timeZone === timezone && options.hourCycle === "h23";
          wrappers.set(
            this,
            track
              ? (at) => {
                  calls++;
                  return format(at);
                }
              : format,
          );
        }
        return wrappers.get(this);
      },
    });
    response.once("finish", () => {
      Object.defineProperty(proto, "format", original);
      writeFileSync(path.join(process.env.HOME, "formats"), String(calls));
    });
  });
}

async function fixture(stage, scenario) {
  const { HOME, OPENCLAW_STATE_DIR, OPENCLAW_CONFIG_PATH, OPENCLAW_PROFILE } = process.env;
  assert(OPENCLAW_PROFILE.startsWith(profilePrefix) && path.basename(HOME) === OPENCLAW_PROFILE);
  assert.equal(OPENCLAW_STATE_DIR, path.join(HOME, "state"));
  assert.equal(OPENCLAW_CONFIG_PATH, path.join(HOME, "openclaw.json"));
  const source = (file) => import(pathToFileURL(path.resolve("src", file)).href);
  const { setRuntimeConfigSnapshot } = await source("config/runtime-snapshot.ts");
  setRuntimeConfigSnapshot(JSON.parse(readFileSync(OPENCLAW_CONFIG_PATH, "utf8")));
  const { resolveDefaultCronStorePath, cronDeferredNoticeKey, CRON_DEFERRED_NOTICE_OWNER } =
    await source("cron/store/paths.ts");
  const storePath = resolveDefaultCronStorePath(process.env);
  const nextRunAtMs = Date.parse(scenario.slot);
  const createdAtMs = Date.now() - 86_400_000;
  const jobs = Array.from({ length: 100 }, (_, i) => ({
    id: "job-" + String(99 - i).padStart(3, "0"),
    name: "Synthetic receiver",
    enabled: true,
    agentId: "main",
    createdAtMs,
    updatedAtMs: createdAtMs,
    schedule: { kind: "every", everyMs: 60_000, anchorMs: nextRunAtMs },
    activeHours: { start: "09:00", end: "17:00", timezone },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: "Scheduled fixture" },
    state: { nextRunAtMs },
  }));
  const { closeOpenClawStateDatabaseAsync } = await source("state/openclaw-state-db.ts");
  const { drainGlobalSingletonLifecycleState } = await source("shared/global-singleton.ts");
  try {
    if (stage === "seed") {
      const { saveCronStore } = await source("cron/store.ts");
      await saveCronStore(storePath, { version: 1, jobs });
      return;
    }
    const { createCorePluginStateKeyedStore } = await source("plugin-state/plugin-state-store.ts");
    for (const job of jobs) {
      const notices = await createCorePluginStateKeyedStore({
        ownerId: CRON_DEFERRED_NOTICE_OWNER,
        namespace: cronDeferredNoticeKey(storePath, job.id),
        retention: "retained",
        env: process.env,
      }).entries();
      assert.equal(notices.length, job.id === receiver ? expectedNotices : 0, job.id);
      for (const { value } of notices) {
        assert.equal(value.notBeforeRunAtMs, Date.parse(scenario.pickup), job.id);
      }
    }
  } finally {
    await closeOpenClawStateDatabaseAsync();
    await drainGlobalSingletonLifecycleState();
  }
}

function runFixture(gateway, stage) {
  const result = spawnSync(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", import.meta.filename],
    {
      cwd: gateway.cwd,
      env: { ...gateway.env, WAKE_BENCH_STAGE: stage },
      timeout: 30_000,
    },
  );
  assert.equal(result.status, 0, gateway.version + " failed to " + stage + " the synthetic store");
}

async function start(root, cwd, version, scenario, gateways) {
  const port = await getFreePort();
  lifetime.signal.throwIfAborted();
  const profile = profilePrefix + randomUUID().slice(0, 12);
  const home = path.join(root, profile);
  const workspace = path.join(home, "workspace");
  mkdirSync(workspace, { recursive: true });
  const configPath = path.join(home, "openclaw.json");
  const token = randomUUID();
  const config = {
    ...BASE_GATEWAY_BENCH_CONFIG,
    gateway: {
      ...BASE_GATEWAY_BENCH_CONFIG.gateway,
      port,
      auth: { mode: "token", token: randomUUID() },
    },
    hooks: { enabled: true, token },
    agents: { entries: { main: { workspace } } },
    plugins: { enabled: false },
    logging: { file: path.join(home, "gateway.log") },
  };
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const env = createGatewayBenchEnv(home, configPath, {
    startupTrace: false,
    caseEnv: {
      USER: "openclaw-bench",
      LOGNAME: "openclaw-bench",
      TMPDIR: home,
      TMP: home,
      TEMP: home,
      OPENCLAW_PROFILE: profile,
      OPENCLAW_LAUNCHD_LABEL: "ai.openclaw." + profile,
      OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway-" + profile,
      OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway (" + profile + ")",
      OPENCLAW_GATEWAY_PORT: String(port),
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      WAKE_BENCH_CASE: scenario.name,
    },
  });
  const url = "http://127.0.0.1:" + port;
  const gateway = { cwd, env, version, url, token, times: [] };
  runFixture(gateway, "seed");
  const args = buildGatewayBenchChildArgs(
    path.join(cwd, "dist/entry.js"),
    port,
    ["--import", import.meta.url],
    "token",
  );
  gateway.started = performance.now();
  gateway.child = spawn(process.execPath, args, {
    cwd: home,
    env: { ...env, WAKE_BENCH_PROBE: "1" },
    stdio: "ignore",
  });
  gateways.push(gateway);
  while (performance.now() - gateway.started < 30_000) {
    lifetime.signal.throwIfAborted();
    assert(
      gateway.child.exitCode === null && gateway.child.signalCode === null,
      version + " Gateway exited before readiness",
    );
    const ready = await fetch(url + "/readyz", {
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(500)]),
    }).catch(() => null);
    await ready?.body?.cancel();
    if (ready?.ok) {
      assert.equal(ready.headers.get("x-wake-profile"), profile);
      return;
    }
    await delay(100, undefined, { signal: lifetime.signal });
  }
  throw new Error(version + " Gateway readiness timed out");
}

async function admit(gateway, index) {
  lifetime.signal.throwIfAborted();
  const count = index === expectedNotices - 1;
  const request = {
    method: "POST",
    headers: {
      authorization: "Bearer " + gateway.token,
      "content-type": "application/json",
      ...(count && { "x-count-formats": "1" }),
    },
    body: JSON.stringify({ mode: "next-heartbeat", text: "Synthetic wake " + index }),
    signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]),
  };
  const started = performance.now();
  const response = await fetch(gateway.url + "/hooks/wake", request);
  assert.equal(response.status, 200, gateway.version + " wake HTTP status " + response.status);
  const receipt = await response.json();
  const elapsed = performance.now() - started;
  assert(receipt.ok && receipt.mode === "next-heartbeat" && receipt.eventOutcome === "queued");
  if (index >= warmups && !count) {
    gateway.times.push(elapsed);
  }
}

async function stopGateways(gateways) {
  const results = await Promise.allSettled(
    gateways.map(({ child }) => stopChild(child, { teardownGraceMs: 10_000 })),
  );
  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
}

async function compare(scenario, versions) {
  const root = mkdtempSync(path.join(tmpdir(), profilePrefix));
  const gateways = [];
  const hostLoad = loadavg();
  try {
    try {
      for (const [version, cwd] of versions) {
        await start(root, cwd, version, scenario, gateways);
      }
      for (let i = 0; i < expectedNotices; i++) {
        for (const gateway of i % 2 === 0 ? gateways : gateways.toReversed()) {
          await admit(gateway, i);
        }
      }
    } finally {
      await stopGateways(gateways);
    }
    const report = {
      ...scenario,
      timezone,
      hostLoad,
      order: "AB/BA",
      receiver,
      notices: expectedNotices,
      warmups,
      samples,
    };
    for (const gateway of gateways) {
      lifetime.signal.throwIfAborted();
      assert.equal(gateway.child.exitCode, 0, gateway.version + " Gateway shutdown");
      runFixture(gateway, "verify");
      const formats = Number(readFileSync(path.join(gateway.env.HOME, "formats"), "utf8"));
      assert(formats > 0);
      if (scenario.name === "spring-forward") {
        assert(formats > 80_000, "Expected the clock-change scan across all 100 jobs");
      }
      report[gateway.version] = {
        formats,
        ms: summarizeNumbers(gateway.times),
        samplesMs: gateway.times,
      };
    }
    report.medianSpeedup = report.baseline.ms.p50 / report.candidate.ms.p50;
    console.log(JSON.stringify(report));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.env.WAKE_BENCH_PROBE) {
  installProbe();
} else if (process.env.WAKE_BENCH_STAGE) {
  await fixture(
    process.env.WAKE_BENCH_STAGE,
    scenarios.find((item) => item.name === process.env.WAKE_BENCH_CASE),
  );
} else if (import.meta.main) {
  const { values } = parseArgs({
    options: { baseline: { type: "string" }, candidate: { type: "string", default: "." } },
  });
  assert(values.baseline, "Use --baseline <built checkout> [--candidate <built checkout>]");
  const versions = [
    ["baseline", path.resolve(values.baseline)],
    ["candidate", path.resolve(values.candidate)],
  ];
  for (const [, cwd] of versions) {
    assert(existsSync(path.join(cwd, "dist/entry.js")), "Build both runtimes before measuring");
  }
  console.log(
    JSON.stringify({ node: process.version, arch: process.arch, platform: process.platform }),
  );
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      process.exitCode = signal === "SIGINT" ? 130 : 143;
      lifetime.abort();
    });
  }
  try {
    for (const scenario of scenarios) {
      lifetime.signal.throwIfAborted();
      await compare(scenario, versions);
    }
  } catch (error) {
    if (!lifetime.signal.aborted) {
      throw error;
    }
  }
}
