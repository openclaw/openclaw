#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { assertServingUpdate } from "../../../../extensions/qa-lab/update-oracle.ts";
import { assertTerminalUpdateReceipt } from "../../../lib/update-receipt.mjs";
import { readDatabase } from "./observations.mjs";

const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

function packageDigest(root) {
  const hash = createHash("sha256");
  const visit = (relative) => {
    if (relative === ".openclaw-launcher") {
      return;
    }
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    const kind = stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "directory" : "file";
    hash.update(`${relative}\0${kind}\0${stat.mode & 0o777}\0`);
    if (stat.isSymbolicLink()) {
      hash.update(fs.readlinkSync(file));
    } else if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).toSorted()) {
        visit(path.join(relative, name));
      }
    } else {
      hash.update(fs.readFileSync(file));
    }
  };
  visit("");
  return hash.digest("hex");
}

export function snapshotServingPackage(root, stateDir) {
  const database = path.join(stateDir, "state/openclaw.sqlite");
  const runIds = fs.existsSync(database)
    ? readDatabase(database, (db) => {
        if (
          !db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'update_runs'")
            .get()
        ) {
          return [];
        }
        return db
          .prepare("SELECT run_id FROM update_runs")
          .all()
          .map((entry) => entry.run_id);
      })
    : [];
  return {
    root,
    version: read(path.join(root, "package.json")).version,
    build: read(path.join(root, "dist/build-info.json")),
    digest: packageDigest(root),
    runIds,
  };
}

export function assertPreparedFirstHop(before, run, expectedVersion, trial) {
  assert.equal(typeof run.runId, "string");
  assert(run.runId.length > 0, "preparation must record a new run");
  assert(!before.runIds.includes(run.runId), "preparation must not reuse an earlier run");
  assert.equal(run.status, "running");
  assert.equal(run.phase, "activating");
  assert.equal(run.target.version, expectedVersion);
  assert.equal(run.before.version, before.version);
  for (const step of ["prepare:pack", "prepare:install", "candidate-release-check"]) {
    assert(
      run.steps.some((entry) => entry.step === step && entry.status === "completed"),
      `preparation did not complete ${step}`,
    );
  }
  assert(run.steps.some((entry) => entry.step === "activating" && entry.status === "in_progress"));
  assert.equal(trial.phase, "pending");
  assert.equal(trial.runId, run.runId);
  assert.equal(trial.version, expectedVersion);
  assert.equal(read(path.join(before.root, "package.json")).version, before.version);
  assert.deepEqual(read(path.join(before.root, "dist/build-info.json")), before.build);
  assert.equal(
    packageDigest(before.root),
    before.digest,
    "preparation replaced serving package bytes",
  );
}

export async function waitForUpdateActivation(stateDir, runId, settledFile) {
  const database = path.join(stateDir, "state/openclaw.sqlite");
  const trialPath = path.join(stateDir, "git-install/releases/.trial");
  for (const deadline = Date.now() + 12 * 60_000; Date.now() < deadline;) {
    const trial = read(trialPath);
    if (trial.runId === runId && trial.phase === "rolled-back") {
      return;
    }
    const receipt = readDatabase(database, (db) =>
      db
        .prepare("SELECT run_id AS runId, phase, status, reason FROM update_runs WHERE run_id = ?")
        .get(runId),
    );
    if (receipt && receipt.status !== "running") {
      if (settledFile) {
        try {
          write(settledFile, receipt);
        } catch (error) {
          console.error(`Could not capture terminal update receipt: ${String(error)}`);
        }
      }
      assertTerminalUpdateReceipt(receipt, "succeeded");
      return;
    }
    await delay(250);
  }
  assert.fail("release update did not finish");
}

export function assertCompletedFirstHopMaintenance(prepared, status) {
  assert.equal(status.lastRun?.runId, prepared.runId, "maintenance settled a different update");
  assertTerminalUpdateReceipt(status.lastRun, "succeeded");
  assert.equal(status.lastRun.steps?.find((step) => step.step === "plugins")?.status, "completed");
  assert.deepEqual(status.owedSteps ?? [], [], "first-hop maintenance still owes work");
  assert.deepEqual(
    status.lastRun.steps.filter(
      (step) => step.step.startsWith("finalize:owed:") && step.status === "skipped",
    ),
    [],
    "first-hop receipt deferred work",
  );
}

export function assertActivatedFirstHop(prepared, settled, probe, candidate, trial) {
  const serving = probe.targets.find((entry) => entry.url === "ws://127.0.0.1:18789");
  assert.equal(serving?.connect.ok, true, "prepared Gateway must answer authenticated RPC");
  assert.equal(trial.runId, prepared.runId, "launcher settled a different update");
  assertServingUpdate(candidate.buildId, serving.server.buildId, trial);
  assert.equal(serving.server.version, candidate.version);
  assert.equal(prepared.after.buildId, candidate.buildId, "Updater prepared a different build");
  assert.equal(settled?.runId, prepared.runId, "activation settled a different update");
  assertTerminalUpdateReceipt(settled, "succeeded");
  assert.equal(settled.after.version, candidate.version);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "snapshot") {
    write(args[2], snapshotServingPackage(args[0], args[1]));
  } else if (command === "prepared") {
    const trial = path.join(args[3], "git-install/releases/.trial");
    fs.copyFileSync(trial, args[4]);
    assertPreparedFirstHop(read(args[0]), read(args[1]), args[2], read(args[4]));
  } else if (command === "wait") {
    await waitForUpdateActivation(args[1], read(args[0]).runId, `${args[0]}.settled`);
  } else if (command === "activated") {
    const prepared = read(args[0]);
    const candidate = read(args[3]);
    const settled = read(args[1]).lastRun;
    assertActivatedFirstHop(prepared, settled, read(args[2]), candidate, read(args[4]));
    write(args[6], settled);
    write(args[5], { status: "passed", runId: prepared.runId, version: candidate.version });
  } else if (command === "maintenance") {
    assertCompletedFirstHopMaintenance(read(args[0]), read(args[1]));
  } else {
    throw new Error(
      "Expected snapshot, prepared, wait, activated, or maintenance first-hop assertion mode",
    );
  }
}
