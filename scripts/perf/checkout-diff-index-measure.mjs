#!/usr/bin/env bun
import { createHash } from "node:crypto";
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { devNull, loadavg, machine, release, type } from "node:os";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { runWithFailedTrailer } from "../lib/failed-trailer.mts";
import { resolveFixturePath } from "./fixture-path.mts";
import { createFixtureRandomBytes } from "./fixture-random.mts";

const name = "checkout-diff-index-measure";
const usage = `Usage: bun --no-install scripts/perf/checkout-diff-index-measure.mjs
  --root <new directory> --output <new JSON file> [--trace <new Git Trace2 file>]
  [--files 62000] [--bytes 17742] [--samples 5]

Compare two read-only status controls with managed index refresh on Linux or macOS.
Put output and trace outside the checkout. The first round is separate from warm samples.`;
const digest = (data) => createHash("sha256").update(data).digest("hex");
const emit = (value) => console.log(JSON.stringify(value));

function positive(raw, flag) {
  const value = Number(raw.trim().replaceAll("_", ""));
  if (!/^\+?\d+(?:_\d+)*$/u.test(raw.trim()) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`--${flag} must be a positive integer`);
  }
  return value;
}

function options() {
  const { values } = parseArgs({
    options: {
      root: { type: "string" },
      output: { type: "string" },
      trace: { type: "string" },
      files: { type: "string", default: "62000" },
      bytes: { type: "string", default: "17742" },
      samples: { type: "string", default: "5" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    return null;
  }
  if (!values.root || !values.output || values.trace === "") {
    throw new Error("Provide --root and --output and a path for --trace when enabled");
  }
  const absolute = (value) => {
    const path = isAbsolute(value) ? value : process.cwd() + sep + value;
    const base = parse(path).root;
    const parts = path
      .slice(base.length)
      .split(sep)
      .filter((part) => part && part !== ".");
    return base + parts.join(sep);
  };
  const root = absolute(values.root);
  const output = absolute(values.output);
  const trace = values.trace ? absolute(values.trace) : null;
  const physical = resolveFixturePath(root);
  for (const file of [output, trace]) {
    if (!file) {
      continue;
    }
    const rel = relative(physical, resolveFixturePath(file));
    if (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) {
      throw new Error("output and trace must be outside the synthetic checkout");
    }
  }
  const files = positive(values.files, "files");
  const bytes = positive(values.bytes, "bytes");
  if (files > 2 ** 32 || !Number.isSafeInteger(files * bytes)) {
    throw new Error("Fixture exceeds the 32-bit seed range or exact byte count");
  }
  return { root, output, trace, files, bytes, samples: positive(values.samples, "samples") };
}

function run({ root, trace, files, bytes, samples }, fd) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  );
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_AUTHOR_NAME: "Synthetic Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Synthetic Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    ...(trace ? { GIT_TRACE2_PERF: trace } : {}),
  });
  function git(...args) {
    const result = Bun.spawnSync(["git", "-C", root, ...args], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0 || result.signalCode) {
      throw new Error(
        `Git ${args.join(" ")} failed (${result.signalCode ?? result.exitCode})\n${result.stderr.toString().trim()}`,
      );
    }
    return result;
  }
  const start = performance.now();
  git("init", "--initial-branch=main", "--template=");
  git("config", "gc.auto", "0");
  const checkout = realpathSync.native(root);
  const filePath = (index) => join(checkout, String(Math.floor(index / 1000)), index + ".bin");
  for (let i = 0; i < files; i++) {
    const file = filePath(i);
    if (i % 1000 === 0) {
      mkdirSync(dirname(file));
    }
    writeFileSync(file, createFixtureRandomBytes(i)(bytes));
    if (i % 10000 === 0) {
      emit({ seedingFiles: i });
    }
  }
  const changed = join(checkout, "changed.txt");
  writeFileSync(changed, "before\n");
  git("add", ".");
  git("-c", "commit.gpgSign=false", "commit", "-qm", "test: synthetic fixture");
  writeFileSync(changed, "after\n");
  const index = join(checkout, ".git", "index");
  const stale = readFileSync(index);
  for (let i = 0; i < files; i++) {
    const now = Date.now() / 1000;
    utimesSync(filePath(i), now, now);
  }
  const statusArgs = [
    "status",
    "--porcelain=v2",
    "--branch",
    "--no-ahead-behind",
    "--untracked-files=all",
    "--ignore-submodules=none",
    "--no-renames",
    "-z",
  ];
  const rawArgs = [
    "--literal-pathspecs",
    "diff",
    "-M",
    "--raw",
    "--numstat",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "-z",
    "HEAD",
    "--",
  ];
  const report = {
    boundary: "native-git",
    scriptSha256: digest(readFileSync(import.meta.filename)),
    gitVersion: git("--version").stdout.toString().trim(),
    platform: [type(), release(), machine()].join("-"),
    root,
    trace,
    trackedFiles: files + 1,
    inventoryBytes: files * bytes,
    seedWallMs: performance.now() - start,
    warmRounds: samples,
    statusArgs,
    rawArgs,
    hostLoadBefore: loadavg(),
    initialSamples: [],
    samples: [],
  };
  const expected = new Map();
  for (let round = 0; round <= samples; round++) {
    const arms = ["base-A", "base-A2", "managed"];
    if (round % 2) {
      arms.reverse();
    }
    for (const arm of arms) {
      writeFileSync(index, stale);
      const status = arm === "managed" ? statusArgs : ["--no-optional-locks", ...statusArgs];
      for (const phase of ["status", "raw", "next-status"]) {
        const args = phase === "raw" ? rawArgs : status;
        const before = performance.now();
        const child = git(...args);
        const elapsedMs = performance.now() - before;
        const responseSha256 = digest(child.stdout);
        if (!expected.has(phase)) {
          expected.set(phase, responseSha256);
        }
        if (expected.get(phase) !== responseSha256) {
          throw new Error(`Git response changed for ${arm}/${phase}/${round}`);
        }
        const row = {
          round,
          arm,
          phase,
          elapsedMs,
          cpuMs: Number(child.resourceUsage.cpuTime.total) / 1000,
          bytes: child.stdout.length,
          responseSha256,
        };
        (round ? report.samples : report.initialSamples).push(row);
        emit(row);
      }
      report.hostLoadAfter = loadavg();
      const body = Buffer.from(JSON.stringify(report, null, 2));
      for (let pos = 0; pos < body.length;) {
        pos += writeSync(fd, body, pos, body.length - pos, pos);
      }
      ftruncateSync(fd, body.length);
    }
  }
}

await runWithFailedTrailer(name, () => {
  let args;
  try {
    args = options();
  } catch (error) {
    console.error(error.message + "\n" + usage);
    process.exitCode = 2;
    return;
  }
  if (!args) {
    return;
  }
  const { root, output, trace, samples } = args;
  mkdirSync(dirname(root), { recursive: true });
  mkdirSync(root);
  mkdirSync(dirname(output), { recursive: true });
  const fd = openSync(output, "wx");
  try {
    if (trace) {
      mkdirSync(dirname(trace), { recursive: true });
      closeSync(openSync(trace, "wx"));
    }
    run(args, fd);
  } finally {
    closeSync(fd);
  }
  emit({ output, warmRounds: samples });
});
