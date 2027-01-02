#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
  accessSync,
  appendFileSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, devNull } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { acquireLinuxChildSubreaper } from "../../src/process/supervisor/linux-child-subreaper.ts";
import { resolveFixturePath } from "./fixture-path.mts";
import { createMeasurementOutput, measurementFailed } from "./sandbox-podman-measure.mjs";

const program = "sandbox-template-git-refresh-measure";
const usageText = `Usage: bun --no-install scripts/perf/sandbox-template-git-refresh-measure.mjs
  --fixture <synthetic repository> --root <empty scratch dir> --output <new results dir>
  [--lock-change] [--database-gib <whole GiB>]

Run only inside a disposable Linux container with the read-only synthetic fixture.
Compile sandbox-template-git-checkout.c beside this file before running.`;
const observer = join(import.meta.dirname, "sandbox-template-git-checkout");
const text = (file) => readFileSync(file, "utf8").trim();
const encode = (row, space) =>
  JSON.stringify(
    row,
    (_, value) => (typeof value === "bigint" ? JSON.rawJSON(String(value)) : value),
    space,
  );
const tracked = "src/group-100/file-10000.txt";
const dependency = "synthetic retained dependency\n";

function parseOptions() {
  const { values } = parseArgs({
    options: {
      fixture: { type: "string" },
      root: { type: "string" },
      output: { type: "string" },
      "lock-change": { type: "boolean" },
      "database-gib": { type: "string", default: "0" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usageText);
    return null;
  }
  assert(process.platform === "linux", "Git refresh measurement needs Linux with Btrfs");
  assert(values.fixture && values.root && values.output, usageText);
  const resolve = (value) =>
    resolveFixturePath(isAbsolute(value) ? value : process.cwd() + sep + value);
  const fixture = resolve(values.fixture),
    root = resolve(values.root),
    output = resolve(values.output);
  const gib = Number(values["database-gib"].replaceAll("_", ""));
  assert(
    /^\+?\d+(?:_\d+)*$/u.test(values["database-gib"]) &&
      Number.isSafeInteger((6 + 2 * gib) * 2 ** 30),
    "Expected a non-negative whole number of GiB",
  );
  assert(
    statSync(join(fixture, ".git"), { throwIfNoEntry: false })?.isDirectory(),
    "Use the generated synthetic fixture",
  );
  for (const path of [root, output]) {
    const rel = relative(fixture, path);
    assert(
      rel === ".." || rel.startsWith(".." + sep),
      "Keep the scratch and output paths outside the fixture",
    );
  }
  assert(!existsSync(root) || !readdirSync(root).length, "Use an empty root");
  assert(root !== output && !existsSync(output), "Use a new output directory");
  accessSync(observer, constants.X_OK);
  return { fixture, root, output, lockChange: Boolean(values["lock-change"]), gib };
}

function identity(directory) {
  const file = statSync(join(directory, tracked), { bigint: true });
  return Object.fromEntries(
    ["dev", "ino", "ctimeNs", "mtimeNs", "size"].map((key) => [key, file[key]]),
  );
}

function writeReport(output, report) {
  const json = encode(report, 2);
  writeFileSync(join(output, "results.json"), json + "\n", { flag: "wx" });
}

const databaseRows = 5000;

function populateDatabase({ file, gib, cancelled }) {
  const db = new Database(file);
  try {
    db.exec("CREATE TABLE sessions (id INTEGER PRIMARY KEY, payload BLOB)");
    const insert = db.query("INSERT INTO sessions VALUES (?, zeroblob(?))");
    const size = Math.floor((gib * 2 ** 30) / databaseRows);
    db.transaction(() => {
      for (let i = 0; i < databaseRows; i++) {
        insert.run(i, size);
        if (Atomics.load(cancelled, 0)) throw new Error("Database load cancelled");
      }
    })();
  } finally {
    db.close(true);
  }
}

async function createDatabase(file, gib, signal) {
  signal.throwIfAborted();
  // Bun commits a transaction when its callback returns, even for a pending
  // Promise. Keep all inserts synchronous while the main thread handles signals.
  const cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(new URL(import.meta.url), { workerData: { file, gib, cancelled } });
  const cancel = () => Atomics.store(cancelled, 0, 1);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // Wait for rollback and close before the caller can unmount the filesystem.
    let failure;
    worker.once("error", (error) => {
      failure = error;
    });
    const code = await new Promise((resolve) => {
      worker.once("exit", resolve);
    });
    // SQLite may already be committing when cancellation reaches the worker.
    // Once it closes, discard the unaccepted load before unmounting the image.
    if (signal.aborted) rmSync(file, { force: true });
    signal.throwIfAborted();
    if (failure) throw failure;
    assert.equal(code, 0, "Database worker failed");
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  const stats = statSync(file);
  return { rows: databaseRows, bytes: stats.size, allocatedBytes: stats.blocks * 512 };
}

function variants(lockChange) {
  const sizes = lockChange
    ? [["lock", "lock"]]
    : [
        ["small", "one"],
        ["large", "two"],
      ];
  const arms = [];
  for (const control of [1, 2]) {
    for (const [size, tag] of sizes) {
      arms.push({ arm: size + "-control" + control + "-baseline", tag, candidate: false });
    }
  }
  for (let pair = 1; pair <= 5; pair++) {
    for (const [size, tag] of sizes) {
      for (const candidate of pair % 2 ? [false, true] : [true, false]) {
        arms.push({
          arm: size + "-pair" + pair + (candidate ? "-candidate" : "-baseline"),
          tag,
          candidate,
        });
      }
    }
  }
  return arms;
}

function traceRefresh(output, arm) {
  const scans = [];
  for (const file of readdirSync(output)) {
    if (!file.startsWith(arm + "-") || !file.endsWith(".trace2.jsonl")) {
      continue;
    }
    for (const line of text(join(output, file)).split("\n")) {
      const { key, value } = JSON.parse(line);
      if (key?.includes("refresh/sum_") || key?.includes("writeout")) {
        scans.push({ file, key, value });
      }
    }
  }
  return scans;
}

function nativeTools(home, metrics, emit, defaultSignal) {
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_SYSTEM: devNull,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  let user = 0,
    system = 0,
    peak = 0;
  async function command(
    argv,
    { stdin = "ignore", stdout = "pipe", trace, check = true, signal = defaultSignal } = {},
  ) {
    signal?.throwIfAborted();
    const owner = acquireLinuxChildSubreaper();
    const child = Bun.spawn(argv, {
      stdin,
      stdout,
      stderr: "pipe",
      detached: true,
      env: trace ? { ...env, GIT_TRACE2_EVENT: trace } : env,
    });
    const interrupt = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", interrupt, { once: true });
    const output = stdout === "pipe" ? new Response(child.stdout).arrayBuffer() : null;
    const errors = new Response(child.stderr).text();
    let exitCode;
    try {
      exitCode = await child.exited;
    } finally {
      signal?.removeEventListener("abort", interrupt);
      while (!owner.drain(signal?.aborted || exitCode !== 0 ? "SIGKILL" : undefined)) {
        await Bun.sleep(10);
      }
    }
    const [data, message] = await Promise.all([output, errors]);
    signal?.throwIfAborted();
    if (child.signalCode || (check && exitCode !== 0)) {
      throw new Error(
        argv.join(" ") +
          " failed (" +
          (child.signalCode ?? exitCode) +
          ")\n" +
          message.slice(-2000),
      );
    }
    const usage = child.resourceUsage();
    user += Number(usage.cpuTime.user);
    system += Number(usage.cpuTime.system);
    peak = Math.max(peak, Number(usage.maxRSS) / 1024);
    return { exitCode, stdout: data === null ? undefined : Buffer.from(data) };
  }
  const git = (dir, args, options) =>
    command(
      ["git", "-c", "core.hooksPath=" + devNull, "-c", "core.fsmonitor=false", "-C", dir, ...args],
      options,
    );
  const read = async (dir, ...args) => (await git(dir, args)).stdout.toString().trim();
  const info = async (...argv) => (await command(argv)).stdout.toString().trim();
  async function measure(arm, phase, operation) {
    const beforeUser = user,
      beforeSystem = system,
      started = performance.now();
    const result = await operation();
    const row = {
      arm,
      phase,
      wallMs: performance.now() - started,
      userCpuMs: (user - beforeUser) / 1000,
      systemCpuMs: (system - beforeSystem) / 1000,
      maxRssKiB: peak,
    };
    metrics.push(row);
    await emit(row);
    return result;
  }
  async function transfer(arm, source, target, file, commit, retained) {
    await measure(arm, "pack", async () => {
      const input = retained
        ? "--shallow " +
          commit +
          "\n--shallow " +
          retained +
          "\n" +
          commit +
          "\n^" +
          retained +
          "\n"
        : (await read(source, "rev-list", "--objects", "--no-object-names", commit + "^{tree}")) +
          "\n" +
          commit +
          "\n";
      const flags = retained ? ["--revs", "--thin", "--shallow", "--delta-base-offset"] : [];
      const fd = openSync(file, "wx");
      try {
        await git(source, ["pack-objects", "--stdout", ...flags], {
          stdin: Buffer.from(input),
          stdout: fd,
        });
      } finally {
        closeSync(fd);
      }
    });
    if (arm === "seed") {
      await git(target, ["init", "--quiet", "--template="]);
    }
    await measure(arm, "indexPack", async () => {
      const fd = openSync(file, "r");
      try {
        await git(target, ["index-pack", "--stdin", "--fix-thin"], { stdin: fd });
      } finally {
        closeSync(fd);
      }
    });
  }
  async function checkout(arm, target, retained, commit, trace) {
    const result = await command([observer, target, retained ? "-B" : "-b", commit], { trace });
    const [cpu, ...lines] = result.stdout.toString().trim().split("\n");
    const [wallUs, userUs, systemUs] = cpu.split(" ").map(Number);
    const io = Object.fromEntries(
      lines.map((line) => {
        const [name, value] = line.split(": ");
        assert(
          Number.isSafeInteger(Number(value)) && value.length > 0,
          "Invalid checkout I/O count",
        );
        return [name, Number(value)];
      }),
    );
    assert(
      Number.isFinite(wallUs + userUs + systemUs) &&
        wallUs > 0 &&
        "read_bytes" in io &&
        "write_bytes" in io,
      "Incomplete checkout counters",
    );
    metrics.push({
      arm,
      phase: "checkout",
      wallMs: wallUs / 1000,
      userCpuMs: userUs / 1000,
      systemCpuMs: systemUs / 1000,
      io,
    });
  }
  return { command, git, read, info, measure, transfer, checkout };
}

async function run({ fixture, root, output, lockChange, gib }, { stop, writeSample }) {
  const emit = (row) => writeSample(encode(row) + "\n");
  const mount = join(root, "btrfs"),
    image = join(root, "disk.img"),
    home = join(root, "home");
  const source = join(root, "source"),
    seed = join(mount, "seed");
  const report = {
    complete: false,
    metrics: [],
    measurements: [],
    scope:
      "Git-only Btrfs probe; optional synthetic storage database, no installer, registry, manifest, projection sync or Gateway",
  };
  const { command, git, read, info, measure, transfer, checkout } = nativeTools(
    home,
    report.metrics,
    emit,
    stop.signal,
  );
  const trace = (arm, phase) => join(output, arm + "-" + phase + ".trace2.jsonl");
  const head = (ref) => read(source, "rev-parse", ref);
  const sync = () => command(["btrfs", "filesystem", "sync", mount]);
  mkdirSync(root, { recursive: true });
  mkdirSync(dirname(output), { recursive: true });
  mkdirSync(output);
  let mounted = false,
    finished = false;
  try {
    for (const path of [home, source, mount]) {
      mkdirSync(path);
    }
    cpSync(join(fixture, ".git"), join(source, ".git"), { recursive: true });
    const base = await head("fixture-initial");
    const parent = lockChange ? base : await head(base + "^");
    const heads = lockChange
      ? { lock: await head("fixture-lock") }
      : { one: await head("fixture-source-one"), two: await head("fixture-source-two") };
    for (const commit of Object.values(heads)) {
      assert.notEqual(commit, base);
      assert.equal(
        await head(commit + "^"),
        parent,
        "Regenerate the fixture with --divergent or --lock-change",
      );
      if (!lockChange) {
        assert.equal(await head(commit + ":pnpm-lock.yaml"), await head(base + ":pnpm-lock.yaml"));
      }
    }
    const changed = lockChange ? "vendor/dependency/index.js" : "source.txt";
    const obsolete = await head(base + ":" + changed);
    Object.assign(report, {
      base,
      parent,
      heads,
      git: await info("git", "--version"),
      kernel: await info("uname", "-a"),
      cpuCount: cpus().length,
    });
    const fd = openSync(image, "wx", 0o600);
    try {
      ftruncateSync(fd, (6 + 2 * gib) * 2 ** 30);
    } finally {
      closeSync(fd);
    }
    await command(["mkfs.btrfs", image]);
    stop.signal.throwIfAborted();
    await command(["mount", "-t", "btrfs", "-o", "loop,nodev,nosuid", image, mount], {
      signal: null,
    });
    mounted = true;
    report.filesystem = await info("findmnt", "-n", "-o", "FSTYPE,OPTIONS", mount);
    assert.match(report.filesystem, /^btrfs\s/u);
    if (gib) {
      report.database = await createDatabase(
        join(mount, "synthetic-sessions.sqlite"),
        gib,
        stop.signal,
      );
    }
    await command(["btrfs", "subvolume", "create", seed]);
    await transfer("seed", source, seed, join(root, "seed.pack"), base);
    writeFileSync(join(seed, ".git", "shallow"), base + "\n");
    await measure("seed", "checkout", () =>
      git(seed, ["checkout", "--quiet", "-b", "openclaw-template", base], {
        trace: trace("seed", "checkout"),
      }),
    );
    const dependencies = join(seed, "node_modules");
    mkdirSync(dependencies);
    writeFileSync(join(dependencies, "retained"), dependency);
    if (lockChange) {
      const bytes = Buffer.alloc(16384, "d");
      for (let i = 0; i < 5000; i++) {
        bytes.writeBigUInt64BE(BigInt(i));
        writeFileSync(join(dependencies, "dependency-" + i + ".bin"), bytes);
      }
    }
    assert.equal(await read(seed, "status", "--porcelain"), "");
    for (const { arm, tag, candidate } of variants(lockChange)) {
      await sync();
      const commit = heads[tag],
        retained = !lockChange || candidate;
      const target = join(mount, arm);
      const shallow = join(target, ".git", "shallow");
      const loadBefore = text("/proc/loadavg");
      const started = performance.now();
      if (retained) {
        await measure(arm, "snapshot", () =>
          command(["btrfs", "subvolume", "snapshot", seed, target]),
        );
      } else {
        await command(["btrfs", "subvolume", "create", target]);
        await git(target, ["init", "--quiet", "--template="]);
      }
      const files = { source: identity(seed), snapshot: retained ? identity(target) : null };
      await transfer(
        arm,
        source,
        target,
        join(root, arm + ".pack"),
        commit,
        retained ? base : null,
      );
      appendFileSync(shallow, commit + "\n");
      await checkout(arm, target, retained, commit, trace(arm, "checkout"));
      if (retained) {
        await measure(arm, "reflogExpire", () =>
          git(target, ["reflog", "expire", "--expire=all", "--all"]),
        );
        await measure(arm, "repack", () =>
          git(target, ["repack", "-ad", ...(candidate || lockChange ? ["--window=0"] : [])], {
            trace: trace(arm, "repack"),
          }),
        );
      }
      writeFileSync(shallow, commit + "\n");
      const criticalMs = performance.now() - started;
      assert.equal(await read(target, "rev-parse", "HEAD"), commit);
      assert.equal(await read(target, "diff", "--name-only", commit, "--"), "");
      const checked = await measure(arm, "validate", () =>
        git(target, ["status", "--porcelain"], { trace: trace(arm, "validate") }),
      );
      assert.equal(checked.stdout.length, 0);
      await git(target, ["fsck", "--full"]);
      for (const oid of [base, obsolete]) {
        const result = await git(target, ["cat-file", "-e", oid], { check: false });
        assert.equal(result.exitCode, 1, "Expected the obsolete object to be absent: " + oid);
      }
      if (retained) {
        assert.equal(readFileSync(join(target, "node_modules", "retained"), "utf8"), dependency);
        assert.deepEqual(identity(target), files.snapshot);
      }
      assert.equal(await read(seed, "rev-parse", "HEAD"), base);
      assert.equal(await read(seed, "status", "--porcelain"), "");
      assert.deepEqual(
        readFileSync(join(target, "source.txt")),
        (await git(source, ["show", commit + ":source.txt"])).stdout,
      );
      const scans = traceRefresh(output, arm);
      let dependencySharing = null;
      if (retained && lockChange) {
        await sync();
        dependencySharing = (
          await command([
            "btrfs",
            "filesystem",
            "du",
            "--raw",
            "-s",
            dependencies,
            join(target, "node_modules"),
          ])
        ).stdout.toString();
      }
      const packs = join(target, ".git", "objects", "pack");
      const names = await read(
        source,
        "diff-tree",
        "--no-commit-id",
        "-r",
        "--no-renames",
        "--name-only",
        base,
        commit,
      );
      const row = {
        dependencySharing,
        arm,
        commit,
        changedPaths: names ? names.split("\n").length : 0,
        criticalMs,
        identity: files,
        traceRefresh: scans,
        packBytes: readdirSync(packs)
          .filter((name) => /\.(?:idx|pack)$/u.test(name))
          .reduce((size, name) => size + statSync(join(packs, name)).size, 0),
        loadBefore,
        loadAfter: text("/proc/loadavg"),
      };
      report.measurements.push(row);
      await emit(row);
      await command(["btrfs", "subvolume", "delete", target]);
    }
    finished = true;
  } finally {
    try {
      if (mounted) {
        await command(["umount", mount], { signal: null });
      }
      report.complete = finished && !stop.signal.aborted;
    } finally {
      writeReport(output, report);
    }
  }
}

if (!isMainThread) {
  populateDatabase(workerData);
} else {
  try {
    const args = parseOptions();
    if (args) {
      const output = createMeasurementOutput();
      for (const [signal, status] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
        ["SIGHUP", 129],
      ]) {
        process.once(signal, () => {
          process.exitCode = status;
        });
      }
      await run(args, output);
      output.stop.signal.throwIfAborted();
    }
  } catch (error) {
    measurementFailed(program, error, process.exitCode || 1);
  }
}
