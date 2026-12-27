import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runWithFailedTrailer } from "../../scripts/lib/failed-trailer.mts";
import {
  compactExtensionOxlintShards,
  createOxlintShards,
  filterOxlintShards,
  parseShardRunnerArgs,
  createExtensionOxlintShards,
  resolveShardKillGraceMs,
  resolveShardHeartbeatMs,
  resolveShardTimeoutMs,
  resolveOxlintShardConcurrency,
  resolveWindowsExtensionChunkSize,
  runShard,
  selectCoreOxlintStripe,
  selectScopedOxlintShards,
  selectExtensionOxlintStripe,
  shouldPrepareExtensionPackageBoundaryArtifactsForShards,
  shouldRunOxlintShardsSerial,
} from "../../scripts/run-oxlint-shards.mts";
import {
  filterSparseMissingOxlintTargets,
  shouldPrepareExtensionPackageBoundaryArtifacts,
} from "../../scripts/run-oxlint.mts";
import { fixtureReceiptClientSource, useFixtureReceipts } from "../helpers/fixture-receipts.js";
import { isProcessAlive, waitForDead } from "../helpers/process-wait.js";
import { startProcessWatchdogFixture } from "../helpers/process-watchdog.js";
import { withinTest } from "../helpers/promise.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();
const getReceipts = useFixtureReceipts(beforeAll, afterAll, "required");

async function fixtureEventBeforeSettlement(
  file: string,
  operation: PromiseLike<unknown>,
  message = `timeout waiting for ${file}`,
) {
  const recorded = () => existsSync(file) && readFileSync(file, "utf8").length > 0;
  const settled = Promise.resolve(operation).then(
    () => {
      if (!recorded()) {
        throw new Error(message);
      }
    },
    (error: unknown) => {
      if (!recorded()) {
        throw error;
      }
    },
  );
  await Promise.race([getReceipts().waitFor(file, "ready"), settled]);
}
const CONSTRAINED_HOST = { totalMemoryBytes: 8 * 1024 ** 3, logicalCpuCount: 4 };
const ROOMY_HOST = { totalMemoryBytes: 64 * 1024 ** 3, logicalCpuCount: 16 };
const RUN_OXLINT_SHARDS_URL = pathToFileURL(
  join(process.cwd(), "scripts/run-oxlint-shards.mts"),
).href;

async function captureFailedTrailer(
  run: () => Promise<void> | void,
): Promise<{ exitCode: number | undefined; lines: unknown[] }> {
  const priorExitCode = process.exitCode;
  const lines: unknown[] = [];
  try {
    process.exitCode = 0;
    await runWithFailedTrailer("oxlint", run, (line: unknown) => lines.push(line));
    return { exitCode: process.exitCode, lines };
  } finally {
    process.exitCode = priorExitCode;
  }
}

function resolveSplitCoreConcurrency(env: NodeJS.ProcessEnv, hostResources = ROOMY_HOST): number {
  return resolveOxlintShardConcurrency({ env, platform: "linux", hostResources, splitCore: true });
}

function writeModule(target: string, lines: string[]): void {
  writeFileSync(target, `${lines.join("\n")}\n`, "utf8");
}

function runFixtureShard(runner: string, env: NodeJS.ProcessEnv) {
  return runShard({
    env: {
      ...process.env,
      OPENCLAW_OXLINT_SHARD_HEARTBEAT_MS: "0",
      OPENCLAW_OXLINT_SHARD_TIMEOUT_MS: "0",
      ...env,
    },
    extraArgs: [],
    runner,
    shard: { name: "fixture", args: [] },
  });
}

async function rescueChild(file: string, signal: AbortSignal) {
  const pid = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  if (Number.isSafeInteger(pid) && pid > 1 && isProcessAlive(pid)) {
    process.kill(pid, "SIGKILL");
    await waitForDead(pid, signal);
  }
}

async function runParentTerminationScenario(signal: AbortSignal) {
  const tempDir = createTempDir("openclaw-oxlint-signal-");
  const runner = join(tempDir, "signal-runner.mjs");
  const harness = join(tempDir, "signal-harness.mjs");
  const readyFile = join(tempDir, "ready");
  writeModule(runner, [
    "import { writeFileSync } from 'node:fs';",
    fixtureReceiptClientSource(getReceipts().endpoint),
    "setInterval(() => {}, 1000);",
    "writeFileSync(process.env.READY_FILE, String(process.pid));",
    "sendReceipt(process.env.READY_FILE, 'ready');",
  ]);

  writeModule(harness, [
    `import { runShard } from ${JSON.stringify(RUN_OXLINT_SHARDS_URL)};`,
    "const shardEnv = { ...process.env, OPENCLAW_OXLINT_SHARD_HEARTBEAT_MS: '0', OPENCLAW_OXLINT_SHARD_TIMEOUT_MS: '0' };",
    "shardEnv.OPENCLAW_OXLINT_SHARD_KILL_GRACE_MS = '25';",
    "process.exitCode = await runShard({ env: shardEnv, extraArgs: [], runner: process.env.RUNNER_FILE, shard: { name: 'signal-test', args: [] } });",
  ]);

  const scenarioEnv: NodeJS.ProcessEnv = {
    ...process.env,
    READY_FILE: readyFile,
    RUNNER_FILE: runner,
  };
  const child = spawn(process.execPath, [harness], {
    env: scenarioEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.stdout?.resume();
  try {
    await withinTest(fixtureEventBeforeSettlement(readyFile, closed), signal);
    child.kill("SIGTERM");
    const [status, exitSignal] = await withinTest(closed, signal);
    expect(isProcessAlive(Number(readFileSync(readyFile, "utf8")))).toBe(false);
    return { status, signal: exitSignal, stderr };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    await closed;
    await rescueChild(readyFile, signal);
  }
}

function oxlintShard(
  name: string,
  config: "core" | "extensions" | "scripts",
  ...targets: string[]
) {
  const projects = {
    core: "config/tsconfig/oxlint.core.json",
    extensions: "extensions/tsconfig.json",
    scripts: "config/tsconfig/oxlint.scripts.json",
  };
  return { name, args: ["--tsconfig", projects[config], ...targets] };
}

const PLUGIN_FIXTURE_DIRECTORIES = "zeta alpha beta gamma delta epsilon eta theta iota".split(" ");

function createSourceTree(root: "src" | "extensions", directories: string[], files: string[]) {
  const cwd = createTempDir("openclaw-oxlint-");
  for (const directory of directories) {
    mkdirSync(join(cwd, root, directory), { recursive: true });
  }
  for (const file of files) {
    writeFileSync(join(cwd, root, file), "");
  }
  return cwd;
}

function directoryEntries(directories: string[], files: string[] = []) {
  return [
    ...directories.map((name) => ({ name, isDirectory: () => true, isFile: () => false })),
    ...files.map((name) => ({ name, isDirectory: () => false, isFile: () => true })),
  ] as never;
}

function selectedShards(group: string, options: Parameters<typeof createOxlintShards>[0]) {
  return filterOxlintShards(createOxlintShards({ cwd: "/repo", ...options }), new Set([group]));
}

describe("run-oxlint", () => {
  it("reports a string exit code as the failure it names", async () => {
    const { lines } = await captureFailedTrailer(() => {
      // process.exitCode accepts a numeric string, which the old typeof guard
      // dropped: the run failed and said nothing.
      Object.assign(process, { exitCode: "2" });
    });

    expect(lines).toEqual(["[oxlint] EXIT 2", "[oxlint] FAILED (exit 2)"]);
  });

  it.each([
    [[], true],
    [["--tsconfig", "extensions/tsconfig.json", "extensions/telegram/src/index.ts"], true],
    [["--tsconfig=config/tsconfig/oxlint.core.json", "--tsconfig=extensions/tsconfig.json"], true],
    [["--tsconfig", "tsconfig.ui.json", "ui/src/main.ts"], false],
    [["--tsconfig=tsconfig.ui.json", "--tsconfig=config/tsconfig/oxlint.core.json"], false],
    ...["tooling", "scripts", "other", "e2e"].flatMap<[string[], boolean]>((name) => [
      [["--tsconfig", `test/tsconfig/tsconfig.test.root.${name}.json`], false],
      [[`--tsconfig=test/tsconfig/tsconfig.test.root.${name}.json`], false],
      [
        [
          `--tsconfig=test/tsconfig/tsconfig.test.root.${name}.json`,
          "--tsconfig=extensions/tsconfig.json",
        ],
        true,
      ],
    ]),
    [["--tsconfig", "test/tsconfig/tsconfig.test.root.unknown.json"], true],
    [["--help"], false],
  ] satisfies Array<[string[], boolean]>)(
    "prepares extension boundaries for %j: %s",
    (args, prepare) => {
      expect(shouldPrepareExtensionPackageBoundaryArtifacts(args)).toBe(prepare);
    },
  );

  it("serializes throttled oxlint shards", () => {
    expect(
      shouldRunOxlintShardsSerial({
        env: { CI: "true", OPENCLAW_LOCAL_CHECK_MODE: "throttled" },
        platform: "linux",
        hostResources: CONSTRAINED_HOST,
      }),
    ).toBe(true);
  });

  it.each([
    ["constrained CI", { CI: "true" }, CONSTRAINED_HOST, 1],
    [
      "remote changed gate",
      { OPENCLAW_CHECK_CHANGED_REMOTE_CHILD: "1", OPENCLAW_LOCAL_CHECK_MODE: "throttled" },
      ROOMY_HOST,
      4,
    ],
    ["explicit override", { CI: "true", OPENCLAW_OXLINT_SHARD_CONCURRENCY: "2" }, ROOMY_HOST, 2],
  ] as const)("resolves split-core concurrency for %s", (_name, env, host, count) => {
    expect(resolveSplitCoreConcurrency(env, host)).toBe(count);
  });

  it("rejects malformed oxlint shard concurrency overrides", () => {
    expect(() =>
      resolveSplitCoreConcurrency({
        CI: "true",
        OPENCLAW_OXLINT_SHARD_CONCURRENCY: "2x",
      }),
    ).toThrow("OPENCLAW_OXLINT_SHARD_CONCURRENCY must be a positive integer; got: 2x");
  });

  it.each([
    ["HEARTBEAT", resolveShardHeartbeatMs, 30_000, "5000ms"],
    ["TIMEOUT", resolveShardTimeoutMs, 900_000, "1e3"],
    ["KILL_GRACE", resolveShardKillGraceMs, 5_000, "-1"],
  ] as const)(
    "validates the shard %s duration and default",
    (name, resolve, defaultMs, invalid) => {
      const key = `OPENCLAW_OXLINT_SHARD_${name}_MS`;
      expect([resolve({}), resolve({ [key]: "0" }), resolve({ [key]: "5000" })]).toEqual([
        defaultMs,
        0,
        5000,
      ]);
      expect(() => resolve({ [key]: invalid })).toThrow(
        `${key} must be a non-negative integer; got: ${invalid}`,
      );
    },
  );

  it.runIf(process.platform !== "win32")(
    "maps a joined compiler timeout to exit 124",
    async ({ signal }) => {
      const tempDir = createTempDir("openclaw-oxlint-timeout-group-");
      const runner = join(tempDir, "timeout-runner.mjs");
      const childPidPath = join(tempDir, "child.pid");
      writeModule(runner, [
        "import fs from 'node:fs';",
        fixtureReceiptClientSource(getReceipts().endpoint),
        "setInterval(() => {}, 1000);",
        "fs.writeFileSync(process.env.CHILD_PID_PATH + '.tmp', String(process.pid));",
        "fs.renameSync(process.env.CHILD_PID_PATH + '.tmp', process.env.CHILD_PID_PATH);",
        "sendReceipt(process.env.CHILD_PID_PATH, 'ready');",
      ]);

      let completion!: Promise<number>;
      const releaseAndWait = startProcessWatchdogFixture(() =>
        expect(
          (completion = runFixtureShard(runner, {
            CHILD_PID_PATH: childPidPath,
            OPENCLAW_OXLINT_SHARD_KILL_GRACE_MS: "25",
            OPENCLAW_OXLINT_SHARD_TIMEOUT_MS: "250",
          })),
        ).resolves.toBe(124),
      );
      try {
        await withinTest(
          fixtureEventBeforeSettlement(
            childPidPath,
            completion,
            `timeout waiting for pid in ${childPidPath}`,
          ),
          signal,
        );
        const childPid = Number(readFileSync(childPidPath, "utf8"));
        expect(isProcessAlive(childPid)).toBe(true);
        await withinTest(releaseAndWait(), signal);
        expect(isProcessAlive(childPid)).toBe(false);
      } finally {
        try {
          await releaseAndWait();
        } finally {
          await rescueChild(childPidPath, signal);
        }
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "preserves parent termination as exit 143",
    async ({ signal }) => {
      const result = await runParentTerminationScenario(signal);
      expect({ status: result.status, signal: result.signal }, result.stderr).toEqual({
        status: 143,
        signal: null,
      });
    },
  );

  it.each([
    { name: "unknown capacity", memoryCapacityBytes: null },
    { name: "Windows", platform: "win32" },
    {
      name: "explicit serial",
      env: { CI: "true", OPENCLAW_OXLINT_SHARDS_SERIAL: "1" },
    },
  ] as const)("preserves complete plugin coverage with $name batches", (scenario) => {
    const directories = Array.from(
      { length: 17 },
      (_, index) => `plugin-${String(index).padStart(2, "0")}`,
    );
    const shards = selectedShards("extensions", {
      env: { CI: "true" },
      platform: "linux",
      ...scenario,
      hostResources: {
        totalMemoryBytes: 16 * 1024 ** 3,
        logicalCpuCount: 4,
        memoryCapacityBytes:
          "memoryCapacityBytes" in scenario ? scenario.memoryCapacityBytes : 15 * 1024 ** 3,
      },
      readDir: (target) =>
        target.endsWith("/extensions")
          ? directoryEntries(directories.toReversed(), ["root.test.ts", "notes.md"])
          : [],
    });
    expect(shards.map((shard) => shard.args.slice(2).length)).toEqual([1, 8, 8, 1]);
    expect(shards.flatMap((shard) => shard.args.slice(2))).toEqual([
      "extensions/root.test.ts",
      ...directories.map((directory) => `extensions/${directory}`),
    ]);
    expect(shouldPrepareExtensionPackageBoundaryArtifactsForShards(shards)).toBe(true);
  });

  it("keeps the unsplit plugin workload for explicit fast mode", () => {
    const shards = selectedShards("extensions", {
      cwd: createSourceTree("extensions", PLUGIN_FIXTURE_DIRECTORIES, ["root.test.ts", "notes.md"]),
      env: { OPENCLAW_LOCAL_CHECK_MODE: "fast", OPENCLAW_OXLINT_WINDOWS_EXTENSION_CHUNK_SIZE: "1" },
      platform: "linux",
      hostResources: { totalMemoryBytes: 16 * 1024 ** 3, logicalCpuCount: 4 },
    });
    expect(shards).toEqual([oxlintShard("extensions", "extensions", "extensions")]);
  });

  it("splits core oxlint shards when requested", () => {
    const reads: string[] = [];
    const options = {
      cwd: "/repo",
      splitCore: true,
      env: { CI: "true" },
      hostResources: CONSTRAINED_HOST,
      readDir: (target: string) => {
        reads.push(target);
        return target.endsWith("/src")
          ? directoryEntries(["alpha"], ["zeta.ts", "omega.ts", "notes.md"])
          : [];
      },
    };

    const expected = [
      oxlintShard("core:src:alpha", "core", "src/alpha"),
      oxlintShard("core:src:root", "core", "src/omega.ts", "src/zeta.ts"),
      oxlintShard("core:ui", "core", "ui"),
      oxlintShard("core:packages", "core", "packages"),
    ];
    expect(createOxlintShards(options).slice(0, 4)).toEqual(expected);
    reads.length = 0;
    expect(createOxlintShards({ ...options, only: new Set(["core"]) })).toEqual(expected);
    expect(reads).toEqual(["/repo/src"]);
  });

  it.each([
    {
      name: "the published updater",
      env: { CI: "true" },
      targets: [
        ["src/agents", "src/zeta"],
        ["src/alpha", "src/root.ts"],
        ["src/beta"],
        ["src/gateway", "ui", "packages"],
        ["src/infra"],
      ],
    },
    {
      name: "Testbox full gates",
      env: { CI: "1", OPENCLAW_TESTBOX_REMOTE_RUN: "1" },
      targets: [
        ["src/zeta"],
        ["src/agents"],
        ["src/alpha", "src/root.ts"],
        ["src/beta"],
        ["packages"],
        ["src/gateway"],
        ["ui"],
        ["src/infra"],
      ],
    },
    {
      name: "Crabbox full gates",
      env: { CI: "1", CRABBOX_LEASE_ID: "cbx_fixture" },
      targets: [
        ["src/zeta"],
        ["src/agents"],
        ["src/alpha", "src/root.ts"],
        ["src/beta"],
        ["packages"],
        ["src/gateway"],
        ["ui"],
        ["src/infra"],
      ],
    },
  ])("bounds the automatic full-lint plan for $name on constrained Linux", ({ env, targets }) => {
    const platform = "linux";
    const hostResources = CONSTRAINED_HOST;
    const directories = ["agents", "alpha", "beta", "gateway", "infra", "zeta"];
    const cwd = createSourceTree("src", directories, ["root.ts"]);
    const shards = selectedShards("core", {
      cwd,
      env,
      platform,
      hostResources,
    });

    expect(shards.map((shard) => shard.args.slice(2))).toEqual(targets);
    expect(shards.every((shard) => shard.args[1] === "config/tsconfig/oxlint.core.json")).toBe(
      true,
    );
    expect(shouldRunOxlintShardsSerial({ env, platform, hostResources })).toBe(true);
  });

  it.each([
    {
      args: ["--only=core", "--split-core", "--core-stripe=2/3", "--max-warnings", "0"],
      expected: {
        only: new Set(["core"]),
        coreStripe: { index: 2, total: 3 },
        extensionStripes: [],
        splitCore: true,
        oxlintArgs: ["--max-warnings", "0"],
      },
    },
    {
      args: ["--only=extensions", "--extension-stripe=2/6", "--extension-stripe=6/6"],
      expected: {
        only: new Set(["extensions"]),
        extensionStripes: [
          { index: 2, total: 6 },
          { index: 6, total: 6 },
        ],
        oxlintArgs: [],
      },
    },
    {
      args: ["--only", "extensions", "--extension-stripe", "4/6"],
      expected: {
        only: new Set(["extensions"]),
        extensionStripes: [{ index: 4, total: 6 }],
        oxlintArgs: [],
      },
    },
  ])("parses runner flags without forwarding them: $args", ({ args, expected }) => {
    expect(parseShardRunnerArgs(args)).toMatchObject(expected);
  });

  it.each([3, 5])("isolates large core targets while preserving %s-stripe coverage", (total) => {
    const shards = createOxlintShards({
      cwd: "/repo",
      splitCore: true,
      readDir: () => directoryEntries(["agents", "gateway", "infra", "misc"]),
    }).filter((shard) => shard.name.startsWith("core:"));
    const stripes = Array.from({ length: total }, (_, index) =>
      selectCoreOxlintStripe(shards, { index: index + 1, total }, { isolateLargeTargets: true }),
    );

    const programs = stripes.flat();
    for (const target of ["src/agents", "src/gateway", "src/infra", "ui"]) {
      const program = programs.find((shard) => shard.args.slice(2).includes(target));
      expect(program?.args).toEqual(["--tsconfig", "config/tsconfig/oxlint.core.json", target]);
    }
    const stripeTargets = programs.flatMap((stripe) => stripe.args.slice(2));
    const sourceTargets = shards.flatMap((shard) => shard.args.slice(2));
    expect(stripeTargets.toSorted()).toEqual(sourceTargets.toSorted());
    expect(new Set(stripeTargets)).toHaveProperty("size", sourceTargets.length);
    expect(selectCoreOxlintStripe(shards, { index: 7, total: 7 })).toEqual([]);
    expect(() =>
      selectCoreOxlintStripe(createOxlintShards({ cwd: "/repo" }), { index: 1, total: 2 }),
    ).toThrow("--core-stripe requires a non-empty core-only shard selection");
  });

  it("keeps native Gateway file coverage disjoint when splitting the full owner", () => {
    const gateway = {
      name: "core:gateway",
      args: ["--tsconfig", "config/tsconfig/oxlint.core.json", "src/gateway"],
    };
    const inventory = (args: string[]) => {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "node_modules/oxlint/bin/oxlint"), "--debug", "files", ...args],
        { encoding: "utf8", maxBuffer: 4 * 1024 ** 2 },
      );
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim().split(/\r?\n/u);
    };
    const files = inventory(gateway.args);
    const parts = selectCoreOxlintStripe(
      [gateway],
      { index: 1, total: 1 },
      { isolateLargeTargets: true, splitGateway: true },
    ).map(({ args }) => inventory(args));
    expect(parts.every((part) => part.length > 0 && part.length < files.length)).toBe(true);
    expect(parts.flat().toSorted()).toEqual(files.toSorted());
  });

  it("keeps UI off the Gateway row without moving other five-stripe targets", () => {
    const shards = [
      "alpha",
      "agents",
      "infra",
      "small",
      "gateway",
      "beta",
      "gamma",
      "delta",
      "epsilon",
      "ui",
      "packages",
    ].map((name) => ({
      name: name === "ui" || name === "packages" ? `core:${name}` : `core:src:${name}`,
      args: [
        "--tsconfig",
        "config/tsconfig/oxlint.core.json",
        name === "ui" || name === "packages" ? name : `src/${name}`,
      ],
    }));
    const targets = (index: number, total: number) =>
      selectCoreOxlintStripe(shards, { index, total }, { isolateLargeTargets: true }).flatMap(
        (shard) => shard.args.slice(2),
      );
    expect(targets(4, 5)).toEqual(["src/small", "src/epsilon", "ui"]);
    expect(targets(5, 5)).toEqual(["src/gateway"]);
    expect(targets(1, 5)).toEqual(["src/alpha", "src/beta", "packages"]);
    expect(targets(1, 3)).toEqual(["src/alpha", "src/small", "src/gamma", "ui"]);
    expect(targets(3, 7)).toEqual(["src/infra", "ui"]);
  });

  it("partitions explicit extension stripes on explicit parallel", () => {
    const entries = directoryEntries(
      Array.from({ length: 55 }, (_, index) => `plugin-${String(index).padStart(2, "0")}`),
      ["root.test.ts"],
    );
    const shards = selectedShards("extensions", {
      env: { OPENCLAW_OXLINT_SHARDS_SERIAL: "0" },
      hostResources: CONSTRAINED_HOST,
      platform: "linux",
      readDir: () => entries,
      splitExtensions: true,
    });
    const stripes = Array.from({ length: 6 }, (_, index) =>
      selectExtensionOxlintStripe(shards, { index: index + 1, total: 6 }),
    );

    const selected = stripes.flat();
    expect(selected.toSorted((left, right) => left.name.localeCompare(right.name))).toEqual(
      shards.toSorted((left, right) => left.name.localeCompare(right.name)),
    );
    expect(selectExtensionOxlintStripe(shards, { index: 9, total: 9 })).toEqual([]);
    expect(selectExtensionOxlintStripe([], { index: 1, total: 6 })).toEqual([]);
    expect(() =>
      selectExtensionOxlintStripe(createOxlintShards({ cwd: "/repo" }), {
        index: 1,
        total: 2,
      }),
    ).toThrow("--extension-stripe requires an extension-only shard selection");
  });

  it("fills eight-target root-stripe Programs without changing target order", () => {
    const first = Array.from({ length: 8 }, (_, index) => `extensions/plugin-${index}`);
    const second = Array.from({ length: 8 }, (_, index) => `extensions/plugin-${index + 48}`);
    const third = Array.from({ length: 8 }, (_, index) => `extensions/plugin-${index + 96}`);
    const last = Array.from({ length: 4 }, (_, index) => `extensions/plugin-${index + 144}`);
    const roots = [
      "extensions/first.test.ts",
      "extensions/second.test.ts",
      "extensions/third.test.ts",
    ];
    const shards = [
      oxlintShard("extensions:root", "extensions", ...roots),
      oxlintShard("extensions:06", "extensions", ...first),
      oxlintShard("extensions:12", "extensions", ...second),
      oxlintShard("extensions:18", "extensions", ...third),
      oxlintShard("extensions:24", "extensions", ...last),
    ];
    const combined = compactExtensionOxlintShards(shards, {
      env: { CI: "true" },
      platform: "linux",
      hostResources: {
        totalMemoryBytes: 16 * 1024 ** 3,
        memoryCapacityBytes: 16 * 1024 ** 3,
        logicalCpuCount: 4,
      },
    });
    expect(combined.map(({ args }) => args.length - 2)).toEqual([8, 8, 8, 7]);
    expect(combined.flatMap(({ args }) => args.slice(2))).toEqual([
      ...roots,
      ...first,
      ...second,
      ...third,
      ...last,
    ]);
  });

  it("keeps full Linux stripe child boundaries when batching preparation", () => {
    const shards = [
      oxlintShard(
        "extensions:root",
        "extensions",
        "extensions/a.test.ts",
        "extensions/b.test.ts",
        "extensions/c.test.ts",
      ),
      ...Array.from({ length: 24 }, (_, index) =>
        oxlintShard(
          `extensions:${index + 1}`,
          "extensions",
          ...Array.from(
            { length: index === 23 ? 4 : 8 },
            (_entry, offset) => `extensions/plugin-${index}-${offset}`,
          ),
        ),
      ),
    ];
    const options = {
      env: { CI: "true" },
      platform: "linux" as const,
      hostResources: {
        totalMemoryBytes: 16 * 1024 ** 3,
        memoryCapacityBytes: 16 * 1024 ** 3,
        logicalCpuCount: 4,
      },
    };
    const stripe = (index: number) =>
      compactExtensionOxlintShards(
        selectExtensionOxlintStripe(shards, { index, total: 6 }),
        options,
      );
    const expected = [...stripe(1), ...stripe(6)];
    const actual = selectScopedOxlintShards(
      shards,
      parseShardRunnerArgs([
        "--only=extensions",
        "--extension-stripe=1/6",
        "--extension-stripe=6/6",
      ]),
      options,
    );
    expect(expected.map(({ args }) => args.length - 2)).toEqual([8, 8, 8, 7, 8, 8, 8, 8]);
    expect(actual).toEqual(expected);
  });

  it.each([
    {
      name: "unknown capacity",
      hostResources: {
        totalMemoryBytes: 16 * 1024 ** 3,
        memoryCapacityBytes: null,
        logicalCpuCount: 4,
      },
    },
    { name: "small host", hostResources: CONSTRAINED_HOST },
    {
      name: "two CPUs",
      hostResources: {
        totalMemoryBytes: 16 * 1024 ** 3,
        memoryCapacityBytes: 16 * 1024 ** 3,
        logicalCpuCount: 2,
      },
    },
    { name: "Windows", platform: "win32" as const },
    { name: "local", env: {} },
    { name: "explicit serial", env: { CI: "true", OPENCLAW_OXLINT_SHARDS_SERIAL: "1" } },
    { name: "file projection", projected: true },
  ])(
    "keeps existing extension Programs for $name",
    ({
      name: _name,
      projected,
      ...overrides
    }: { name: string; projected?: boolean } & NonNullable<
      Parameters<typeof compactExtensionOxlintShards>[1]
    >) => {
      const shards = [
        oxlintShard("extensions:root", "extensions", "extensions/root.test.ts"),
        oxlintShard(
          "extensions:01",
          "extensions",
          ...Array.from({ length: 8 }, (_, index) => `extensions/plugin-${index}`),
        ),
        oxlintShard(
          "extensions:07",
          "extensions",
          ...Array.from({ length: 4 }, (_, index) => `extensions/plugin-${index + 48}`),
        ),
      ].map((shard) => {
        return projected ? Object.assign(shard, { canonicalTargets: shard.args.slice(2) }) : shard;
      });
      expect(
        compactExtensionOxlintShards(shards, {
          env: { CI: "true" },
          platform: "linux",
          hostResources: {
            totalMemoryBytes: 16 * 1024 ** 3,
            memoryCapacityBytes: 16 * 1024 ** 3,
            logicalCpuCount: 4,
          },
          ...overrides,
        }),
      ).toBe(shards);
    },
  );

  it.runIf(process.platform !== "win32").each([
    { name: "separate", batches: [[1], [2], [3], [4], [5], [6]] },
    {
      name: "combined",
      batches: [
        [2, 6],
        [1, 3, 4, 5],
      ],
    },
  ])("partitions $name extension stripes through the CLI on nonserial hosts", ({ batches }) => {
    const cwd = createSourceTree("extensions", PLUGIN_FIXTURE_DIRECTORIES, ["root.test.ts"]);
    mkdirSync(join(cwd, ".git"));
    const receivedArgsPath = join(cwd, "received-args.jsonl");
    mkdirSync(join(cwd, "scripts"));
    writeModule(join(cwd, "scripts", "run-oxlint.mts"), [
      "import { appendFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(receivedArgsPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    ]);

    for (const batch of batches) {
      const result = spawnSync(
        process.execPath,
        [
          fileURLToPath(RUN_OXLINT_SHARDS_URL),
          "--only=extensions",
          ...batch.map((stripe) => `--extension-stripe=${stripe}/6`),
          "--threads=1",
          "--help",
        ],
        {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            OPENCLAW_LOCAL_CHECK: "0",
            OPENCLAW_OXLINT_SHARDS_SERIAL: "0",
          },
          timeout: 5_000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
    }

    const receivedArgs = readFileSync(receivedArgsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const targets = receivedArgs.flatMap((args) => {
      expect(args.slice(0, 2)).toEqual(["--tsconfig", "extensions/tsconfig.json"]);
      expect(args.slice(-2)).toEqual(["--threads=1", "--help"]);
      return args.slice(2, -2);
    });
    expect(targets.toSorted()).toEqual(
      [
        "extensions/root.test.ts",
        ...PLUGIN_FIXTURE_DIRECTORIES.map((directory) => `extensions/${directory}`),
      ].toSorted(),
    );
  });

  it.runIf(process.platform !== "win32").each([
    { first: 0, terminal: 124 },
    { first: 1, terminal: 124 },
    { first: 1, terminal: 143 },
  ])("stops combined stripes after exit $terminal following exit $first", ({ first, terminal }) => {
    const cwd = createSourceTree(
      "extensions",
      Array.from({ length: 24 }, (_, index) => `plugin-${String(index).padStart(2, "0")}`),
      [],
    );
    mkdirSync(join(cwd, ".git"));
    mkdirSync(join(cwd, "scripts"));
    const calls = join(cwd, "calls.jsonl");
    writeModule(join(cwd, "scripts/run-oxlint.mts"), [
      "import { appendFileSync } from 'node:fs';",
      `const args = process.argv.slice(2);`,
      `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');`,
      `process.exitCode = args.includes('extensions/plugin-00') ? ${first} : ${terminal};`,
    ]);
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(RUN_OXLINT_SHARDS_URL),
        "--only=extensions",
        "--extension-stripe=1/6",
        "--extension-stripe=2/6",
        "--extension-stripe=3/6",
        "--threads=1",
        "--help",
      ],
      { cwd, encoding: "utf8", env: { ...process.env, OPENCLAW_LOCAL_CHECK: "0" }, timeout: 5000 },
    );
    expect(result.status, result.stdout + result.stderr).toBe(terminal);
    const seen = readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("extensions/plugin-00");
    expect(seen[1]).toContain("extensions/plugin-08");
  });

  it.runIf(process.platform !== "win32").each([1, 2])(
    "keeps single-stripe timeout behavior with %s copies of its flag",
    (copies) => {
      const cwd = createSourceTree(
        "extensions",
        Array.from({ length: 24 }, (_, index) => `plugin-${String(index).padStart(2, "0")}`),
        [],
      );
      mkdirSync(join(cwd, ".git"));
      mkdirSync(join(cwd, "scripts"));
      const calls = join(cwd, "calls.jsonl");
      writeModule(join(cwd, "scripts/run-oxlint.mts"), [
        "import { appendFileSync } from 'node:fs';",
        "const args = process.argv.slice(2);",
        `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');`,
        "process.exitCode = args.includes('extensions/plugin-00') ? 124 : 0;",
      ]);
      const result = spawnSync(
        process.execPath,
        [
          fileURLToPath(RUN_OXLINT_SHARDS_URL),
          "--only=extensions",
          ...Array.from({ length: copies }, () => "--extension-stripe=1/1"),
          "--threads=1",
          "--help",
        ],
        {
          cwd,
          encoding: "utf8",
          env: { ...process.env, OPENCLAW_LOCAL_CHECK: "0" },
          timeout: 5000,
        },
      );
      expect(result.status, result.stdout + result.stderr).toBe(124);
      const seen = readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(seen).toHaveLength(3);
      expect(seen.at(-1)).toContain("extensions/plugin-23");
    },
  );

  it.each([
    { args: ["--core-stripe", "1/3"], error: /--core-stripe/u },
    { args: ["--extension-stripe=7/6"], error: /--extension-stripe/u },
    { args: ["--extension-stripe=1/3", "--extension-stripe=2/6"], error: /same stripe total/u },
  ])("rejects invalid stripe arguments: $args", ({ args, error }) => {
    expect(() => parseShardRunnerArgs(args)).toThrow(error);
  });

  it.each([["--only"], ["--only=wat"]])(
    "rejects invalid shard CLI input before starting work: %s",
    (...args) => {
      const tempDir = createTempDir("openclaw-oxlint-selector-");
      const result = spawnSync(process.execPath, [fileURLToPath(RUN_OXLINT_SHARDS_URL), ...args], {
        cwd: tempDir,
        encoding: "utf8",
        env: {
          ...process.env,
          OPENCLAW_LOCAL_CHECK: "1",
        },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).not.toContain("[oxlint:");
      expect(result.stderr).toMatch(/--only requires a shard name|Unknown oxlint shard selector/u);
      expect(result.stderr.trim().split("\n").at(-1)).toBe("[oxlint] FAILED (exit 1)");
    },
  );

  it("falls back to the full extension shard when Windows extension dirs are unavailable", () => {
    const shards = createExtensionOxlintShards({
      cwd: "/repo",
      platform: "win32",
      readDir: () => {
        throw new Error("missing extensions");
      },
    });

    expect(shards).toEqual([oxlintShard("extensions", "extensions", "extensions")]);
  });

  it("rejects invalid Windows oxlint extension chunk size overrides", () => {
    expect(resolveWindowsExtensionChunkSize({})).toBe(8);
    const key = "OPENCLAW_OXLINT_WINDOWS_EXTENSION_CHUNK_SIZE";
    for (const value of ["0", "8 chunks"]) {
      expect(() => resolveWindowsExtensionChunkSize({ [key]: value })).toThrow(
        `${key} must be a positive integer; got: ${value}`,
      );
    }
  });

  it.each(["targets", "tsconfig"])("filters tracked %s missing from sparse checkouts", (kind) => {
    const config = "config/tsconfig/oxlint.core.json";
    const targets = kind === "targets";
    const missing = targets ? ["ui", "packages"] : [config];
    expect(
      filterSparseMissingOxlintTargets(
        ["--tsconfig", config, "src", ...(targets ? ["ui", "packages", "--threads=1"] : [])],
        {
          fileExists: (target: string) => target.endsWith("/src"),
          isSparseCheckoutEnabled: () => true,
          isTrackedPath: ({ target }: { target: string }) => missing.includes(target),
        },
      ),
    ).toEqual({
      args: targets ? ["--tsconfig", config, "src", "--threads=1"] : ["src"],
      hadExplicitTargets: true,
      remainingExplicitTargets: 1,
      skippedTargets: targets ? missing : [],
      skippedConfigs: targets ? [] : missing,
    });
  });
});
