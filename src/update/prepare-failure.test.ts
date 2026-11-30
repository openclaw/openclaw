import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import * as updateWrites from "../infra/update-run-write.async.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { VERSION } from "../version.js";
import { node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import { createTrialPending, readTrial } from "./store.js";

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
      vi.spyOn(fs, "link").mockRejectedValue(error);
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
    ).toMatchObject({ status: "failed" });
    expect(await getUpdateRunAsync(run.runId)).toMatchObject({
      status: "failed",
      phase: "finished",
    });
    expect(await readTrial()).toBeNull();
  } finally {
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
    const link = fs.link;
    vi.spyOn(fs, "link").mockImplementationOnce(async (source, destination) => {
      await createTrialPending({
        runId: trialRun.runId,
        target: "releases/new/openclaw",
        previous: "releases/old/openclaw",
        version: VERSION,
      });
      return await link(source, destination);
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
