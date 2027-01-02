import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { stopChild } from "../lib/gateway-bench-child.ts";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import { controlGatewayProfile, readGatewayCpuProfile } from "../lib/gateway-bench-profile.ts";
import {
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  parseNonNegativeInt,
  parsePositiveInt,
  summarizeNumbers,
  waitForInitialProbe,
  writeGatewayBenchConfig,
} from "../lib/gateway-bench-runtime.ts";
import { startScreenshotFixture } from "./browser-screenshot-fixture.mts";

const { values } = parseArgs({
  options: {
    baseline: { type: "string" },
    candidate: { type: "string" },
    chrome: { type: "string" },
    mode: { type: "string", default: "native" },
    pairs: { type: "string" },
    screenshots: { type: "string" },
    "max-load": { type: "string" },
    "timeout-ms": { type: "string" },
    count: { type: "boolean" },
    "cpu-profile": { type: "boolean" },
    "save-images": { type: "boolean" },
    "no-sandbox": { type: "boolean" },
    output: { type: "string" },
    help: { type: "boolean" },
  },
});
if (values.help || !values.baseline || !values.candidate || !values.chrome) {
  console.log(
    "Usage: node --import ./scripts/tsx.mjs scripts/perf/browser-screenshot.mts --baseline <built checkout> --candidate <built checkout> --chrome <executable> [--mode native|explicit|explicit-inferred] [--count|--cpu-profile] [--pairs 5] [--screenshots 6] [--max-load 8] [--timeout-ms 180000] [--save-images] [--output <new directory>] [--no-sandbox]",
  );
  process.exit(values.help ? 0 : 2);
}
const { mode } = values;
assert.ok(
  mode === "native" || mode === "explicit" || mode === "explicit-inferred",
  "Unsupported mode",
);
const profile = Boolean(values["cpu-profile"]);
assert.ok(!(values.count && profile), "Run counts and CPU profiles separately");
const pairs = parsePositiveInt(values.pairs, 5, "pairs");
const shots = parsePositiveInt(values.screenshots, 6, "screenshots");
const maxLoad = parseNonNegativeInt(values["max-load"], 0, "max-load");
const timeout = parsePositiveInt(values["timeout-ms"], 180_000, "timeout-ms");
const chrome = path.resolve(values.chrome);
const sides = [
  ["baseline", path.resolve(values.baseline)],
  ["candidate", path.resolve(values.candidate)],
] as const;
accessSync(chrome, constants.X_OK);
for (const [, dir] of sides) {
  accessSync(path.join(dir, "dist/entry.js"), constants.R_OK);
}
const output = values.output
  ? path.resolve(values.output)
  : mkdtempSync(path.join(tmpdir(), "browser-screenshot-"));
if (values.output) {
  mkdirSync(output, { mode: 0o700 });
}
const scratch = mkdtempSync(path.join(tmpdir(), "screenshot-gateways-"));
const interrupted = new AbortController();
const { signal } = interrupted;
function interrupt(name: "SIGINT" | "SIGTERM") {
  if (!signal.aborted) {
    process.exitCode = name === "SIGINT" ? 130 : 143;
    interrupted.abort();
  }
}
const explicit = mode !== "native";
const origin = "127.0.0.1";

function provider(baseUrl: string, id: string) {
  return {
    baseUrl,
    apiKey: "synthetic",
    api: "openai-completions",
    models: [
      {
        id,
        name: id,
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
  };
}

function configuration(workspace: string, baseUrl: string, cdpPort: number, token: string) {
  return {
    update: { checkOnStart: false },
    discovery: { mdns: { mode: "off" } },
    gateway: {
      mode: "local",
      bind: "loopback",
      auth: { mode: "token", token },
      controlUi: { enabled: false },
      tailscale: { mode: "off" },
      http: { endpoints: { chatCompletions: { enabled: true } } },
    },
    browser: {
      enabled: true,
      headless: true,
      noSandbox: values["no-sandbox"] === true,
      executablePath: chrome,
      ssrfPolicy: { allowedHostnames: [origin] },
      defaultProfile: "bench",
      profiles: { bench: { cdpPort, color: "#127D77" } },
    },
    agents: { defaults: { workspace, model: { primary: "loopback/vision" }, skipBootstrap: true } },
    models: {
      providers: {
        loopback: provider(baseUrl, "vision"),
        ...(explicit ? { openai: provider(baseUrl, "describer") } : {}),
      },
    },
    ...(explicit
      ? {
          tools: {
            media: {
              models: [
                {
                  provider: "openai",
                  model: "describer",
                  ...(mode === "explicit" ? { capabilities: ["image"] } : {}),
                },
              ],
            },
          },
        }
      : {}),
  };
}

type Shot = { start: number; end: number; ms: number; digest: string };
function countBuilds(log: string, windows: Shot[], label: string) {
  const lines = readFileSync(log, "utf8").split("\n");
  assert.ok(lines.includes("BENCH registry-hook"), "Registry instrumentation did not load");
  const times = lines
    .filter((s) => s.startsWith("BENCH registry-build "))
    .map((s) => Number(s.split(" ")[2]));
  const counts = windows.map(
    ({ start, end }) => times.filter((t) => t >= start && t <= end).length,
  );
  const expected = explicit || label === "baseline" ? 1 : 0;
  assert.equal(
    counts.reduce((n, k) => n + k, 0),
    times.length,
    "Registry work outside a screenshot",
  );
  assert.deepEqual(
    counts,
    Array.from({ length: shots }, () => expected),
    `${label} registry builds per screenshot`,
  );
  return counts;
}

async function sample([label, checkout]: (typeof sides)[number], pair: number) {
  const deadline = performance.now() + timeout;
  if (maxLoad > 0) {
    while ((loadavg()[0] ?? 0) > maxLoad) {
      assert.ok(performance.now() < deadline, "Load threshold exceeded");
      await delay(1000, undefined, { signal });
    }
  }
  const name = `${label}-${pair}`;
  const root = mkdtempSync(path.join(scratch, name + "-"));
  const workspace = path.join(root, "workspace");
  const tmp = path.join(root, "tmp");
  mkdirSync(workspace);
  mkdirSync(tmp);
  const token = randomUUID();
  const profilePath = path.join(output, name + ".cpuprofile");
  const profileShot = profile && pair > 0;
  let gateway: ChildProcess | undefined;
  const fixture = await startScreenshotFixture({
    shots,
    explicit,
    saveTo: values["save-images"] ? path.join(output, "images") : undefined,
    profile: profileShot
      ? async (action) => {
          assert.ok(gateway);
          await controlGatewayProfile(gateway, "cpu", action, profilePath, {
            includeWorkers: true,
          });
        }
      : undefined,
  });
  const log = path.join(output, name + ".log");
  let fd: number | undefined;
  try {
    fd = openSync(log, "wx", 0o600);
    const port = await getFreePort();
    const cdpPort = await getFreePort();
    signal.throwIfAborted();
    const config = configuration(workspace, fixture.baseUrl + "v1", cdpPort, token);
    const configPath = writeGatewayBenchConfig(root, config, {});
    const flags = values.count
      ? ["--import", new URL("./browser-screenshot-preload.mjs", import.meta.url).href]
      : profileShot
        ? [
            "--import",
            new URL("../tsx.mjs", import.meta.url).href,
            "--import",
            new URL("../lib/gateway-bench-profile-preload.ts", import.meta.url).href,
          ]
        : [];
    const before = loadavg()[0] ?? 0;
    const startAt = performance.now();
    gateway = spawn(
      process.execPath,
      buildGatewayBenchChildArgs("dist/entry.js", port, flags, "token"),
      {
        cwd: checkout,
        detached: true,
        env: createGatewayBenchEnv(root, configPath, {
          startupTrace: false,
          caseEnv: {
            TMPDIR: tmp,
            NODE_COMPILE_CACHE: path.join(scratch, "cache-" + label),
            DO_NOT_TRACK: "1",
          },
        }),
        stdio: profileShot ? ["ignore", fd, fd, "ipc"] : ["ignore", fd, fd],
      },
    );
    await once(gateway, "spawn");
    const ready = await waitForInitialProbe({
      port,
      path: "/readyz",
      startAt,
      deadlineAt: startAt + timeout,
      isDone: () => signal.aborted || gateway?.exitCode !== null || gateway.signalCode !== null,
    });
    signal.throwIfAborted();
    assert.equal(ready.status, 200, `Gateway not ready, see ${log}`);
    await delay(3000, undefined, { signal });
    const response = await fetch(`http://${origin}:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        model: "openclaw",
        messages: [{ role: "user", content: "Open the page and take the screenshots." }],
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    if (response.status !== 200) {
      const reason = fixture.validationFailure;
      throw new Error(
        `Gateway returned HTTP ${response.status}${reason ? ` (${reason})` : ""}, see ${log}`,
      );
    }
    await response.arrayBuffer();
    const frames = fixture.finish();
    const stats = profileShot ? readGatewayCpuProfile(profilePath) : undefined;
    if (stats) {
      assert.ok(stats.sampleCount > 0);
    }
    return {
      label,
      pair,
      load: [before, loadavg()[0] ?? 0],
      ms: frames.map((s) => s.ms),
      digests: frames.map((s) => s.digest),
      builds: values.count ? countBuilds(log, frames, label) : undefined,
      cpuSamples: stats?.sampleCount,
    };
  } finally {
    fixture.close();
    if (fd !== undefined) {
      closeSync(fd);
    }
    if (gateway?.pid) {
      await stopChild(gateway);
    }
    rmSync(root, { recursive: true, force: true });
  }
}

const samples: Awaited<ReturnType<typeof sample>>[] = [];
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  for (let pair = 0; pair <= pairs; pair++) {
    for (const side of pair === 0 || pair % 2 === 1 ? sides : sides.toReversed()) {
      const result = await sample(side, pair);
      signal.throwIfAborted();
      console.log(JSON.stringify(result));
      if (pair > 0) {
        samples.push(result);
      }
    }
  }
  const summary = {
    mode,
    pairs,
    shots,
    node: process.version,
    parallelism: availableParallelism(),
    load1m: summarizeNumbers(samples.flatMap((s) => s.load)),
    sides: Object.fromEntries(
      sides.map(([label]) => {
        const own = samples.filter((s) => s.label === label);
        return [
          label,
          {
            coldMs: summarizeNumbers(own.flatMap((s) => s.ms.slice(0, 1))),
            warmMs: summarizeNumbers(own.flatMap((s) => s.ms.slice(1))),
            builds: values.count ? summarizeNumbers(own.flatMap((s) => s.builds ?? [])) : undefined,
          },
        ];
      }),
    ),
  };
  writeFileSync(
    path.join(output, "summary.json"),
    JSON.stringify({ summary, samples }, null, 2) + "\n",
  );
  console.log(JSON.stringify(summary));
} catch (error) {
  if (!signal.aborted || !(error instanceof Error && error.name === "AbortError")) {
    throw error;
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
