import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  assertActivatedFirstHop,
  assertCompletedFirstHopMaintenance,
  assertPreparedFirstHop,
  snapshotServingPackage,
} from "../../scripts/e2e/lib/upgrade-survivor/first-hop-activation.mjs";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const baseline = "2026.12.1-beta.2";
const target = "2026.12.2-first-hop.0";
const preparedRun = () => ({
  runId: "new-first-hop",
  status: "running",
  phase: "activating",
  before: { version: baseline },
  after: { version: target, buildId: "candidate-build" },
  target: { version: target },
  steps: [
    ...["prepare:pack", "prepare:install", "candidate-release-check"].map((step) => ({
      step,
      status: "completed",
    })),
    { step: "activating", status: "in_progress" },
  ],
});

it("accepts preparation without replacing serving bytes, but rejects reuse or partial preparation", () => {
  const root = tempDirs.make("first-hop-serving-");
  fs.mkdirSync(path.join(root, "dist"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: baseline }));
  fs.writeFileSync(
    path.join(root, "dist/build-info.json"),
    JSON.stringify({ version: baseline, buildId: "baseline-build" }),
  );
  fs.writeFileSync(path.join(root, "dist/index.js"), "baseline runtime\n");
  const before = snapshotServingPackage(root, path.join(root, "state"));
  const trial = { phase: "pending", runId: "new-first-hop", version: target };
  fs.writeFileSync(path.join(root, ".openclaw-launcher"), "/resident/openclaw-launcher.mjs\n");
  expect(() => assertPreparedFirstHop(before, preparedRun(), target, trial)).not.toThrow();
  expect(() =>
    assertPreparedFirstHop({ ...before, runIds: [trial.runId] }, preparedRun(), target, trial),
  ).toThrow("reuse");
  const incomplete = preparedRun();
  incomplete.steps = incomplete.steps.filter((step) => step.step !== "candidate-release-check");
  expect(() => assertPreparedFirstHop(before, incomplete, target, trial)).toThrow(
    "candidate-release-check",
  );
  fs.writeFileSync(path.join(root, "dist/index.js"), "unexpected replacement\n");
  expect(() => assertPreparedFirstHop(before, preparedRun(), target, trial)).toThrow(
    "serving package bytes",
  );
});

it("requires the prepared run to finish and the authenticated Gateway to serve its exact build", () => {
  const prepared = preparedRun();
  const settled = { ...prepared, phase: "finished", status: "succeeded" };
  const candidate = { version: target, buildId: "candidate-build" };
  const trial = {
    ...candidate,
    phase: "committed",
    runId: prepared.runId,
    outcome: { status: "succeeded" },
  };
  const probe = {
    targets: [
      {
        url: "ws://127.0.0.1:18789",
        connect: { ok: true },
        server: { version: target, buildId: "candidate-build" },
      },
    ],
  };
  expect(() => assertActivatedFirstHop(prepared, settled, probe, candidate, trial)).not.toThrow();
  expect(() => assertActivatedFirstHop(prepared, prepared, probe, candidate, trial)).toThrow();
  expect(() =>
    assertActivatedFirstHop(
      prepared,
      { ...settled, runId: "other-update" },
      probe,
      candidate,
      trial,
    ),
  ).toThrow("different update");
  expect(() =>
    assertActivatedFirstHop(prepared, settled, probe, candidate, {
      ...trial,
      phase: "rolled-back",
    }),
  ).toThrow("rolled-back");
  expect(() =>
    assertActivatedFirstHop(
      prepared,
      settled,
      probe,
      { ...candidate, buildId: "different-archive" },
      trial,
    ),
  ).toThrow("different candidate");
  probe.targets[0]!.server.version = baseline;
  expect(() => assertActivatedFirstHop(prepared, settled, probe, candidate, trial)).toThrow();
});

it.each(["writable", "blocked", "not-requested"] as const)(
  "retains the exact failed activation outcome with diagnostic capture %s",
  (capture) => {
    const root = tempDirs.make("first-hop-failure-");
    const state = path.join(root, "state");
    fs.mkdirSync(state);
    const database = new DatabaseSync(path.join(state, "openclaw.sqlite"));
    try {
      database.exec(
        "CREATE TABLE update_runs (run_id TEXT PRIMARY KEY, phase TEXT, status TEXT, reason TEXT)",
      );
      const insert = database.prepare("INSERT INTO update_runs VALUES (?, ?, ?, ?)");
      insert.run("failed-first-hop", "finished", "failed", "candidate-readiness-refused");
      insert.run("other-update", "finished", "succeeded", null);
    } finally {
      database.close();
    }
    const releases = path.join(root, "git-install", "releases");
    fs.mkdirSync(releases, { recursive: true });
    fs.writeFileSync(
      path.join(releases, ".trial"),
      JSON.stringify({ runId: "failed-first-hop", phase: "trial" }),
    );
    const receipt = path.join(root, "update.json");
    fs.writeFileSync(receipt, JSON.stringify({ runId: "failed-first-hop" }));
    const settled = `${receipt}.settled`;
    if (capture === "blocked") {
      fs.mkdirSync(settled);
    }
    const args =
      capture === "not-requested"
        ? [
            "--input-type=module",
            "-e",
            'import { waitForUpdateActivation } from "./scripts/e2e/lib/upgrade-survivor/first-hop-activation.mjs";' +
              `await waitForUpdateActivation(${JSON.stringify(root)}, "failed-first-hop");`,
          ]
        : ["scripts/e2e/lib/upgrade-survivor/first-hop-activation.mjs", "wait", receipt, root];
    const result = spawnSync(resolveTestNodeExecPath(), args, { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "expected finished/succeeded update receipt, got finished/failed (failed-first-hop)",
    );
    if (capture === "not-requested") {
      expect(result.stderr).not.toContain("Could not capture terminal update receipt");
    }
    if (capture === "writable") {
      expect(JSON.parse(fs.readFileSync(settled, "utf8"))).toEqual({
        runId: "failed-first-hop",
        phase: "finished",
        status: "failed",
        reason: "candidate-readiness-refused",
      });
    }
  },
);

it("requires completed maintenance for the original successful run without owed work", () => {
  const prepared = preparedRun();
  const status = {
    lastRun: {
      ...prepared,
      phase: "finished",
      status: "succeeded",
      steps: [{ step: "plugins", status: "completed" }],
    },
    owedSteps: [],
  };
  expect(() => assertCompletedFirstHopMaintenance(prepared, status)).not.toThrow();
  for (const change of [
    { runId: "other-update" },
    { phase: "activating" },
    { status: "failed" },
    { steps: [{ step: "plugins", status: "failed" }] },
    { steps: [{ step: "plugins", status: "in_progress" }] },
    { steps: [...status.lastRun.steps, { step: "finalize:owed:plugins", status: "skipped" }] },
  ]) {
    expect(() =>
      assertCompletedFirstHopMaintenance(prepared, {
        ...status,
        lastRun: { ...status.lastRun, ...change },
      }),
    ).toThrow();
  }
  expect(() =>
    assertCompletedFirstHopMaintenance(prepared, { ...status, owedSteps: [{ id: "plugins" }] }),
  ).toThrow("still owes work");
});
