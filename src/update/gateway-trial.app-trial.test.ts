import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as updateWrites from "../infra/update-run-write.async.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { VERSION } from "../version.js";
import { announceReady } from "./gateway-trial.js";
import { readTrial, writeTrial, type Trial } from "./store.js";

let state: string | undefined;

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (state) {
    await fs.rm(state, { recursive: true, force: true });
  }
});

it("settles an app-published trial that has no update run", async () => {
  state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-app-trial-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
  openOpenClawStateDatabase({ env: process.env });
  const recordVerification = vi.spyOn(updateWrites, "recordUpdateRunVerificationAsync");
  // The app reports its own update; the launcher recorded a run ID only for the restore journal.
  const trial: Trial = {
    v: 2,
    runId: "app-run",
    phase: "committed",
    target: "../runtime/new/lib/node_modules/openclaw",
    previous: "../runtime/old/lib/node_modules/openclaw",
    version: VERSION,
    attempts: 1,
    createdAt: Date.now(),
    outcome: { status: "succeeded", at: Date.now() },
  };
  await writeTrial(trial);
  await expect(announceReady(null)).resolves.toBeUndefined();
  expect(recordVerification).not.toHaveBeenCalled();
  expect(await readTrial()).toEqual(trial);
});
