import { ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import {
  appendBoundedWatchLog,
  buildTimedWatchCommand,
  calculateDistRuntimeByteGrowth,
  collectGatewayWatchFindings,
  hasGatewayReadyLog,
  parseArgs,
  runTimedWatch,
  shouldReportDuplicateDistRuntimeRegression,
  shouldRefreshBuildStampForRestoredArtifacts,
  updateWatchBuildDetection,
  writeBuildAndRuntimePostBuildStamps,
  writeSnapshot,
} from "../../scripts/check-gateway-watch-regression.mts";
import {
  BUILD_STAMP_FILE,
  RUNTIME_POSTBUILD_STAMP_FILE,
} from "../../scripts/lib/local-build-metadata-paths.mts";
import { refreshLocalBuildStampTimes } from "../../scripts/lib/local-build-metadata.mts";
import { runManagedCommand } from "../../scripts/lib/managed-child-process.mts";
import { createVitestResourceOwner } from "../../scripts/lib/vitest-resource-ownership.mts";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../src/infra/runtime-worker-url.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { toolingMtsEntrypoints } from "./tooling-mts-runtime.test-support.mts";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(), spawnSync: vi.fn(actual.spawnSync) };
});

vi.mock("../../scripts/lib/managed-child-process.mts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../scripts/lib/managed-child-process.mts")>();
  return { ...actual, runManagedCommand: vi.fn(actual.runManagedCommand) };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

class WatchChildProcess extends ChildProcess {
  override readonly stdout = new PassThrough();
  override readonly stderr = new PassThrough();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(spawn).mockReset();
  vi.mocked(spawnSync).mockReset();
  vi.mocked(runManagedCommand).mockReset();
});

function createWatchChildFixture(outputDir = tempDirs.make("openclaw-gateway-watch-")) {
  const exitState: { code: number | null; signal: NodeJS.Signals | null } = {
    code: null,
    signal: null,
  };
  const child = new WatchChildProcess();
  Object.defineProperties(child, {
    stdin: { value: null },
    pid: { configurable: true, value: 1234 },
    exitCode: { get: () => exitState.code },
    signalCode: { get: () => exitState.signal },
    stdio: { get: () => [child.stdin, child.stdout, child.stderr, null] },
  });
  const close = () => {
    if (
      child.stdout.closed &&
      child.stderr.closed &&
      (child.exitCode !== null || child.signalCode !== null)
    ) {
      child.emit("close", child.exitCode, child.signalCode);
    }
  };
  child.stdout.once("close", close);
  child.stderr.once("close", close);
  const finish = (code: number | null = 0, signal: NodeJS.Signals | null = null) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    exitState.code = code;
    exitState.signal = signal;
    child.emit("exit", code, signal);
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const onSignal = vi.fn((_signal: Parameters<typeof process.kill>[1]) => finish());
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (Math.abs(pid) !== 1234) {
      throw new Error(`Unexpected fixture process target: ${pid}`);
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw Object.assign(new Error("fixture process exited"), { code: "ESRCH" });
    }
    if (signal !== 0) {
      onSignal(signal);
    }
    return true;
  });
  const spawnChild = vi.mocked(spawn).mockImplementationOnce(() => {
    fs.writeFileSync(path.join(outputDir, "watch.pid"), "1234\n");
    fs.writeFileSync(
      path.join(outputDir, "watch.time.log"),
      "real 0.1\nuser 0\nsys 0\n__TIMING__ user=0 sys=0 elapsed=0.1\n",
    );
    queueMicrotask(() => child.stdout.write("[gateway] ready (0 plugins, 0.1s)\n"));
    return child;
  });
  return { child, finish, onSignal, spawnChild, outputDir };
}

type FindingsInput = Parameters<typeof collectGatewayWatchFindings>[0];
function findings(
  overrides: Partial<Omit<FindingsInput, "watchResult">> & {
    watchResult?: Partial<FindingsInput["watchResult"]>;
  },
) {
  const { watchResult, ...rest } = overrides;
  return collectGatewayWatchFindings({
    distRuntimeByteGrowth: 0,
    distRuntimeFileGrowth: 0,
    removedPaths: 0,
    options: parseArgs([]),
    watchBuildReason: null,
    watchTriggeredBuild: false,
    ...rest,
    watchResult: {
      idleCpuMs: 0,
      readyBeforeWindow: true,
      spawnError: null,
      timingFileMissing: false,
      ...watchResult,
    },
  });
}

function expectHome(outputDir: string, retained: boolean) {
  const home = fs.readFileSync(path.join(outputDir, "watch.home.txt"), "utf8").trim();
  expect(fs.existsSync(home)).toBe(retained);
}

function expectStopped(child: WatchChildProcess) {
  expect(child).toMatchObject({ exitCode: 0, stdout: { closed: true }, stderr: { closed: true } });
}

function observedSleep(before: () => void = () => {}, settleMs = 50) {
  let settled = false;
  const sleep = vi.fn(async (ms: number, signal: AbortSignal) => {
    before();
    try {
      await delay(ms, undefined, { signal });
    } finally {
      await delay(settleMs);
      settled = true;
    }
  });
  return { sleep, expectSettled: () => expect(settled).toBe(true) };
}

function runWatch(
  outputDir: string,
  options: Partial<Parameters<typeof runTimedWatch>[0]>,
  deps: Parameters<typeof runTimedWatch>[2] = {},
) {
  return runTimedWatch(
    { readySettleMs: 0, readyTimeoutMs: 30_000, sigkillGraceMs: 1, windowMs: 10_000, ...options },
    outputDir,
    {
      allocateLoopbackPort: async () => 19042,
      ...deps,
    },
  );
}

function expectExit(
  result: Awaited<ReturnType<typeof runTimedWatch>>,
  code: number,
  ready: boolean,
) {
  expect(result.exit).toEqual({ code, signal: null });
  expect(result).toMatchObject({
    exitedBeforeReady: !ready,
    exitedBeforeStop: true,
    readyBeforeWindow: ready,
  });
}

it.each([false, true])(
  "collects snapshot paths and stats once with missing runtime=%s",
  (missingRuntime) => {
    const root = tempDirs.make("openclaw-watch-snapshot-");
    fs.mkdirSync(path.join(root, "dist/nested/deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "dist/root.txt"), "hello");
    fs.writeFileSync(path.join(root, "dist/nested/a.bin"), Buffer.alloc(3));
    fs.writeFileSync(path.join(root, "dist/nested/deep/b.txt"), "hi");
    if (!missingRuntime) {
      fs.mkdirSync(path.join(root, "dist-runtime"));
      fs.writeFileSync(path.join(root, "dist-runtime/runtime.js"), "run");
    }
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const reads = vi.spyOn(fs, "readdirSync");
    const output = path.join(root, "evidence");
    const result = writeSnapshot(output);
    expect(result.dist).toEqual({
      exists: true,
      files: 3,
      directories: 3,
      symlinks: 0,
      entries: 6,
      apparentBytes: 10,
    });
    expect(result.distRuntime).toEqual(
      missingRuntime
        ? { exists: false, files: 0, directories: 0, symlinks: 0, entries: 0, apparentBytes: 0 }
        : { exists: true, files: 1, directories: 1, symlinks: 0, entries: 2, apparentBytes: 3 },
    );
    expect(fs.readFileSync(path.join(output, "paths.txt"), "utf8")).toBe(
      [
        "dist",
        "dist/nested",
        "dist/nested/a.bin",
        "dist/nested/deep",
        "dist/nested/deep/b.txt",
        "dist/root.txt",
        ...(missingRuntime
          ? ["dist-runtime (missing)"]
          : ["dist-runtime", "dist-runtime/runtime.js"]),
        "",
      ].join("\n"),
    );
    expect(JSON.parse(fs.readFileSync(path.join(output, "snapshot.json"), "utf8"))).toEqual(result);
    expect(reads).toHaveBeenCalledTimes(missingRuntime ? 3 : 4);
  },
);

it.skipIf(process.platform === "win32").each([false, true])(
  "preserves snapshot symlinks with root symlink=%s",
  (rootSymlink) => {
    const root = tempDirs.make("openclaw-watch-symlinks-");
    const source = path.join(root, rootSymlink ? "target" : "dist");
    fs.mkdirSync(path.join(source, "sub"), { recursive: true });
    fs.writeFileSync(path.join(source, "file.txt"), "hi");
    fs.writeFileSync(path.join(source, "sub/file.txt"), "run");
    fs.symlinkSync("sub", path.join(source, "alias"));
    fs.symlinkSync("missing", path.join(source, "broken"));
    if (rootSymlink) {
      fs.symlinkSync(source, path.join(root, "dist"));
    }
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const output = path.join(root, "evidence");
    const result = writeSnapshot(output);
    expect(result.dist).toEqual(
      rootSymlink
        ? { exists: true, files: 0, directories: 0, symlinks: 1, entries: 1, apparentBytes: 0 }
        : { exists: true, files: 2, directories: 2, symlinks: 2, entries: 6, apparentBytes: 5 },
    );
    expect(fs.readFileSync(path.join(output, "paths.txt"), "utf8")).toBe(
      [
        "dist",
        "dist/alias",
        "dist/broken",
        "dist/file.txt",
        "dist/sub",
        "dist/sub/file.txt",
        "dist-runtime (missing)",
        "",
      ].join("\n"),
    );
  },
);

it.skipIf(process.platform === "win32")("keeps paths when a root symlink target disappears", () => {
  const root = tempDirs.make("openclaw-watch-vanished-");
  const target = path.join(root, "target");
  const dist = path.join(root, "dist");
  fs.mkdirSync(target);
  fs.symlinkSync(target, dist);
  const exists = fs.existsSync;
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.spyOn(fs, "existsSync").mockImplementation((file) => {
    const present = exists(file);
    if (String(file) === dist && present) {
      fs.rmSync(target, { recursive: true });
    }
    return present;
  });
  const output = path.join(root, "evidence");
  expect(() => writeSnapshot(output)).not.toThrow();
  expect(fs.readFileSync(path.join(output, "paths.txt"), "utf8")).toBe(
    "dist\ndist-runtime (missing)\n",
  );
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "writes the path inventory before reporting a metadata failure",
  () => {
    const root = tempDirs.make("openclaw-watch-metadata-failure-");
    const nested = path.join(root, "dist/nested");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "hidden.txt"), "data");
    fs.chmodSync(nested, 0o400);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const output = path.join(root, "evidence");
    try {
      expect(() => writeSnapshot(output)).toThrow(/EACCES/);
      expect(fs.readFileSync(path.join(output, "paths.txt"), "utf8")).toBe(
        "dist\ndist/nested\ndist/nested/hidden.txt\ndist-runtime (missing)\n",
      );
    } finally {
      fs.chmodSync(nested, 0o700);
    }
  },
);

it.each(["ENOENT", "ENOTDIR"])("reports %s after directory metadata was collected", (code) => {
  const root = tempDirs.make("openclaw-watch-removed-directory-");
  const nested = path.join(root, "dist/nested");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "file.txt"), "data");
  let measured = false;
  const lstat = fs.lstatSync;
  const readdir = fs.readdirSync;
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
    const result = lstat(...args);
    if (String(args[0]) === nested) {
      measured = true;
    }
    return result;
  });
  vi.spyOn(fs, "readdirSync").mockImplementation((...args) => {
    if (String(args[0]) === nested && measured) {
      fs.rmSync(nested, { recursive: true });
      if (code === "ENOTDIR") {
        fs.writeFileSync(nested, "file");
      }
    }
    return readdir(...args);
  });
  const output = path.join(root, "evidence");
  expect(() => writeSnapshot(output)).toThrow(code);
  expect(fs.readFileSync(path.join(output, "paths.txt"), "utf8")).toContain("dist/nested\n");
});

it("counts a directory that replaces a listed file", () => {
  const root = tempDirs.make("openclaw-watch-replaced-entry-");
  const replacement = path.join(root, "dist/replacement");
  fs.mkdirSync(path.dirname(replacement), { recursive: true });
  fs.writeFileSync(replacement, "file");
  vi.spyOn(process, "cwd").mockReturnValue(root);
  const lstat = fs.lstatSync;
  let replaced = false;
  vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
    if (String(args[0]) === replacement && !replaced) {
      replaced = true;
      fs.unlinkSync(replacement);
      fs.mkdirSync(replacement);
      fs.writeFileSync(path.join(replacement, "bundle.bin"), Buffer.alloc(3 * 1024 * 1024));
    }
    return lstat(...args);
  });
  const output = path.join(root, "evidence");
  const result = writeSnapshot(output);
  expect(result.dist).toEqual({
    exists: true,
    files: 1,
    directories: 2,
    symlinks: 0,
    entries: 3,
    apparentBytes: 3 * 1024 * 1024,
  });
  expect(fs.readFileSync(path.join(output, "paths.txt"), "utf8")).toBe(
    "dist\ndist/replacement\ndist-runtime (missing)\n",
  );
});

it("skips a listed directory that becomes a file before metadata collection", () => {
  const root = tempDirs.make("openclaw-watch-replaced-directory-");
  const replacement = path.join(root, "dist/replacement");
  fs.mkdirSync(replacement, { recursive: true });
  fs.writeFileSync(path.join(replacement, "old.txt"), "old");
  vi.spyOn(process, "cwd").mockReturnValue(root);
  const lstat = fs.lstatSync;
  let replaced = false;
  vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
    if (String(args[0]) === replacement && !replaced) {
      replaced = true;
      fs.rmSync(replacement, { recursive: true });
      fs.writeFileSync(replacement, "file");
    }
    return lstat(...args);
  });
  const output = path.join(root, "evidence");
  const result = writeSnapshot(output);
  expect(result.dist).toEqual({
    exists: true,
    files: 1,
    directories: 1,
    symlinks: 0,
    entries: 2,
    apparentBytes: 4,
  });
  expect(fs.readFileSync(path.join(output, "paths.txt"), "utf8")).toBe(
    "dist\ndist/replacement\ndist-runtime (missing)\n",
  );
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "writes paths before an unreadable statistics-only directory fails",
  () => {
    const root = tempDirs.make("openclaw-watch-unreadable-replacement-");
    const replacement = path.join(root, "dist/replacement");
    fs.mkdirSync(path.dirname(replacement), { recursive: true });
    fs.writeFileSync(replacement, "file");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const lstat = fs.lstatSync;
    let replaced = false;
    vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
      if (String(args[0]) === replacement && !replaced) {
        replaced = true;
        fs.unlinkSync(replacement);
        fs.mkdirSync(replacement, { mode: 0o000 });
      }
      return lstat(...args);
    });
    const output = path.join(root, "evidence");
    try {
      expect(() => writeSnapshot(output)).toThrow(/EACCES/);
      expect(fs.readFileSync(path.join(output, "paths.txt"), "utf8")).toBe(
        "dist\ndist/replacement\ndist-runtime (missing)\n",
      );
    } finally {
      fs.chmodSync(replacement, 0o700);
    }
  },
);

it("routes numeric flags through strict non-negative parsing", () => {
  expect(parseArgs(["--window-ms", "0"])).toMatchObject({ windowMs: 0 });
  expect(() => parseArgs(["--window-ms", "-1"])).toThrow(
    "--window-ms must be a non-negative integer",
  );
});

it("recognizes current and legacy gateway ready logs", () => {
  expect(hasGatewayReadyLog("[gateway] http server listening (0 plugins, 0.8s)")).toBe(true);
  expect(hasGatewayReadyLog("[gateway] ready (0 plugins, 0.8s)")).toBe(true);
  expect(hasGatewayReadyLog("\u001B[36m[gateway]\u001B[39m \u001B[36mready\u001B[39m")).toBe(true);
  expect(hasGatewayReadyLog("[gateway] starting HTTP server...")).toBe(false);
});

it("detects byte growth in existing dist-runtime paths", () => {
  const distRuntimeByteGrowth = calculateDistRuntimeByteGrowth(100, 2_097_253);
  expect(distRuntimeByteGrowth).toBe(2_097_153);
  expect(findings({ distRuntimeByteGrowth }).failures).toContain(
    "dist-runtime apparent byte growth 2097153 exceeded max 2097152",
  );
});

it("bounds in-memory watch output capture while keeping the newest logs", () => {
  const first = appendBoundedWatchLog("abc", "def", 8);
  expect(first).toEqual({ text: "abcdef", truncated: false });

  const second = appendBoundedWatchLog(first.text, "ghijkl", 8);
  expect(second).toEqual({ text: "efghijkl", truncated: true });
});

it.each([
  { reason: "missing_bundled_plugin_dist_entry", removedPaths: 0 },
  { reason: null, removedPaths: 2932 },
  { reason: "dirty_watched_tree", removedPaths: 0 },
])(
  "rejects prebuilt artifact mutation: $reason / $removedPaths removed",
  ({ reason, removedPaths }) => {
    const result = findings({
      distRuntimeByteGrowth: -1024,
      removedPaths,
      options: parseArgs(["--skip-build"]),
      watchBuildReason: reason,
      watchTriggeredBuild: reason !== null,
    });
    expect(result.failures).toEqual([
      removedPaths > 0
        ? "gateway:watch removed 2932 prebuilt artifact paths"
        : reason === "dirty_watched_tree"
          ? "gateway:watch invalid local run: dirty watched source tree forced a rebuild during the watch window"
          : "gateway:watch unexpectedly rebuilt prebuilt artifacts (missing_bundled_plugin_dist_entry)",
    ]);
  },
);

it("keeps build-regression detection after diagnostic logs truncate", () => {
  const detected = updateWatchBuildDetection(
    { buffer: "", triggered: false, reason: null },
    "Building TypeScript (dist is stale: source_mtime_newer)\n",
  );
  const afterNoise = updateWatchBuildDetection(detected, "x".repeat(10_000));

  expect(afterNoise).toMatchObject({ triggered: true, reason: "source_mtime_newer" });

  const coalesced = updateWatchBuildDetection(
    { buffer: "", triggered: false, reason: null },
    `Building TypeScript (dist is stale: config_newer)\n${"x".repeat(10_000)}`,
  );
  expect(coalesced).toMatchObject({ triggered: true, reason: "config_newer" });
});

it("uses bash for timed watch commands when available", () => {
  const command = buildTimedWatchCommand("watch.pid", "watch.time", "/tmp/openclaw-watch", 19042, {
    existsSync: (candidate: string) =>
      candidate === "/usr/bin/bash" || candidate === "/usr/bin/time",
  });
  const shellIndex = command.args.indexOf("/usr/bin/bash");

  if (shellIndex >= 0) {
    expect(command.args[shellIndex + 1]).toBe("-lc");
  } else {
    expect(command.command).toBe("/usr/bin/bash");
    expect(command.args[0]).toBe("-lc");
  }
});

it.each([
  [false, [0, 10_000], null, null, "gateway:watch did not report ready before the idle CPU window"],
  [
    true,
    [null, null],
    null,
    null,
    "failed to collect idle CPU timing from the ready gateway:watch window",
  ],
  [
    true,
    [50_000, 59_000],
    9_000,
    "fixture shutdown error",
    "gateway:watch failed to start: fixture shutdown error",
  ],
] as const)(
  "reports measurement readiness=%s samples=%j",
  async (ready, samples, idleCpuMs, lateError, failure) => {
    const { child, finish, onSignal, outputDir } = createWatchChildFixture();
    const timing = { userSeconds: 45.91, sysSeconds: 7.52, elapsedSeconds: 33.22 };
    const readCpu = vi
      .fn((_pid: number): number | null => null)
      .mockReturnValueOnce(samples[0] ?? null)
      .mockReturnValueOnce(samples[1] ?? null);
    const sleep = vi.fn((_ms: number) => Promise.resolve());
    if (lateError) {
      if (process.platform === "win32") {
        vi.mocked(spawnSync).mockImplementationOnce(() => {
          finish();
          return {
            pid: 1235,
            status: 0,
            signal: null,
            output: [],
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
          };
        });
      }
      onSignal.mockImplementationOnce(() => {
        child.emit("error", new Error(lateError));
        finish();
      });
    }
    const options = {
      ...parseArgs(["--skip-build"]),
      sigkillGraceMs: 1,
      sigkillExitGraceMs: 100,
    };
    const result = await runWatch(outputDir, options, {
      waitForGatewayReady: async () => ready,
      readProcessTreeCpuMs: readCpu,
      parseTimingFile: () => timing,
      sleep,
    });

    expect(result).toMatchObject({ readyBeforeWindow: ready, idleCpuMs, timing });
    expectStopped(child);
    expectHome(outputDir, false);
    expect(readCpu).toHaveBeenCalledTimes(ready ? 2 : 0);
    if (!ready) {
      expect(sleep).not.toHaveBeenCalled();
    }
    const collected = findings({
      options,
      watchBuildReason: result.watchBuildReason,
      watchResult: result,
      watchTriggeredBuild: result.watchTriggeredBuild,
    });
    expect(collected).toMatchObject({ failures: [failure], warnings: [] });
    expect(collected.limitViolations).toEqual(
      idleCpuMs !== null && idleCpuMs > options.cpuFailMs
        ? [
            {
              file: "scripts/check-gateway-watch-regression.mts",
              title: "Gateway watch CPU budget",
              message: "gateway:watch used 9000ms CPU in 10000ms window, above threshold 8000ms",
            },
          ]
        : [],
    );
  },
);

it.each([
  [false, 1, "gateway:watch exited before ready (code 1, signal null)"],
  [true, 0, "gateway:watch exited before the idle CPU window completed (code 0, signal null)"],
] as const)("reports premature exit with ready=%s", (ready, code, failure) => {
  const result = findings({
    watchResult: {
      exit: { code, signal: null },
      exitedBeforeReady: !ready,
      exitedBeforeStop: ready,
      readyBeforeWindow: ready,
    },
  });
  expect(result.failures).toContain(failure);
  if (!ready) {
    expect(result.failures).not.toContain(
      "gateway:watch did not report ready before the idle CPU window",
    );
  }
  expect(result.warnings).toEqual([]);
});

it("reports duplicate dist-runtime regression only for dist-runtime growth failures", () => {
  const failures = [
    "gateway:watch did not report ready before the idle CPU window",
    "dist-runtime file growth 201 exceeded max 200",
    "dist-runtime apparent byte growth 2097153 exceeded max 2097152",
  ];
  expect(failures.map((failure) => shouldReportDuplicateDistRuntimeRegression([failure]))).toEqual([
    false,
    true,
    true,
  ]);
});

it.each([
  [true, "config_newer", true],
  [false, "config_newer", false],
  [true, "source_mtime_newer", false],
] as const)("refreshes restored stamps: skip=%s reason=%s", (skipBuild, reason, expected) => {
  expect(
    shouldRefreshBuildStampForRestoredArtifacts({
      skipBuild,
      buildRequirement: { shouldBuild: true, reason },
    }),
  ).toBe(expected);
});

it("refreshes runtime postbuild stamps after build stamps", () => {
  const rootDir = tempDirs.make("openclaw-gateway-watch-stamps-");
  fs.mkdirSync(path.join(rootDir, ".git"), { recursive: true });
  writeBuildAndRuntimePostBuildStamps({ cwd: rootDir });

  const buildStampPath = path.join(rootDir, "dist", BUILD_STAMP_FILE);
  const runtimeStampPath = path.join(rootDir, "dist", RUNTIME_POSTBUILD_STAMP_FILE);
  expect(fs.statSync(runtimeStampPath).mtimeMs).toBeGreaterThanOrEqual(
    fs.statSync(buildStampPath).mtimeMs,
  );
});

it("retains restored stamp provenance", () => {
  const rootDir = tempDirs.make("openclaw-watch-restored-stamps-");
  fs.mkdirSync(path.join(rootDir, "dist"));
  const contents = JSON.stringify({ head: "producer-head", inputsClean: false });
  for (const name of [BUILD_STAMP_FILE, RUNTIME_POSTBUILD_STAMP_FILE]) {
    const filename = path.join(rootDir, "dist", name);
    fs.writeFileSync(filename, contents);
    fs.utimesSync(filename, 1, 1);
  }
  refreshLocalBuildStampTimes({ cwd: rootDir, now: () => 10_000 });
  for (const name of [BUILD_STAMP_FILE, RUNTIME_POSTBUILD_STAMP_FILE]) {
    const filename = path.join(rootDir, "dist", name);
    expect(fs.readFileSync(filename, "utf8")).toBe(contents);
    expect(fs.statSync(filename).mtimeMs).toBe(10_000);
  }
});

it.skipIf(process.platform === "win32")(
  "rejects unconfirmed cleanup and retains HOME after a valid idle measurement",
  { timeout: 2_000 },
  async () => {
    const outputDir = tempDirs.make("openclaw-gateway-watch-unjoined-");
    const owner = createVitestResourceOwner(outputDir);
    for (const variable of ["TMPDIR", "TMP", "TEMP"]) {
      vi.stubEnv(variable, outputDir);
    }
    const { child, finish, onSignal } = createWatchChildFixture(outputDir);
    onSignal.mockImplementation(() => {});
    const readCpu = vi.fn(() => 50_000);
    const completion = runWatch(
      outputDir,
      { readyTimeoutMs: 500, sigkillExitGraceMs: 25, windowMs: 1 },
      { readProcessTreeCpuMs: readCpu },
    );
    const rescue = setTimeout(() => finish(), 1_000);
    try {
      await expect(completion).rejects.toMatchObject({
        code: "EPROCESSGROUP_CLEANUP_FAILED",
        processTreeState: "live",
      });

      expect(readCpu).toHaveBeenCalledTimes(2);
      expect(child).toMatchObject({ exitCode: null, signalCode: null });
      expectHome(outputDir, true);
      expect(() => owner.assertReleased()).toThrow("Unreleased Vitest resource claim");
    } finally {
      clearTimeout(rescue);
      finish();
      await completion.catch(() => {});
    }
  },
);

it("joins the watch command before propagating a measurement error", async () => {
  const { child, finish, outputDir } = createWatchChildFixture();
  const measurementError = new Error("fixture CPU probe failed");
  const completion = runWatch(
    outputDir,
    { sigkillExitGraceMs: 100 },
    {
      waitForGatewayReady: async () => true,
      sleep: () => Promise.resolve(),
      readProcessTreeCpuMs: () => {
        throw measurementError;
      },
    },
  );
  try {
    await expect(completion).rejects.toBe(measurementError);
    expectStopped(child);
    expectHome(outputDir, false);
  } finally {
    finish();
    await completion.catch(() => {});
  }
});

it(
  "joins readiness after managed failure and a producer failure without child exit",
  { timeout: 2_000 },
  async () => {
    const outputDir = tempDirs.make("openclaw-gateway-watch-managed-failure-");
    for (const variable of ["TMPDIR", "TMP", "TEMP"]) {
      vi.stubEnv(variable, outputDir);
    }
    const { child, finish } = createWatchChildFixture(outputDir);
    const cleanupError = Object.assign(new Error("fixture managed cleanup failed"), {
      code: "EPROCESSGROUP_CLEANUP_FAILED",
      processTreeState: "live",
    });
    const producerError = Object.assign(new Error("fixture readiness producer failed"), {
      name: "AbortError",
      code: "ABORT_ERR",
    });
    const { promise: phaseStarted, resolve: startPhase } = Promise.withResolvers<void>();
    vi.mocked(runManagedCommand).mockImplementationOnce(async ({ onReady }) => {
      fs.writeFileSync(path.join(outputDir, "watch.pid"), "1234\n");
      onReady?.(child);
      await phaseStarted;
      throw cleanupError;
    });
    const rescueController = new AbortController();
    let phaseSignal: AbortSignal | undefined;
    let waitSignal: AbortSignal | undefined;
    let pendingWait: Promise<boolean> | undefined;
    const { sleep, expectSettled } = observedSleep(() => {}, 25);
    const completion = runWatch(
      outputDir,
      { sigkillExitGraceMs: 25, windowMs: 1 },
      {
        waitForGatewayReady: (_readText, timeoutMs, signal) => {
          phaseSignal = signal;
          waitSignal = AbortSignal.any([signal, rescueController.signal]);
          startPhase();
          pendingWait = sleep(timeoutMs, waitSignal).then(
            () => false,
            (error: unknown) => {
              if (signal?.aborted) {
                throw producerError;
              }
              throw error;
            },
          );
          return pendingWait;
        },
      },
    );
    const rescue = setTimeout(() => rescueController.abort(), 1_000);
    try {
      const error: unknown = await completion.catch((caughtError: unknown) => caughtError);
      expect(error).toBeInstanceOf(AggregateError);
      if (error instanceof AggregateError) {
        expect(error.errors).toHaveLength(2);
        expect(error.errors).toEqual(expect.arrayContaining([cleanupError, producerError]));
      }
      expect(phaseSignal?.aborted).toBe(true);
      expectSettled();
      expect(child).toMatchObject({ exitCode: null, signalCode: null });
      expectHome(outputDir, true);
    } finally {
      clearTimeout(rescue);
      rescueController.abort();
      finish();
      await completion.catch(() => {});
      await pendingWait?.catch((error: unknown) => {
        if (
          error === producerError ||
          (error instanceof Error && "cause" in error && error.cause === waitSignal?.reason)
        ) {
          return;
        }
        throw error;
      });
    }
  },
);

it("removes the isolated watch home after spawn failures", async () => {
  const outputDir = tempDirs.make("openclaw-gateway-watch-output-");
  const child = new WatchChildProcess();
  const { sleep, expectSettled } = observedSleep();
  const waitForGatewayReady = vi.fn(async () => false);
  const spawnChild = vi.mocked(spawn).mockImplementationOnce(() => {
    queueMicrotask(() => {
      child.emit("error", new Error("spawn failed"));
      child.stdout.destroy();
      child.stderr.destroy();
      child.emit("close", -1, null);
    });
    return child;
  });

  try {
    const result = await runWatch(
      outputDir,
      { readyTimeoutMs: 0, windowMs: 0 },
      { sleep, waitForGatewayReady },
    );

    expect(result.spawnError).toBe("spawn failed");
    expectHome(outputDir, false);
    expect(spawnChild.mock.calls[0]?.[2]?.env?.OPENCLAW_RUNTIME_POSTBUILD_STATIC_ASSETS).toBe("0");
    expect(waitForGatewayReady).not.toHaveBeenCalled();
    expectSettled();
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
  }
});

it("releases default readiness timers so an early-exit observer finishes naturally", () => {
  const outputDir = tempDirs.make("openclaw-gateway-watch-readiness-exit-");
  const ownerUrl = resolveRuntimeWorkerUrl(toolingMtsEntrypoints.gatewayWatch);
  const nodeExecutable = resolveTestNodeExecPath();
  const result = spawnSync(
    nodeExecutable,
    [
      ...resolveRuntimeWorkerArgv(ownerUrl, nodeExecutable).slice(0, -1),
      "--input-type=module",
      "-e",
      `
import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const outputDir = ${JSON.stringify(outputDir)};
const originalSpawn = cp.spawn;
cp.spawn = (command, args, options) => {
  if (!options?.env?.OPENCLAW_WATCH_PID_FILE) return originalSpawn(command, args, options);
  const child = originalSpawn(process.execPath, ["-e",
    'console.error("fixture watch exited before ready"); process.exitCode = 1;',
  ], options);
  fs.writeFileSync(options.env.OPENCLAW_WATCH_PID_FILE, String(child.pid) + "\\n");
  return child;
};
syncBuiltinESMExports();
const { runTimedWatch } = await import(${JSON.stringify(ownerUrl.href)});
const result = await runTimedWatch({
  readySettleMs: 0, readyTimeoutMs: 30_000, sigkillGraceMs: 1,
  sigkillExitGraceMs: 100, windowMs: 10_000,
}, outputDir, { allocateLoopbackPort: async () => 19042 });
assert.deepEqual(result.exit, { code: 1, signal: null });
assert.equal(result.exitedBeforeReady, true);
assert.equal(result.exitedBeforeStop, true);
assert.equal(result.readyBeforeWindow, false);
assert.equal(result.spawnError, null);
console.log("readiness observer settled");
`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: outputDir, TMP: outputDir, TEMP: outputDir },
      timeout: 5_000,
      killSignal: "SIGKILL",
    },
  );
  expect(result.stdout, result.stderr).toContain("readiness observer settled");
  expect(result.error, result.stderr).toBeUndefined();
  expect(result, result.stderr).toMatchObject({ signal: null, status: 0 });
});

it.each([
  { phase: "startup", readySettleMs: 0 },
  { phase: "settle", readySettleMs: 250 },
  { phase: "idle", readySettleMs: 0 },
])("records watch exit during $phase and joins its observers", async ({ phase, readySettleMs }) => {
  const { child, finish, onSignal, spawnChild, outputDir } = createWatchChildFixture();
  const startup = phase === "startup";
  const { sleep, expectSettled } = observedSleep(() => {
    if (!startup) {
      queueMicrotask(() => finish());
    }
  });
  const readProcessTreeCpuMs = phase === "idle" ? vi.fn(() => 12) : undefined;
  const waitForGatewayReady = vi.fn(
    (_readText: () => string, timeoutMs: number, signal: AbortSignal) =>
      startup ? delay(timeoutMs, false, { signal }) : Promise.resolve(true),
  );
  if (startup) {
    spawnChild.mockReset().mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stderr.write("gateway startup failed\n");
        finish(1);
      });
      return child;
    });
  }

  try {
    const result = await runWatch(
      outputDir,
      { readySettleMs, windowMs: startup ? 10_000 : 250 },
      {
        ...(readProcessTreeCpuMs ? { readProcessTreeCpuMs } : {}),
        sleep,
        waitForGatewayReady,
      },
    );

    expectExit(result, startup ? 1 : 0, !startup);
    if (startup) {
      expect(result.spawnError).toBeNull();
      expect(fs.readFileSync(result.stderrPath, "utf8")).toContain("gateway startup failed");
      expect(waitForGatewayReady).not.toHaveBeenCalled();
    } else {
      expect(result.idleCpuMs).toBeNull();
    }
    if (readProcessTreeCpuMs) {
      expect(readProcessTreeCpuMs).toHaveBeenCalledOnce();
    }
    expect(onSignal).not.toHaveBeenCalled();
    expectSettled();
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
  }
});
