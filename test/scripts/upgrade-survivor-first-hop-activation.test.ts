import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  assertActivatedFirstHop,
  assertPreparedFirstHop,
  snapshotServingPackage,
} from "../../scripts/e2e/lib/upgrade-survivor/first-hop-activation.mjs";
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
