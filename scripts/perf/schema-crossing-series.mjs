#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { toStringifiedError } from "../lib/error-format.mts";
import { hasUnjoinedWork, runManagedCommand } from "../lib/managed-child-process.mts";
import { resolveFixturePath } from "./fixture-path.mts";

const tables = [
  ["session_nodes", "session_key"],
  ["session_windows", "session_id"],
  ["transcript_events", "session_id,seq"],
];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function cell(value) {
  if (value instanceof Uint8Array) {
    return JSON.stringify(sha256(value));
  }
  if (typeof value === "bigint" || value === null) {
    return String(value);
  }
  if (typeof value === "number") {
    const magnitude = Math.abs(value);
    if ((magnitude > 0 && magnitude < 0.0001) || magnitude >= 1e16) {
      return value.toExponential().replace(/e-(\d)$/, "e-0$1");
    }
    if (Object.is(value, -0)) {
      return "-0.0";
    }
    return Number.isInteger(value) ? value + ".0" : String(value);
  }
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

/** Preserve the existing SHA-256 stream of ASCII JSON row arrays, including spaces, then raw payload samples. */
export function readSchemaCrossingOutcomes(root) {
  const agents = path.join(root, "state", "agents");
  const outcomes = [];
  for (const agent of fs.readdirSync(agents).toSorted()) {
    const file = path.join(agents, agent, "agent", "openclaw-agent.sqlite");
    if (!fs.existsSync(file)) {
      continue;
    }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const digest = createHash("sha256");
      const counts = {};
      for (const [table, order] of tables) {
        const query = db.prepare("SELECT * FROM " + table + " ORDER BY " + order);
        query.setReturnArrays(true);
        query.setReadBigInts(true);
        let count = 0;
        digest.update("[");
        for (const row of query.iterate()) {
          digest.update((count ? ", [" : "[") + row.map(cell).join(", ") + "]");
          count++;
        }
        digest.update("]");
        counts[table] = count;
      }
      if (agent.startsWith("synthetic-")) {
        for (const { sample } of db
          .prepare(
            "SELECT substr(payload,1,64) AS sample FROM synthetic_payload ORDER BY rowid LIMIT 128",
          )
          .iterate()) {
          digest.update(sample);
        }
      }
      outcomes.push({
        agent,
        schema: db.prepare("PRAGMA user_version").get().user_version,
        counts,
        contentSha256: digest.digest("hex"),
      });
    } finally {
      db.close();
    }
  }
  return outcomes;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function readText(file) {
  return utf8.decode(fs.readFileSync(file));
}

function readJson(file) {
  return JSON.parse(readText(file));
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function publish(file, data, attempt = "." + randomUUID()) {
  const temporary = file + attempt + ".partial";
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, typeof data === "string" ? data : JSON.stringify(data, null, 2));
    fs.fsyncSync(fd);
    assert(!fs.lstatSync(file, { throwIfNoEntry: false }), "Refusing to replace " + file);
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.unlinkSync(temporary);
    throw error;
  } finally {
    fs.closeSync(fd);
  }
}

function verifyMount(image, staging) {
  const info = execFileSync("/usr/bin/hdiutil", ["info", "-plist"]);
  const field = (key, format = "raw") =>
    execFileSync("/usr/bin/plutil", ["-extract", key, format, "-o", "-", "-"], {
      input: info,
      encoding: "utf8",
    }).trimEnd();
  const count = Number(field("images"));
  for (let i = 0; i < count; i++) {
    const source = field("images." + i + ".image-path");
    if (fs.existsSync(source) && fs.realpathSync(source) === image) {
      const entities = JSON.parse(field("images." + i + ".system-entities", "json"));
      if (entities.some((entity) => entity["mount-point"] === staging)) {
        return;
      }
    }
  }
  throw new Error("Compaction image must own the staging mount");
}

function compact(image, staging) {
  verifyMount(image, staging);
  const disk = (...args) => execFileSync("/usr/bin/hdiutil", args, { stdio: "inherit" });
  disk("detach", staging);
  try {
    disk("compact", image);
  } finally {
    disk("attach", image, "-mountpoint", staging, "-nobrowse");
    verifyMount(image, staging);
  }
}

function receiptFacts(receipt, run, stage) {
  assert.equal(receipt.status, "migrated");
  const state = path.join(run, "state");
  assert.equal(receipt.stateDir, state, "Receipt belongs to another state directory");
  assert.equal(
    receipt.configPath,
    path.join(state, "openclaw.json"),
    "Receipt belongs to another config",
  );
  assert.equal(
    receipt.backup.directory,
    path.join(stage, "recovery", "native.databases"),
    "Receipt belongs to another backup root",
  );
  const { databases } = receipt.backup;
  assert(Array.isArray(databases) && databases.length > 0);
  let backupBytes = 0;
  for (const { sizeBytes } of databases) {
    assert(Number.isSafeInteger(sizeBytes) && sizeBytes >= 0);
    backupBytes += sizeBytes;
    assert(Number.isSafeInteger(backupBytes));
  }
  return { backupBytes, receiptStatus: receipt.status };
}

function validate(summary, fixture, facts, reference) {
  assert.deepEqual(summary.fixture, fixture, "Arm fixture changed");
  assert.equal(summary.mode, "allocation");
  assert(Number.isFinite(summary.elapsedMs) && summary.elapsedMs >= 0);
  assert.equal(summary.receiptStatus, facts.receiptStatus);
  assert.equal(summary.backupBytes, facts.backupBytes);
  const { outcomes } = summary;
  assert(
    Array.isArray(outcomes) && outcomes.length >= fixture.agents,
    "Missing migration outcomes",
  );
  const agents = new Set(outcomes.map((row) => row.agent));
  assert.equal(agents.size, outcomes.length, "Duplicate migration outcome");
  for (const { agent, schema, counts, contentSha256 } of outcomes) {
    assert(typeof agent === "string" && Number.isSafeInteger(schema));
    assert.match(contentSha256, /^[0-9a-f]{64}$/u);
    for (const [name] of tables) {
      assert(Number.isSafeInteger(counts[name]) && counts[name] >= 0);
    }
  }
  for (let i = 0; i < fixture.agents; i++) {
    assert(agents.has("synthetic-" + i), "Missing synthetic agent " + i);
  }
  if (reference) {
    assert.deepEqual(outcomes, reference, "Arm changed session/migration outcomes");
  }
  return outcomes;
}

function privateDirectory(directory, cleanup) {
  assert.equal(resolveFixturePath(directory), directory, "Unexpected directory alias");
  fs.mkdirSync(directory, { mode: 0o700 });
  const owner = fs.lstatSync(directory, { bigint: true });
  cleanup.push(() => {
    const current = fs.lstatSync(directory, { bigint: true });
    assert(
      current.isDirectory() &&
        current.ino === owner.ino &&
        current.dev === owner.dev &&
        fs.realpathSync(directory) === directory,
      "Reconcile replaced directory " + directory,
    );
    fs.rmSync(directory, { recursive: true });
  });
}

const measure = "schema-crossing-measure.ts";
const scripts = [measure, "schema-crossing-observer.ts", "schema-crossing-child-observer.cjs"];

async function measureArm({ tree, node, scriptDir, run, staging, prefix, label }) {
  const children = prefix + "-children";
  const profiles = prefix + "-profiles";
  fs.mkdirSync(children, { mode: 0o700 });
  fs.mkdirSync(profiles, { mode: 0o700 });
  const log = fs.openSync(prefix + ".log", "wx", 0o600);
  const observer = path.join(scriptDir, "schema-crossing-child-observer.cjs");
  let failure;
  try {
    console.log("START", label, new Date().toISOString());
    const code = await runManagedCommand({
      bin: "/usr/bin/time",
      args: [
        "-l",
        node,
        "--import",
        "./scripts/tsx.mjs",
        path.relative(tree, path.join(scriptDir, measure)),
        "run",
        run,
        "allocation",
      ],
      cwd: tree,
      stdio: ["ignore", log, log],
      requireProcessTreeExit: true,
      env: {
        ...process.env,
        SCHEMA_CROSSING_TEMP_ROOT: staging,
        SCHEMA_CROSSING_CHILD_OBSERVATIONS: children,
        SCHEMA_CROSSING_CHILD_ALLOCATIONS: "1",
        FS_SAFE_NATIVE_MODE: "auto",
        NODE_OPTIONS:
          "--require=" +
          JSON.stringify(observer) +
          " --cpu-prof --cpu-prof-dir=" +
          JSON.stringify(profiles),
      },
    });
    assert(
      code === 0,
      label + " failed (" + code + "). Inspect " + prefix + ".log before another arm",
    );
  } catch (error) {
    failure = toStringifiedError(error);
  }
  try {
    fs.closeSync(log);
  } catch (error) {
    if (!failure) {
      throw error;
    }
    console.error("Could not close " + prefix + ".log", error.message);
  }
  if (failure) {
    throw failure;
  }
}

async function main() {
  const required = ["baseline", "candidate", "node", "output", "seed", "staging"];
  const { values } = parseArgs({
    options: {
      ...Object.fromEntries([...required, "compact-image"].map((key) => [key, { type: "string" }])),
      help: { type: "boolean", short: "h" },
    },
  });
  const usage =
    "Usage: node scripts/perf/schema-crossing-series.mjs " +
    required.map((key) => "--" + key + " PATH").join(" ") +
    " [--compact-image PATH]\n" +
    "Use two built worktrees, a synthetic team WAL seed inside the candidate's .local directory and a private non-reflinking staging volume on macOS.";
  if (values.help) {
    console.log(usage);
    return;
  }
  assert(
    required.every((key) => values[key]),
    usage,
  );
  assert.equal(process.platform, "darwin", "This runner uses macOS /usr/bin/time -l");
  const {
    baseline,
    candidate,
    seed,
    output,
    node,
    staging,
    "compact-image": image,
  } = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, resolveFixturePath(value)]),
  );
  assert(
    seed.startsWith(path.join(candidate, ".local") + path.sep),
    "Use a synthetic seed inside the candidate checkout",
  );
  const fixture = readJson(path.join(seed, "fixture.json"));
  assert(
    fixture.sourceAgentSchema === 41 &&
      fixture.walBytes > 0 &&
      Number.isSafeInteger(fixture.agents) &&
      fixture.agents > 0,
    "Expected a synthetic schema 41 WAL fixture",
  );
  const runPath = (tree) => path.join(tree, ".local", "lane2456", "qualifying-run");
  const roots = [seed, output, staging, runPath(baseline), runPath(candidate)];
  for (const dir of roots) {
    assert(
      resolveFixturePath(dir) === dir &&
        !roots.some((other) => other !== dir && (other + path.sep).startsWith(dir + path.sep)),
      "Fixture paths must be separate and local to the worktree or staging volume",
    );
  }
  assert(new Set(roots).size === roots.length, "Use distinct worktrees and fixture paths");
  assert(fs.statSync(staging).isDirectory(), "Missing staging volume");
  if (image) {
    verifyMount(image, staging);
  }
  const head = (cwd) =>
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    }).trim();
  const source = path.join(candidate, "scripts", "perf");
  const identity = {
    baseline: head(baseline),
    candidate: head(candidate),
    node: execFileSync(node, ["--version"], { encoding: "utf8" }).trim(),
    fixture,
    compactImage: image ?? null,
    benchmarkSha256: sha256(fs.readFileSync(path.join(source, measure))),
  };
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  const manifest = path.join(output, "series.json");
  if (fs.existsSync(manifest)) {
    assert.deepEqual(readJson(manifest), identity, "Proof inputs changed. Use a new series.");
  } else {
    assert(
      !fs.existsSync(manifest + ".partial"),
      "Reconcile interrupted publication of " + manifest,
    );
    assert(!fs.readdirSync(output).length, "Use an empty directory for a new series");
    publish(manifest, identity, "");
    syncDirectory(output);
  }

  let reference;
  for (const label of [
    "AA1",
    "AA2",
    "A1",
    "B1",
    "A2",
    "B2",
    "AA3",
    "AA4",
    "A3",
    "B3",
    "A4",
    "B4",
    "A5",
    "B5",
  ]) {
    const tree = label.startsWith("A") ? baseline : candidate;
    const run = runPath(tree);
    const stage = path.join(staging, label);
    const prefix = path.join(output, label);
    const result = prefix + ".json";
    const receiptPath = prefix + "-receipt.json";
    for (const dir of [run, stage]) {
      assert(
        !fs.lstatSync(dir, { throwIfNoEntry: false }),
        "Reconcile an interrupted arm before resuming: " + dir,
      );
    }
    const ready = result + ".ready";
    const commitArm = () => {
      const { summary, receipt } = readJson(ready);
      const facts = receiptFacts(JSON.parse(receipt), run, stage);
      reference = validate(summary, fixture, facts, reference);
      if (fs.existsSync(receiptPath)) {
        assert.equal(readText(receiptPath), receipt, "Saved receipt changed");
      } else {
        publish(receiptPath, receipt);
      }
      if (fs.existsSync(result)) {
        assert.deepEqual(readJson(result), summary, "Saved result changed");
      } else {
        publish(result, summary);
      }
      syncDirectory(output);
      fs.unlinkSync(ready);
      console.log("DONE", label, Number((summary.elapsedMs / 1000).toFixed(3)), "seconds");
    };
    if (fs.existsSync(ready)) {
      commitArm();
      continue;
    }
    if (fs.existsSync(result)) {
      reference = validate(
        readJson(result),
        fixture,
        receiptFacts(readJson(receiptPath), run, stage),
        reference,
      );
      continue;
    }

    console.log("PREPARE", label, new Date().toISOString());
    const cleanup = [];
    let failure;
    let saving = false;
    let staged = false;
    try {
      fs.mkdirSync(path.dirname(run), { recursive: true, mode: 0o700 });
      privateDirectory(run, cleanup);
      privateDirectory(stage, cleanup);
      staged = true;
      let scriptDir = source;
      if (tree === baseline) {
        scriptDir = path.join(tree, "scripts", ".schema-crossing-" + process.pid);
        privateDirectory(scriptDir, cleanup);
        for (const file of scripts) {
          fs.copyFileSync(
            path.join(source, file),
            path.join(scriptDir, file),
            fs.constants.COPYFILE_EXCL,
          );
        }
      }
      execFileSync("/bin/cp", ["-cR", seed + path.sep, run]);
      await measureArm({ tree, node, scriptDir, run, staging: stage, prefix, label });
      const receiptSource = path.join(stage, "recovery", "native.receipt.json");
      const receipt = readText(receiptSource);
      const facts = receiptFacts(JSON.parse(receipt), run, stage);
      const summary = readJson(path.join(run, "summary.json"));
      summary.outcomes = readSchemaCrossingOutcomes(run);
      Object.assign(summary, facts);
      validate(summary, fixture, facts, reference);
      saving = true;
      publish(ready, { summary, receipt });
      syncDirectory(output);
    } catch (error) {
      if (saving || hasUnjoinedWork(error)) {
        console.error("Retaining unresolved arm", label, run, stage);
        throw error;
      }
      failure = toStringifiedError(error);
    }
    await Promise.all(cleanup.toReversed().map(async (remove) => remove()));
    console.log("CLEANED", label);
    if (!failure) {
      try {
        commitArm();
      } catch (error) {
        failure = toStringifiedError(error);
      }
    }
    if (image && staged) {
      try {
        compact(image, staging);
      } catch (error) {
        if (failure) {
          console.error("Compaction failed:", error.message);
        }
        failure ??= toStringifiedError(error);
      }
    }
    if (failure) {
      throw failure;
    }
  }
  console.log("COMPLETE");
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    console.error("[schema-crossing-series] FAILED (exit 1)");
    process.exitCode = 1;
  }
}
