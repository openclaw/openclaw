#!/usr/bin/env bun
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runWithFailedTrailer } from "../../lib/failed-trailer.mts";
import { sampleDistribution } from "../sandbox-measure-samples.mts";
import { absent, ownedDirectory, settings } from "./settings.mts";

const arms = ["mismatched", "matching", "default", "owner"];
const stages = ["clone", "fetch", "checkout", "install", "test", "build", "diff"];
const text = (file) => readFileSync(file, "utf8");
const io = () =>
  Object.fromEntries(
    text("/proc/self/io")
      .trim()
      .split("\n")
      .map((line) => {
        const [key, value] = line.split(":");
        return [key, Number(value)];
      }),
  );

function measure(root, label, stage, command, cwd, env) {
  const name = label + "-" + stage;
  const metric = absent(join(root, "metrics", name + ".json"));
  const log = join(root, "logs", name + ".log");
  const fd = openSync(log, "wx");
  let row;
  try {
    const before = io();
    const start = performance.now();
    const {
      resourceUsage: usage,
      exitCode,
      signalCode,
    } = Bun.spawnSync(command, { cwd, env, stdin: "ignore", stdout: fd, stderr: fd });
    const wallMs = performance.now() - start;
    const after = io();
    const signal = typeof signalCode === "number" ? signalCode : constants.signals[signalCode];
    row = {
      command,
      exit: signal ? -signal : exitCode,
      wallMs,
      cpuMs: Number(usage.cpuTime.total) / 1000,
      maxRssKiB: usage.maxRSS / 1024,
      blockOutputBytes: Number(usage.ops.out) * 512,
      writeBytes: after.write_bytes - before.write_bytes,
      cancelledWriteBytes: after.cancelled_write_bytes - before.cancelled_write_bytes,
      readBytes: after.read_bytes - before.read_bytes,
      load: text("/proc/loadavg").trim(),
    };
  } finally {
    closeSync(fd);
  }
  writeFileSync(metric, JSON.stringify(row), { flag: "wx" });
  assert.equal(row.exit, 0, name + " failed, see " + log);
  console.log(label, stage, row.wallMs, row.writeBytes);
  return row;
}

function summarize(rows) {
  const summary = {};
  for (const kind of arms) {
    const samples = rows.filter((row) => row.kind === kind && !row.label.startsWith("aa"));
    if (!samples.length) {
      continue;
    }
    const stats = {};
    for (const stage of ["total", ...stages]) {
      const entries = samples.map((row) => (stage === "total" ? row.total : row.stages[stage]));
      stats[stage] = {};
      for (const metric of ["wallMs", "cpuMs", "writeBytes", "maxRssKiB"]) {
        const values = sampleDistribution(entries.map((entry) => entry[metric]));
        stats[stage][metric] = { ...values, p95: values.max };
      }
    }
    summary[kind] = { samples: samples.length, stages: stats };
  }
  summary.AA = rows
    .filter((row) => row.label.startsWith("aa"))
    .map(({ label, total }) => ({ label, total }));
  return summary;
}

function campaign() {
  const { root, node, pnpm, tools, mount, store, env, actions, owner, run } = settings(true);
  function reportFile(name) {
    const file = join(root, name);
    const previous = lstatSync(file, { throwIfNoEntry: false });
    if (previous) {
      assert(
        previous.isFile() && previous.nlink === 1 && previous.uid === process.geteuid?.(),
        "Expected an owned report file at " + name,
      );
    }
    return file;
  }
  const results = reportFile("results.jsonl");
  if (actions[0] === "summarize") {
    assert.equal(actions.length, 1);
    const rows = text(results)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const output = reportFile("summary.json");
    const body = JSON.stringify(summarize(rows), null, 2);
    const stage = mkdtempSync(join(root, ".summary-"));
    try {
      const next = join(stage, "summary.json");
      writeFileSync(next, body, { flag: "wx", mode: 0o600 });
      renameSync(next, output);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    return;
  }
  const helper = join(tools, "wait-for-deletions");
  const probe = lstatSync(helper, { throwIfNoEntry: false }) ? run(helper, mount) : "unsupported";
  assert(probe === "" || probe === "unsupported", "Unexpected deletion probe result");
  const wait = probe === "unsupported" ? ["btrfs", "subvolume", "sync", mount] : [helper, mount];
  if (probe === "unsupported") {
    run(...wait);
  }
  for (const name of ["metrics", "logs"]) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    ownedDirectory(dir);
  }
  const source = pathToFileURL(ownedDirectory(join(root, "source"))).href;
  const template = join(mount, "template");
  const builder = join(store, "builder");
  const clone = [node, join(tools, "clone.mjs")];
  const install = [
    node,
    pnpm,
    "install",
    "--offline",
    "--frozen-lockfile",
    "--config.optimistic-repeat-install=false",
  ];
  const sync = () => run("btrfs", "filesystem", "sync", mount);
  function extent(dest) {
    sync();
    const sizes = {};
    for (const path of ["", "src", ".git", "node_modules", "dist", ".cache"]) {
      const file = join(dest, path);
      if (existsSync(file)) {
        sizes[path || "total"] = run("btrfs", "filesystem", "du", "-s", "--raw", file);
      }
    }
    return sizes;
  }
  if (actions[0] === "cold") {
    assert.equal(actions.length, 1);
    absent(template);
    absent(builder);
    const cold = absent(join(root, "cold.json"));
    const record = (stage, cmd, cwd = root) => measure(root, "cold", stage, cmd, cwd, env);
    const created = {
      create: record("create", [...clone, "create", template]),
      checkout: record("checkout", [
        "git",
        "clone",
        "--no-local",
        "--depth=1",
        "--branch",
        "main",
        source,
        template,
      ]),
      install: record("install", [...install, "--store-dir", builder], template),
    };
    rmSync(ownedDirectory(join(template, ".cache")), { recursive: true });
    writeFileSync(cold, JSON.stringify({ stages: created, extents: extent(template) }, null, 2), {
      flag: "wx",
    });
    rmSync(ownedDirectory(builder), { recursive: true });
    return;
  }
  ownedDirectory(template);
  for (const action of actions) {
    const [label, kind, ...extra] = action.split(":");
    assert(
      /^[a-z0-9-]{1,40}$/u.test(label) && arms.includes(kind) && !extra.length,
      "Expected label:kind",
    );
    const dest = absent(join(mount, label));
    const selected = kind === "mismatched" ? join(store, "runtime") : builder;
    const snapshotStore = join(dest, "node_modules/.pnpm-store");
    const allowed =
      kind === "default"
        ? [join(env.HOME, ".local/share/pnpm/store"), join(mount, ".pnpm-store"), snapshotStore]
        : [selected];
    const consumer = { ...env };
    const command = [...install];
    let evidence = null;
    if (kind === "owner") {
      assert(owner, "Pass --owner for owner samples");
      const config = JSON.parse(run(node, join(import.meta.dirname, "owner-config.mjs"), owner));
      for (const key of ["PNPM_CONFIG_STORE_DIR", "npm_config_store_dir"]) {
        assert.equal(config.env[key], "/tmp/openclaw-deps/data/pnpm/store");
        consumer[key] = builder;
      }
      evidence = { sha256: createHash("sha256").update(readFileSync(owner)).digest("hex"), config };
    } else if (kind !== "default") {
      command.push("--store-dir", selected);
    }
    const inspect =
      kind === "matching" || kind === "mismatched" || label === "default1" || label === "owner1";
    const extents = {};
    const rows = {};
    function record(stage, cmd, cwd = dest, variables = env) {
      rows[stage] = measure(root, label, stage, cmd, cwd, variables);
      if (inspect && ["clone", "checkout", "install", "build"].includes(stage)) {
        extents[stage] = extent(dest);
      }
    }
    record("clone", [...clone, "copy", template, dest], root);
    record("fetch", [
      "git",
      "fetch",
      "--no-tags",
      "--depth=64",
      "--filter=blob:none",
      source,
      "fork-review",
    ]);
    record("checkout", ["git", "checkout", "--quiet", "-B", "review", "FETCH_HEAD"]);
    for (const candidate of allowed) {
      absent(candidate);
    }
    const sample = "node_modules/fixture-dep-000/lib/file-000.txt";
    const file = join(dest, sample);
    const before = statSync(file, { bigint: true }).ino;
    record("install", command, dest, consumer);
    const { storeDir } = JSON.parse(text(join(dest, "node_modules/.modules.yaml")));
    const parent = allowed.find((candidate) => join(candidate, "v11") === storeDir);
    assert(parent, "Unexpected dependency store at " + storeDir);
    const preserved = statSync(file, { bigint: true }).ino === before;
    assert.equal(
      preserved,
      kind === "owner" || kind === "matching",
      "Unexpected dependency inode change",
    );
    record("test", [node, pnpm, "test"], dest, consumer);
    record("build", [node, pnpm, "build"], dest, consumer);
    record("diff", ["git", "diff", "main...HEAD", "--", "version.cjs"]);
    assert(text(join(root, "logs", label + "-diff.log")).includes('+module.exports = "fork";'));
    assert.equal(text(join(template, "version.cjs")), 'module.exports = "base";\n');
    absent(join(template, "dist"));
    assert(readFileSync(file).equals(readFileSync(join(template, sample))));
    const total = { maxRssKiB: Math.max(...Object.values(rows).map((row) => row.maxRssKiB)) };
    for (const key of [
      "wallMs",
      "cpuMs",
      "writeBytes",
      "blockOutputBytes",
      "cancelledWriteBytes",
    ]) {
      total[key] = Object.values(rows).reduce((sum, row) => sum + row[key], 0);
    }
    appendFileSync(
      results,
      JSON.stringify({
        label,
        kind,
        stages: rows,
        extents,
        total,
        dependencyInodePreserved: preserved,
        checks: { forkCheckout: true, test: true, diff: true, templateIsolation: true },
        store: storeDir,
        owner: evidence,
      }) + "\n",
    );
    const id = run("btrfs", "inspect-internal", "rootid", ownedDirectory(dest));
    assert(/^[0-9]+$/u.test(id) && BigInt(id) >= 256n && BigInt(id) <= 0xffff_ffff_ffff_ffffn);
    run("btrfs", "subvolume", "delete", dest);
    sync();
    run(...wait, id);
    if (parent !== snapshotStore && existsSync(parent)) {
      rmSync(ownedDirectory(parent), { recursive: true });
    }
    console.log(JSON.stringify({ label, kind, total }));
  }
}

await runWithFailedTrailer("projection-write-campaign", campaign);
