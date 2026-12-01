import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import * as updateWrites from "../infra/update-run-write.async.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { VERSION } from "../version.js";
import * as serviceConversion from "./convert-service.js";
import { executable, node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import * as updateStore from "./store.js";
import { createTrialPending, readTrial, resolvePrefix } from "./store.js";
import * as targets from "./target.js";

const exec = promisify(execFile);

it("removes a published package when staging its service fails", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { source } = await repository(false, ">=1", true);
  const runningRoot = path.join(root, "global-package");
  await fs.mkdir(runningRoot);
  await fs.writeFile(path.join(runningRoot, "package.json"), '{"version":"2026.11.20"}');
  await fs.mkdir(path.join(source, "dist"));
  for (const name of ["check-release", "gateway-trial"]) {
    await fs.writeFile(path.join(source, "dist", `${name}-fixture.mjs`), "");
  }
  const archive = path.join(root, "candidate.tgz");
  await exec("tar", ["-czf", archive, "-C", path.dirname(source), path.basename(source)]);
  await executable(
    "npm",
    `const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('11.0.0');
else if (args[0] === 'pack') {
  fs.copyFileSync(${JSON.stringify(archive)}, 'candidate.tgz');
  console.log('[{"filename":"candidate.tgz"}]');
}`,
  );
  vi.spyOn(targets, "resolveTarget").mockResolvedValue({
    kind: "package",
    version: "2026.11.21",
    spec: archive,
    engines: {},
  });
  vi.spyOn(serviceConversion, "stageReleaseService").mockImplementation(async () => {
    expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toHaveLength(1);
    throw new Error("fixture service staging failed");
  });
  try {
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot,
        runningVersion: "2026.11.20",
        channel: "stable",
        node,
      }),
    ).toEqual({
      status: "failed",
      reason: "update-failed",
      message: "The update failed before anything changed. The current version is still running.",
    });
    expect(serviceConversion.stageReleaseService).toHaveBeenCalledOnce();
    expect(await readTrial()).toBeNull();
    expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it("keeps a published release when the pending trial write reports a post-publication error", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { checkout } = await repository(false, ">=1", true);
  const createPending = updateStore.createTrialPending;
  vi.spyOn(updateStore, "createTrialPending").mockImplementation(async (...args) => {
    await createPending(...args);
    throw Object.assign(new Error("fixture trial directory sync failed"), { code: "EIO" });
  });
  try {
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: checkout,
        runningVersion: VERSION,
        channel: "dev",
        node,
      }),
    ).toMatchObject({ status: "failed", reason: "update-failed" });
    const trial = await readTrial();
    expect(trial).toMatchObject({ runId: run.runId, phase: "pending" });
    const release = await fs.realpath(path.resolve(resolvePrefix(), trial!.target));
    expect(await fs.stat(path.join(release, "package.json"))).toBeDefined();
    expect(
      (await exec("git", ["-C", checkout, "worktree", "list", "--porcelain"])).stdout,
    ).toContain(`worktree ${release}\n`);
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it("discards a rejected Git candidate without leaking its registration or touching another worktree", async () => {
  vi.stubEnv("HOME", root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const target = await repository(false, ">=1", {
    ok: false,
    reason: "fixture release refusal",
    surfaces: [],
  });
  const git = (...args: string[]) => exec("git", ["-C", target.checkout, ...args]);
  const unrelated = path.join(root, "unrelated");
  await git("worktree", "add", "--detach", unrelated, target.sha);
  const before = (await git("worktree", "list", "--porcelain")).stdout;
  const registrations = path.join(target.checkout, ".git", "worktrees");
  const beforeRegistrations = (await fs.readdir(registrations)).toSorted();
  const beforeManifest = await fs.readFile(path.join(unrelated, "package.json"), "utf8");
  try {
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: target.checkout,
        runningVersion: VERSION,
        channel: "dev",
        node,
      }),
    ).toMatchObject({ status: "failed", reason: "release-check-failed" });
    expect(await getUpdateRunAsync(run.runId)).toMatchObject({
      status: "failed",
      phase: "finished",
      reason: "release-check-failed",
      steps: expect.arrayContaining([
        expect.objectContaining({ step: "prepare:build", status: "completed" }),
        expect.objectContaining({ step: "candidate-release-check", status: "failed" }),
      ]),
    });
    expect(await readTrial()).toBeNull();
    expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
    expect((await git("worktree", "list", "--porcelain")).stdout).toBe(before);
    expect((await fs.readdir(registrations)).toSorted()).toEqual(beforeRegistrations);
    expect(await fs.readFile(path.join(unrelated, "package.json"), "utf8")).toBe(beforeManifest);
    expect((await git("status", "--porcelain")).stdout).toBe("");
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it.each(["normal", "bare"])(
  "records the cause of a long %s preparation exception",
  async (header) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    try {
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const token = "sk-abcdefghijklmnopqrstuv";
      const error = new Error(`preparation lock failed; Authorization: Bearer ${token}`);
      error.stack = `${header === "bare" ? "Error" : `Error: ${error.message}`}\n    at acquirePreparationLock\n${"    at prepareCaller\n".repeat(100)}`;
      vi.spyOn(fs, "mkdir").mockRejectedValueOnce(error);
      expect(
        await prepareUpdate({
          runId: run.runId,
          runningRoot: root,
          runningVersion: VERSION,
          channel: "dev",
        }),
      ).toMatchObject({ status: "failed" });
      const runs = await listUpdateRunsAsync();
      expect(runs).toEqual([
        expect.objectContaining({ runId: run.runId, status: "failed", phase: "finished" }),
      ]);
      const detail = runs[0]?.steps.find((step) => step.step === "outcome")?.detail;
      expect(detail).toContain("preparation lock failed");
      expect(detail).toContain("at acquirePreparationLock");
      expect(detail).not.toContain(token);
      expect(detail?.length).toBeLessThanOrEqual(1024);
      expect(await readTrial()).toBeNull();
    } finally {
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
    }
  },
);

it("does not publish a trial when preparation outcome bookkeeping throws", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { checkout } = await repository(false, ">=1", true);
  const before = (await exec("git", ["-C", checkout, "worktree", "list", "--porcelain"])).stdout;
  const recordPhase = updateWrites.recordUpdateRunPhaseAsync;
  vi.spyOn(updateWrites, "recordUpdateRunPhaseAsync").mockImplementation((id, phase, ...rest) =>
    phase === "activating"
      ? Promise.reject(new Error("preparation outcome bookkeeping failed"))
      : recordPhase(id, phase, ...rest),
  );
  try {
    openOpenClawStateDatabase({ env: process.env });
    const run = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: checkout,
        runningVersion: VERSION,
        channel: "dev",
        node,
      }),
    ).toMatchObject({
      status: "failed",
      message: "The update failed before anything changed. The current version is still running.",
    });
    expect(await getUpdateRunAsync(run.runId)).toMatchObject({
      status: "failed",
      phase: "finished",
    });
    expect(await readTrial()).toBeNull();
    expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
    expect((await exec("git", ["-C", checkout, "worktree", "list", "--porcelain"])).stdout).toBe(
      before,
    );
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it("preserves an over-budget preparer's custody and running record", async ({ signal }) => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const { checkout } = await repository(false, ">=1", true);
  openOpenClawStateDatabase({ env: process.env });
  const first = await createUpdateRunAsync({ trigger: "cli" });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const recordPhase = updateWrites.recordUpdateRunPhaseAsync;
  vi.spyOn(updateWrites, "recordUpdateRunPhaseAsync").mockImplementation(
    async (id, phase, ...rest) => {
      const result = await recordPhase(id, phase, ...rest);
      if (id === first.runId && phase === "validating") {
        entered.resolve();
        await resume.promise;
      }
      return result;
    },
  );
  const acquireLock = updateStore.acquireUpdateLock;
  // Expire the advisory lock budget without changing worker admission clocks.
  vi.spyOn(updateStore, "acquireUpdateLock").mockImplementationOnce((input, prefix) =>
    acquireLock({ ...input, deadlineMs: 0 }, prefix),
  );
  const preparing = prepareUpdate({
    runId: first.runId,
    runningRoot: checkout,
    runningVersion: VERSION,
    channel: "dev",
    node,
    timeoutMs: 60_000,
  });
  try {
    await withinTest(
      Promise.race([
        entered.promise,
        preparing.then(() => {
          throw new Error("Preparation ended before candidate validation");
        }),
      ]),
      signal,
    );
    const held = await updateStore.readUpdateLock();
    expect(held).toMatchObject({ runId: first.runId, deadlineMs: 0, dead: false });
    expect(held?.startedAt).toBeLessThan(Date.now());
    const second = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await prepareUpdate({
        runId: second.runId,
        runningRoot: checkout,
        runningVersion: VERSION,
        channel: "dev",
        node,
      }),
    ).toMatchObject({ status: "failed", reason: "update-running" });
    expect(await getUpdateRunAsync(first.runId)).toMatchObject({ status: "running" });
  } finally {
    resume.resolve();
    await preparing;
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});

it("refuses a trial published before the preparation lock is acquired", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  try {
    openOpenClawStateDatabase({ env: process.env });
    const trialRun = await createUpdateRunAsync({ trigger: "cli" });
    const preparingRun = await createUpdateRunAsync({ trigger: "cli" });
    const mkdir = fs.mkdir;
    vi.spyOn(fs, "mkdir").mockImplementationOnce(async (...args) => {
      await createTrialPending({
        runId: trialRun.runId,
        target: "releases/new/openclaw",
        previous: "releases/old/openclaw",
        version: VERSION,
      });
      return await mkdir(...args);
    });
    expect(
      await prepareUpdate({
        runId: preparingRun.runId,
        runningRoot: root,
        runningVersion: VERSION,
        channel: "dev",
      }),
    ).toMatchObject({
      status: "failed",
      reason: "update-running",
      message: expect.stringContaining("Another update is switching releases"),
    });
    expect(await readTrial()).toMatchObject({ runId: trialRun.runId, phase: "pending" });
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  }
});
