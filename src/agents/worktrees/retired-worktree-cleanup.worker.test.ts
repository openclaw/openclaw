import { spawn } from "node:child_process";
import { once } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import timers from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import {
  checkoutIdentity,
  RETIRED_CHECKOUT_NESTED,
  RETIRED_CHECKOUT_COMPLETE_WITH_PRESSURE,
  RETIRED_CHECKOUT_IN_USE,
  RETIRED_CHECKOUT_PRESSURE,
  RETIRED_CHECKOUT_YIELD,
} from "./retired-worktree-cleanup-contract.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

it.each([
  ["btrfs", "7:0", 41, [132, 132, 132, 4]],
  ["btrfs", "7:0", 38, [132, 132, 132, 4]],
  ["ext4", "7:0", 41, [132, 4]],
  ["btrfs", "7:1", 41, [132, 4]],
])("paces %s %s reservations at %i GiB", async (type, device, peak, expected) => {
  vi.resetModules();
  const root = directories.make("retired-reservation-");
  const retired = path.join(root, "retired");
  const volume = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const sysfs = path.join(root, "sys/fs/btrfs", volume);
  await fs.mkdir(retired);
  await fs.mkdir(path.join(sysfs, "devices/loop0"), { recursive: true });
  await fs.mkdir(path.join(sysfs, "allocation/metadata"), { recursive: true });
  await fs.writeFile(path.join(sysfs, "devices/loop0/dev"), `${device}\n`);
  const counter = path.join(sysfs, "allocation/metadata/bytes_may_use");
  await fs.writeFile(counter, "0\n");
  if (peak === 38) {
    await fs.writeFile(path.join(path.dirname(counter), "total_bytes"), String(100 * 1024 ** 3));
    await fs.writeFile(path.join(path.dirname(counter), "bytes_used"), String(66 * 1024 ** 3));
  }
  for (let index = 0; index < 260; index++) {
    await fs.writeFile(path.join(retired, String(index)), "x");
  }
  const open = fs.open.bind(fs);
  const readFile = fs.readFile.bind(fs);
  const readdir = fs.readdir.bind(fs);
  const stat = fs.stat.bind(fs);
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.spyOn(fs, "open").mockImplementation((target, flags, mode) =>
    open(
      String(target).startsWith("/sys/") || String(target).startsWith("/proc/")
        ? path.join(root, String(target))
        : target,
      flags,
      mode,
    ),
  );
  vi.spyOn(fs, "readFile").mockImplementation((target, options) => {
    if (typeof target === "string" && target.startsWith("/proc/self/fdinfo/")) {
      return Promise.resolve("mnt_id:\t123\n");
    }
    if (target === "/proc/self/mountinfo") {
      return Promise.resolve(`123 1 0:42 / / rw - ${type} /dev/loop0 rw\n`);
    }
    return readFile(target, options);
  });
  vi.spyOn(fs, "readdir").mockImplementation((target, options) =>
    readdir(String(target).startsWith("/sys/") ? path.join(root, String(target)) : target, options),
  );
  vi.spyOn(fs, "stat").mockImplementation(async (target, options) => {
    if (target === "/dev/loop0") {
      return Object.assign(await stat(retired, { bigint: true }), { rdev: 1792n });
    }
    return stat(target, options);
  });
  const remaining: number[] = [];
  const values = [peak, 30, 19, 0];
  vi.spyOn(timers, "setTimeout").mockImplementation(async () => {
    remaining.push(fsSync.readdirSync(retired).length);
    await fs.writeFile(counter, String((values.shift() ?? 0) * 1024 ** 3));
  });
  const argv = process.argv;
  const exitCode = process.exitCode;
  syncBuiltinESMExports();
  process.argv = [argv[0]!, argv[1]!, retired];
  try {
    for (let pass = 0; pass < 5; pass++) {
      vi.resetModules();
      const processUse = await import("./retired-worktree-process-use.js");
      vi.spyOn(processUse, "inspectIdleRetiredCheckout").mockResolvedValue(undefined);
      process.exitCode = undefined;
      await import("./retired-worktree-cleanup.worker.js");
      if (process.exitCode !== RETIRED_CHECKOUT_PRESSURE) {
        break;
      }
      process.argv[3] = "resume";
      await timers.setTimeout(30_000);
    }
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
  }
  expect(remaining).toEqual(expected);
  expect(fsSync.existsSync(retired)).toBe(false);
});

it.each([
  { phase: "process inspection", healthyProbes: 1, remaining: 260 },
  { phase: "first unlink burst", healthyProbes: 2, remaining: 132 },
])("yields the pass when pressure begins during $phase", async ({ healthyProbes, remaining }) => {
  vi.resetModules();
  const root = directories.make("retired-worktree-batches-");
  const retired = path.join(root, "retired");
  await fs.mkdir(retired);
  for (let index = 0; index < 260; index++) {
    await fs.writeFile(path.join(retired, String(index)), "x");
  }
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const processUse = await import("./retired-worktree-process-use.js");
  vi.spyOn(processUse, "inspectIdleRetiredCheckout").mockResolvedValue(undefined);
  const probe = vi.fn().mockResolvedValue(true);
  for (let read = 0; read < healthyProbes; read++) {
    probe.mockResolvedValueOnce(false);
  }
  const probeModule = await import("../../infra/host-io-pressure.js");
  vi.spyOn(probeModule, "createHostIoPressureProbe").mockReturnValue(probe);
  vi.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
  const argv = process.argv;
  const exitCode = process.exitCode;
  syncBuiltinESMExports();
  process.argv = [argv[0]!, argv[1]!, retired];
  try {
    await import("./retired-worktree-cleanup.worker.js");
    expect(process.exitCode).toBe(RETIRED_CHECKOUT_PRESSURE);
    expect(fsSync.readdirSync(retired)).toHaveLength(remaining);
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
  }
});

it.skipIf(process.platform === "win32")(
  "finishes a verified subvolume deletion under sustained I/O pressure",
  async () => {
    vi.resetModules();
    const root = await fs.realpath(directories.make("retired-subvolume-pressure-"));
    const retired = path.join(root, "retired");
    await fs.mkdir(retired);
    await fs.writeFile(path.join(root, "btrfs"), '#!/bin/sh\nrmdir "$4"\n', { mode: 0o755 });
    const lstat = fsSync.lstatSync;
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const stat = lstat(...args);
      return stat && args[0] === retired ? Object.assign(stat, { ino: 256 }) : stat;
    });
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const processUse = await import("./retired-worktree-process-use.js");
    vi.spyOn(processUse, "inspectIdleRetiredCheckout").mockResolvedValue({
      path: retired,
      dev: (await fs.stat(retired)).dev,
    });
    const probeModule = await import("../../infra/host-io-pressure.js");
    vi.spyOn(probeModule, "createHostIoPressureProbe").mockReturnValue(async () => true);
    const argv = process.argv;
    const exitCode = process.exitCode;
    vi.stubEnv("PATH", `${root}${path.delimiter}${process.env.PATH}`);
    syncBuiltinESMExports();
    process.argv = [argv[0]!, argv[1]!, retired];
    try {
      await import("./retired-worktree-cleanup.worker.js");
      expect(process.exitCode).toBe(RETIRED_CHECKOUT_COMPLETE_WITH_PRESSURE);
      await expect(fs.lstat(retired)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
      vi.unstubAllEnvs();
    }
  },
);

it("paces large files separately and unlinks symlinks without visiting their targets", async () => {
  vi.resetModules();
  const root = directories.make("retired-worktree-bytes-");
  const retired = path.join(root, "retired");
  const outside = path.join(root, "preserved");
  await fs.mkdir(retired);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "keep"), "user data");
  await fs.symlink(outside, path.join(retired, "link"), "junction");
  for (const [name, size] of [
    ["a", 5],
    ["b", 5],
    ["large", 10],
  ] as const) {
    const file = await fs.open(path.join(retired, name), "w");
    await file.truncate(size * 1024 * 1024);
    await file.close();
  }
  const probeModule = await import("../../infra/host-io-pressure.js");
  vi.spyOn(probeModule, "createHostIoPressureProbe").mockReturnValue(async () => false);
  const batches: { entries: number; bytes: number }[] = [];
  let batch = { entries: 0, bytes: 0 };
  const unlink = fsSync.unlinkSync;
  const rmdir = fsSync.rmdirSync;
  vi.spyOn(fsSync, "unlinkSync").mockImplementation((target) => {
    const stat = fsSync.lstatSync(target);
    batch.entries++;
    batch.bytes += stat.isFile() ? stat.size : 0;
    unlink(target);
  });
  vi.spyOn(fsSync, "rmdirSync").mockImplementation((target) => {
    batch.entries++;
    rmdir(target);
  });
  vi.spyOn(timers, "setTimeout").mockImplementation(async () => {
    batches.push(batch);
    batch = { entries: 0, bytes: 0 };
  });
  syncBuiltinESMExports();
  const argv = process.argv;
  process.argv = [argv[0]!, argv[1]!, retired];
  try {
    await import("./retired-worktree-cleanup.worker.js");
  } finally {
    process.argv = argv;
  }
  batches.push(batch);
  expect(batches.length).toBeGreaterThanOrEqual(3);
  for (const observed of batches) {
    expect(observed.entries).toBeLessThanOrEqual(128);
    expect(observed.bytes <= 8 * 1024 * 1024 || observed.entries === 1).toBe(true);
  }
  expect(batches.reduce((sum, observed) => sum + observed.bytes, 0)).toBe(20 * 1024 * 1024);
  expect(await fs.readFile(path.join(outside, "keep"), "utf8")).toBe("user data");
  expect(fsSync.existsSync(retired)).toBe(false);
});

it("defers a late write so a later sweep can finish the retired directory", async () => {
  vi.resetModules();
  const retired = directories.make("retired-late-write-");
  const late = path.join(retired, "late");
  const marker = path.join(retired, ".git");
  await fs.writeFile(marker, "gitdir: missing\n");
  const rmdir = fsSync.rmdirSync;
  vi.spyOn(fsSync, "rmdirSync").mockImplementation((target) => {
    if (target === retired) {
      fsSync.writeFileSync(late, "new");
    }
    rmdir(target);
  });
  syncBuiltinESMExports();
  const argv = process.argv;
  const exitCode = process.exitCode;
  process.argv = [argv[0]!, argv[1]!, retired];
  try {
    await import("./retired-worktree-cleanup.worker.js");
    expect(process.exitCode).toBe(RETIRED_CHECKOUT_IN_USE);
    expect(await fs.readFile(late, "utf8")).toBe("new");
    expect(await fs.readFile(marker, "utf8")).toBe("gitdir: missing\n");
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
  }
});

it("removes only the retired checkout and completes when it is already absent", async () => {
  const root = directories.make("retired-worktree-cleanup-");
  const retired = path.join(root, ".openclaw-removing-test");
  const preserved = path.join(root, "active.txt");
  await fs.mkdir(path.join(retired, "nested"), { recursive: true });
  await fs.writeFile(path.join(retired, "nested", "file.txt"), "retired bytes");
  await fs.writeFile(preserved, "active bytes");
  const argv = [
    process.execPath,
    ...resolveRuntimeWorkerArgv(
      resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.retiredWorktreeCleanup),
    ),
    retired,
  ];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await runCommandWithTimeout(argv, { timeoutMs: 10_000 });
    expect(result).toMatchObject({ code: 0, termination: "exit" });
    await expect(fs.stat(retired)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(preserved, "utf8")).toBe("active bytes");
  }
});

it("removes owned read-only directories such as a Go module cache", async () => {
  const root = directories.make("retired-worktree-readonly-");
  const retired = path.join(root, ".openclaw-removing-test");
  const module = path.join(retired, "mod", "filippo.io", "age@v1.3.2");
  await fs.mkdir(module, { recursive: true });
  await fs.writeFile(path.join(module, ".gitattributes"), "* text=auto");
  await fs.chmod(path.join(module, ".gitattributes"), 0o444);
  await fs.chmod(module, 0o555);
  await fs.chmod(path.dirname(module), 0o500);
  const argv = [
    process.execPath,
    ...resolveRuntimeWorkerArgv(
      resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.retiredWorktreeCleanup),
    ),
    retired,
  ];
  const result = await runCommandWithTimeout(argv, { timeoutMs: 10_000 });
  expect(result).toMatchObject({ code: 0, termination: "exit" });
  await expect(fs.stat(retired)).rejects.toMatchObject({ code: "ENOENT" });
});

async function readWorkerFailure(...args: string[]) {
  const argv = process.argv;
  const exitCode = process.exitCode;
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  process.argv = [argv[0]!, argv[1]!, ...args];
  try {
    await import("./retired-worktree-cleanup.worker.js");
    expect(process.exitCode).toBe(1);
    return stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    stderr.mockRestore();
    process.argv = argv;
    process.exitCode = exitCode;
  }
}

it("keeps an orphan's Git link across a partial pass and rechecks nested repositories on resume", async () => {
  vi.resetModules();
  const checkout = directories.make("orphan-resume-");
  const marker = path.join(checkout, ".git");
  const identity = checkoutIdentity(await fs.lstat(checkout, { bigint: true }));
  await fs.writeFile(marker, "gitdir: missing\n");
  await fs.writeFile(path.join(checkout, "one"), "1");
  await fs.writeFile(path.join(checkout, "two"), "2");
  const unlink = fsSync.unlinkSync;
  let removed = false;
  const stop = vi.spyOn(fsSync, "unlinkSync").mockImplementation((target) => {
    if (removed) {
      throw new Error("interrupted pass");
    }
    unlink(target);
    removed = true;
  });
  syncBuiltinESMExports();
  expect(await readWorkerFailure(checkout, "remove", identity)).toContain("interrupted pass");
  stop.mockRestore();
  syncBuiltinESMExports();
  expect(await fs.readFile(marker, "utf8")).toBe("gitdir: missing\n");
  const nested = path.join(checkout, "project", ".git");
  await fs.mkdir(nested, { recursive: true });
  const resume = () =>
    runCommandWithTimeout(
      [
        process.execPath,
        ...resolveRuntimeWorkerArgv(
          resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.retiredWorktreeCleanup),
        ),
        checkout,
        "resume",
        identity,
      ],
      { timeoutMs: 10_000 },
    );
  expect((await resume()).code).toBe(RETIRED_CHECKOUT_NESTED);
  expect(await fs.readFile(marker, "utf8")).toBe("gitdir: missing\n");
  await fs.rmdir(nested);
  expect((await resume()).code).toBe(0);
  await expect(fs.lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
});

it("reports the cleanup failure on stderr without a source excerpt", async () => {
  vi.resetModules();
  expect(await readWorkerFailure()).toBe("Retired checkout path is required");
});

it("refuses permission repair after an ancestor is replaced by an outside symlink", async () => {
  vi.resetModules();
  const root = directories.make("retired-worktree-replacement-");
  const retired = path.join(root, "retired");
  const victim = path.join(retired, "victim");
  const outside = path.join(root, "outside");
  for (const directory of [victim, outside]) {
    fsSync.mkdirSync(directory, { recursive: true });
    for (let index = 0; index < 512; index++) {
      fsSync.writeFileSync(path.join(directory, `f${String(index).padStart(4, "0")}`), "x");
    }
  }
  const handle = fsSync.opendirSync(victim);
  let last = "";
  try {
    let entry;
    while ((entry = handle.readSync())) {
      last = entry.name;
    }
  } finally {
    handle.closeSync();
  }
  for (const directory of [victim, outside]) {
    const target = path.join(directory, last);
    fsSync.unlinkSync(target);
    fsSync.mkdirSync(target);
    fsSync.writeFileSync(path.join(target, "keep"), "outside data");
    fsSync.chmodSync(target, 0o555);
  }
  const probeModule = await import("../../infra/host-io-pressure.js");
  vi.spyOn(probeModule, "createHostIoPressureProbe").mockReturnValue(async () => false);
  let swapped = false;
  vi.spyOn(timers, "setTimeout").mockImplementation(async () => {
    if (!swapped) {
      fsSync.renameSync(victim, path.join(retired, "held"));
      fsSync.symlinkSync(outside, victim, "junction");
      swapped = true;
    }
  });
  syncBuiltinESMExports();
  try {
    expect(await readWorkerFailure(retired)).toMatch(/\S/);
    expect(swapped).toBe(true);
    expect(fsSync.statSync(path.join(outside, last)).mode & 0o777).toBe(0o555);
    expect(fsSync.readFileSync(path.join(outside, last, "keep"), "utf8")).toBe("outside data");
  } finally {
    for (const directory of [path.join(retired, "held", last), path.join(outside, last)]) {
      if (fsSync.existsSync(directory)) {
        fsSync.chmodSync(directory, 0o755);
      }
    }
  }
});

it("makes bounded deletion progress after a slow process scan", async () => {
  const root = directories.make("retired-worktree-passes-");
  const retired = path.join(root, "retired");
  await fs.mkdir(retired);
  for (let index = 0; index < 65; index++) {
    await fs.writeFile(path.join(retired, String(index)), "x");
  }
  let now = 0;
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const unlink = fsSync.unlinkSync;
  vi.spyOn(fsSync, "unlinkSync").mockImplementation((target) => {
    unlink(target);
    now += 1_000;
  });
  const argv = process.argv;
  const exitCode = process.exitCode;
  const remaining: number[] = [];
  syncBuiltinESMExports();
  process.argv = [argv[0]!, argv[1]!, retired];
  try {
    for (let pass = 0; pass < 3; pass++) {
      vi.resetModules();
      const processUse = await import("./retired-worktree-process-use.js");
      vi.spyOn(processUse, "inspectIdleRetiredCheckout").mockImplementation(async () => {
        now += 30_000;
        return undefined;
      });
      const probeModule = await import("../../infra/host-io-pressure.js");
      vi.spyOn(probeModule, "createHostIoPressureProbe").mockReturnValue(async () => false);
      process.exitCode = undefined;
      await import("./retired-worktree-cleanup.worker.js");
      remaining.push(fsSync.existsSync(retired) ? fsSync.readdirSync(retired).length : 0);
      expect(process.exitCode).toBe(pass < 2 ? RETIRED_CHECKOUT_YIELD : undefined);
    }
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
  }
  expect(remaining).toEqual([35, 5, 0]);
});

it.each([
  { outcome: "drains healthy time slices without a cooldown", completeWithPressure: false },
  {
    outcome: "cools down after a completed pressured deletion without retrying",
    completeWithPressure: true,
  },
])("$outcome", async ({ completeWithPressure }) => {
  vi.resetModules();
  const root = directories.make("retired-worktree-queued-");
  const retired = ["first", "second", "third"].map((name) => path.join(root, name));
  for (const directory of retired) {
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "retired-file"), "retired");
  }
  const runner = await import("../../process/exec-runner.js");
  const run = runner.runCommandWithTimeout;
  const started = new Set<string>();
  const resumed = new Set<string>();
  const cooldown = vi.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
  syncBuiltinESMExports();
  vi.spyOn(runner, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
    const resuming = argv.at(-1) === "resume";
    const directory = argv.at(resuming ? -2 : -1)!;
    if (resuming) {
      resumed.add(directory);
    }
    if (retired.includes(directory) && !started.has(directory)) {
      started.add(directory);
      if (completeWithPressure) {
        const result = await run(argv, options);
        return {
          ...result,
          code: result.code === 0 ? RETIRED_CHECKOUT_COMPLETE_WITH_PRESSURE : result.code,
        };
      }
      return {
        code: RETIRED_CHECKOUT_YIELD,
        termination: "exit",
        signal: null,
        killed: false,
        stdout: "",
        stderr: "",
      };
    }
    return await run(argv, options);
  });
  const { deleteRetiredCheckout } = await import("./removal-git.js");
  await Promise.all(retired.map((directory) => deleteRetiredCheckout(directory)));
  expect(await fs.readdir(root)).toEqual([]);
  expect(started.size).toBe(retired.length);
  expect(resumed).toEqual(new Set(completeWithPressure ? [] : retired));
  expect(cooldown.mock.calls.filter(([delay]) => delay === 8_000)).toHaveLength(
    completeWithPressure ? retired.length : 0,
  );
});

it("checks deletion admission again before resuming a yielded worker", async () => {
  vi.resetModules();
  const retired = directories.make("retired-worktree-pass-admission-");
  const closed = new Error("deletion admission closed");
  let admitted = true;
  const runner = await import("../../process/exec-runner.js");
  const run = vi.spyOn(runner, "runCommandWithTimeout").mockImplementation(async () => {
    admitted = false;
    return {
      code: RETIRED_CHECKOUT_YIELD,
      termination: "exit",
      signal: null,
      killed: false,
      stdout: "",
      stderr: "",
    };
  });
  const { deleteRetiredCheckout, isRetiredCheckoutDeletionPending } =
    await import("./removal-git.js");
  await expect(
    deleteRetiredCheckout(retired, {
      beforePass: () => {
        if (!admitted) {
          throw closed;
        }
      },
    }),
  ).rejects.toBe(closed);
  expect(run).toHaveBeenCalledTimes(1);
  expect((await fs.stat(retired)).isDirectory()).toBe(true);
  expect(isRetiredCheckoutDeletionPending(retired)).toBe(false);
});

it.skipIf(process.platform !== "linux")(
  "preserves a retired checkout in use as a process cwd",
  async () => {
    const root = directories.make("retired-worktree-live-");
    const retired = path.join(root, "retired");
    const cwd = path.join(retired, "child");
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(retired, ".git"), "marker");
    await fs.writeFile(path.join(cwd, "data"), "retired");
    const holder = spawn(
      process.execPath,
      ["-e", "process.stdout.write('ready');setInterval(() => {}, 60_000)"],
      {
        cwd,
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const exited = once(holder, "exit");
    const { deleteRetiredCheckout } = await import("./removal-git.js");
    try {
      await once(holder.stdout, "data");
      await expect(deleteRetiredCheckout(retired)).rejects.toThrow("A local process is using");
      const result = await runCommandWithTimeout(
        [
          process.execPath,
          ...resolveRuntimeWorkerArgv(
            resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.retiredWorktreeCleanup),
          ),
          retired,
        ],
        { timeoutMs: 10_000 },
      );
      expect(result.code).toBe(RETIRED_CHECKOUT_IN_USE);
      expect(await fs.readFile(path.join(retired, ".git"), "utf8")).toBe("marker");
      expect(await fs.readFile(path.join(cwd, "data"), "utf8")).toBe("retired");
    } finally {
      holder.kill();
      await exited;
    }
    await deleteRetiredCheckout(retired);
    expect(await fs.readdir(root)).toEqual([]);
  },
);

it("lets a second checkout delete while a new retirement waits to retry pressure", async () => {
  vi.resetModules();
  const root = directories.make("retired-worktree-pressure-queue-");
  const paused = path.join(root, "paused");
  const next = path.join(root, "next");
  await Promise.all([fs.mkdir(paused), fs.mkdir(next)]);
  const pausedRetry = createDeferred();
  const canRetry = createDeferred();
  vi.spyOn(timers, "setTimeout").mockImplementation(async (delay) => {
    if (delay === 30_000) {
      pausedRetry.resolve();
      await canRetry.promise;
    }
  });
  syncBuiltinESMExports();
  const runner = await import("../../process/exec-runner.js");
  const run = runner.runCommandWithTimeout;
  vi.spyOn(runner, "runCommandWithTimeout").mockImplementation(run).mockResolvedValueOnce({
    code: RETIRED_CHECKOUT_PRESSURE,
    termination: "exit",
    signal: null,
    killed: false,
    stdout: "",
    stderr: "",
  });
  const { deleteRetiredCheckout } = await import("./removal-git.js");
  const first = deleteRetiredCheckout(paused, { onQueued: () => {} });
  try {
    await pausedRetry.promise;
    await deleteRetiredCheckout(next);
    expect(await fs.readdir(root)).toEqual(["paused"]);
  } finally {
    canRetry.resolve();
    await first;
  }
  expect(await fs.readdir(root)).toEqual([]);
});

it("preserves the Git marker and reports a failed cleanup preflight as an error", async () => {
  const retired = directories.make("retired-worktree-preflight-failure-");
  const marker = path.join(retired, ".git");
  await fs.writeFile(marker, "marker");
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const runner = await import("../../process/exec-runner.js");
  vi.spyOn(runner, "runCommandWithTimeout").mockResolvedValue({
    code: 1,
    termination: "exit",
    signal: null,
    killed: false,
    stdout: "",
    stderr: "Cannot read the process mount table",
  });
  const { deleteRetiredCheckout } = await import("./removal-git.js");
  await expect(deleteRetiredCheckout(retired)).rejects.toMatchObject({
    constructor: Error,
    message: "Cannot read the process mount table",
  });
  expect(await fs.readFile(marker, "utf8")).toBe("marker");
});

it("reports the on-disk backlog for both retirement names without following symlinks", async () => {
  const root = directories.make("retired-worktree-backlog-");
  const repository = path.join(root, "repository");
  const old = path.join(repository, ".openclaw-removing-01234567-89ab-4def-8abc-0123456789ab");
  const current = path.join(
    repository,
    ".openclaw-removing-checkout-id.01234567-89ab-4def-8abc-0123456789ab",
  );
  const recovery = path.join(repository, ".openclaw-retiring-01234567-89ab-4def-8abc-0123456789ab");
  for (const directory of [old, current, recovery]) {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "data"), "1234");
  }
  await fs.symlink(recovery, path.join(current, "symlink"), "junction");
  const { readRetiredCheckoutBacklog } = await import("./removal-git.js");
  await expect(readRetiredCheckoutBacklog(root)).resolves.toEqual({
    directories: 2,
    directoriesComplete: true,
    bytes: 8,
    bytesComplete: true,
  });
  expect(await fs.readdir(repository)).toHaveLength(3);
});

it("keeps observed backlog totals when a repository directory is unreadable", async () => {
  const root = directories.make("retired-worktree-partial-backlog-");
  const unreadable = path.join(root, "unreadable");
  const retired = path.join(
    root,
    "readable",
    ".openclaw-removing-01234567-89ab-4def-8abc-0123456789ab",
  );
  await fs.mkdir(unreadable);
  await fs.mkdir(retired, { recursive: true });
  await fs.writeFile(path.join(retired, "data"), "1234");
  const opendir = fsSync.opendirSync;
  vi.spyOn(fsSync, "opendirSync").mockImplementation((directory, options) => {
    if (directory === unreadable) {
      throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
    }
    return opendir(directory, options);
  });
  const { scanRetiredCheckoutBacklog } = await import("./retired-worktree-backlog.js");
  expect(scanRetiredCheckoutBacklog(root)).toEqual({
    directories: 1,
    directoriesComplete: false,
    bytes: 4,
    bytesComplete: false,
  });
});

it("reports the count accumulated before the directory census reaches its budget", async () => {
  const root = directories.make("retired-worktree-bounded-backlog-");
  const repository = path.join(root, "repository");
  const retired = path.join(repository, ".openclaw-removing-01234567-89ab-4def-8abc-0123456789ab");
  await fs.mkdir(retired, { recursive: true });
  await fs.writeFile(path.join(retired, "data"), "1234");
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const opendir = fsSync.opendirSync;
  vi.spyOn(fsSync, "opendirSync").mockImplementation((directory, options) => {
    const handle = opendir(directory, options);
    if (directory === repository) {
      const read = handle.readSync.bind(handle);
      vi.spyOn(handle, "readSync").mockImplementationOnce(() => {
        const entry = read();
        now.mockReturnValue(500);
        return entry;
      });
    }
    return handle;
  });
  const { scanRetiredCheckoutBacklog } = await import("./retired-worktree-backlog.js");
  expect(scanRetiredCheckoutBacklog(root)).toEqual({
    directories: 1,
    directoriesComplete: false,
    bytes: 4,
    bytesComplete: false,
  });
});

it("counts a retired checkout's readable files after a file scan error", async () => {
  const root = directories.make("retired-worktree-partial-bytes-");
  const retired = path.join(
    root,
    "repository",
    ".openclaw-removing-01234567-89ab-4def-8abc-0123456789ab",
  );
  await fs.mkdir(retired, { recursive: true });
  await fs.writeFile(path.join(retired, "first"), "1234");
  await fs.writeFile(path.join(retired, "second"), "5678");
  const lstat = fsSync.lstatSync;
  let denied = false;
  vi.spyOn(fsSync, "lstatSync").mockImplementation((target, options) => {
    if (!denied && typeof target === "string" && path.dirname(target) === retired) {
      denied = true;
      throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
    }
    return lstat(target, options);
  });
  const { scanRetiredCheckoutBacklog } = await import("./retired-worktree-backlog.js");
  expect(scanRetiredCheckoutBacklog(root)).toEqual({
    directories: 1,
    directoriesComplete: true,
    bytes: 4,
    bytesComplete: false,
  });
});
