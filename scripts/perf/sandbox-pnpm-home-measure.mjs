import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { parseArgs } from "node:util";
import { resolveFixturePath } from "./fixture-path.mts";
import { freshTrials, sampleDistribution } from "./sandbox-measure-samples.mts";

const name = "sandbox-pnpm-home-measure";
const required = [
  "sandbox",
  "rig",
  "source",
  "rig-workspace",
  "workspace",
  "before-capture",
  "after-capture",
  "output",
];
const metrics = ["wallSeconds", "cpuSeconds", "maxRssKiB"];

function options() {
  const { values } = parseArgs({
    options: {
      ...Object.fromEntries(required.map((key) => [key, { type: "string" }])),
      pairs: { type: "string", default: "5" },
      uid: { type: "string", default: "1000:1000" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "node scripts/perf/" +
        name +
        ".mjs " +
        required.map((key) => "--" + key + " VALUE").join(" ") +
        " [--pairs 5] [--uid 1000:1000]\nReplay captured HOME choices in disposable Docker containers. See " +
        name +
        ".md.",
    );
    return undefined;
  }
  for (const key of [...required, "uid"]) {
    assert(values[key] && !values[key].startsWith("-"), "Expected --" + key);
  }
  const pairs = Number(values.pairs);
  assert(
    /^\d+$/u.test(values.pairs) && Number.isSafeInteger(pairs) && pairs > 0,
    "--pairs must be positive",
  );
  for (const key of ["workspace", "rig-workspace"]) {
    const dir = values[key];
    assert(posix.isAbsolute(dir) && !dir.split("/").includes(".."), "Expected absolute --" + key);
  }
  return Object.fromEntries(
    Object.entries({ ...values, pairs }).map(([key, value]) => [key.replaceAll("-", "_"), value]),
  );
}

function capture(file) {
  const bytes = readFileSync(file);
  const rows = JSON.parse(bytes.toString("utf8"));
  assert(Array.isArray(rows) && rows.length >= 2, "Expected at least two captured tasks");
  return { rows, digest: createHash("sha256").update(bytes).digest("hex") };
}

function install(command, log) {
  const fd = openSync(log, "wx", 0o600);
  try {
    const result = spawnSync(command[0], command.slice(1), { stdio: ["ignore", fd, fd] });
    if (result.error) {
      throw result.error;
    }
    assert(
      result.status === 0,
      "Install failed (" + (result.signal ?? result.status) + "), see " + log,
    );
  } finally {
    closeSync(fd);
  }
  const records = readFileSync(log, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("LANE_METRICS "));
  assert(records.length === 1, "Expected one GNU time result in " + log);
  const fields = records[0].trim().split(/\s+/u).slice(1);
  assert(
    fields.length === 5 && fields.every((value) => /^\d+(?:\.\d+)?$/u.test(value)),
    "Invalid GNU time fields in " + log,
  );
  const [wallSeconds, user, system, maxRssKiB, blocks] = fields.map(Number);
  const blockOutputBytes = blocks * 512;
  const cpuSeconds = user + system;
  assert(
    Number.isFinite(wallSeconds) &&
      Number.isFinite(cpuSeconds) &&
      Number.isSafeInteger(maxRssKiB) &&
      Number.isSafeInteger(blocks) &&
      Number.isSafeInteger(blockOutputBytes),
    "Invalid GNU time result in " + log,
  );
  return { wallSeconds, cpuSeconds, maxRssKiB, blockOutputBytes };
}

function summarize(rows) {
  const arm = (key) => {
    const samples = rows.filter((row) => row.arm === key && !row.control);
    return {
      samples: samples.length,
      ...Object.fromEntries(
        [...metrics, "blockOutputBytes"].map((metric) => [
          metric,
          sampleDistribution(samples.map((row) => row[metric])),
        ]),
      ),
    };
  };
  const A = arm("A");
  const B = arm("B");
  return {
    A,
    B,
    controls: rows.filter((row) => row.control),
    regressionsAtLeast20Percent: metrics.filter(
      (metric) => B[metric].median >= A[metric].median * 1.2,
    ),
  };
}

function main(args) {
  const { rows: before, digest: beforeCaptureSha256 } = capture(args.before_capture);
  const { rows: after, digest: afterCaptureSha256 } = capture(args.after_capture);
  assert(before.length === after.length, "Capture lengths differ");
  const workspace = args.workspace;
  for (const [i, { workdir, HOME }] of before.entries()) {
    assert(
      typeof workdir === "string" &&
        workdir.startsWith(posix.join(workspace, "/")) &&
        workdir !== workspace &&
        posix.normalize(workdir) === workdir,
      "Expected a nested workdir",
    );
    assert.equal(after[i].workdir, workdir, "Task order changed");
    assert.equal(HOME, workdir, "Expected per-task HOME before the change");
    assert.equal(after[i].HOME, workspace, "Expected workspace HOME after the change");
  }
  assert(new Set(before.map((row) => row.workdir)).size >= 2, "Expected distinct tasks");
  const output = resolveFixturePath(args.output);
  const leaf = basename(output);
  assert(/^[\p{L}\p{N}_-]+$/u.test(leaf), "Choose a simple output directory name");
  mkdirSync(dirname(output), { recursive: true });
  mkdirSync(output, { mode: 0o700 });
  const save = (file, value) =>
    writeFileSync(join(output, file), JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
  const docker = (...argv) =>
    execFileSync("docker", ["exec", ...argv], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const rig = (...argv) => docker(args.rig, ...argv);
  const guest = (...argv) => docker("--user", args.uid, args.rig, ...argv);
  const extent = (dir) => rig("btrfs", "filesystem", "du", "-s", "--raw", dir);
  const sync = () => rig("btrfs", "filesystem", "sync", args.rig_workspace);
  const relative = posix.join(".openclaw/tmp", "pnpm-home-" + leaf);
  const campaign = posix.join(args.rig_workspace, relative);
  const store = posix.join(args.rig_workspace, ".local/share/pnpm/store");
  rig("test", "-d", store);
  save("identity.json", {
    beforeCaptureSha256,
    afterCaptureSha256,
    before,
    after,
    sourceSha256: rig("sha256sum", args.source).trim(),
    filesystem: rig("findmnt", "-T", args.rig_workspace),
    storeBefore: extent(store),
    allocation: "unmeasured; peak RSS is not allocation volume",
    args,
  });
  rig("mkdir", campaign);
  rig("chown", args.uid, campaign);
  const rows = [];
  for (const { label, arm } of freshTrials(args.pairs)) {
    const task = posix.join(campaign, label);
    const cwd = posix.join(workspace, relative, label);
    const home = arm === "A" ? cwd : workspace;
    guest("mkdir", task);
    guest("tar", "xf", args.source, "--no-same-owner", "-C", task);
    sync();
    const loadBefore = rig("cat", "/proc/loadavg").trim();
    const command = [
      "docker",
      "exec",
      "--workdir",
      cwd,
      "--env",
      "HOME=" + home,
      args.sandbox,
      "/usr/bin/time",
      "-f",
      "LANE_METRICS %e %U %S %M %O",
      "pnpm",
      "install",
      "--frozen-lockfile",
    ];
    const usage = install(command, join(output, label + ".log"));
    sync();
    const row = {
      label,
      arm,
      control: label.startsWith("AA"),
      home,
      ...usage,
      loadBefore,
      nodeModulesExtents: extent(posix.join(task, "node_modules")),
      taskExtents: extent(task),
      command,
    };
    rows.push(row);
    const line = JSON.stringify(row) + "\n";
    appendFileSync(join(output, "results.jsonl"), line);
    writeFileSync(1, line);
    rig("rm", "-rf", task);
    sync();
  }
  const summary = summarize(rows);
  save("summary.json", summary);
  rig("rmdir", campaign);
  writeFileSync(1, JSON.stringify(summary) + "\n");
}

try {
  const args = options();
  if (args) {
    main(args);
  }
} catch (error) {
  console.error("[" + name + "] " + (error instanceof Error ? error.message : String(error)));
  console.error("[" + name + "] FAILED (exit 1)");
  process.exitCode = 1;
}
