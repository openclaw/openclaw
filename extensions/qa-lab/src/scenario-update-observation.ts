import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { hasNodeErrorCode } from "openclaw/plugin-sdk/path-existence-runtime";
import { z } from "zod";
import { assertServingUpdate } from "../update-oracle.js";
import { waitForQaTransportCondition } from "./qa-transport.js";
import type { QaSuiteRuntimeEnv } from "./suite-runtime-types.js";

const candidateIdentity = z.object({ version: z.string().min(1), buildId: z.string().min(1) });
const trialRecord = z.object({
  runId: z.string().min(1),
  buildId: z.string().optional(),
  phase: z.string(),
  outcome: z.object({ status: z.string() }).optional(),
});

export async function observeQaGatewayUpdate(
  gateway: Pick<QaSuiteRuntimeEnv["gateway"], "runtimeEnv" | "call" | "evidenceIdentity">,
) {
  const stateDir = gateway.runtimeEnv.OPENCLAW_STATE_DIR;
  assert(stateDir, "No isolated Gateway state directory for update verification");
  const trialFile = path.join(stateDir, "git-install", "releases", ".trial");
  const readTrial = async () => {
    try {
      return trialRecord.parse(JSON.parse(await fs.readFile(trialFile, "utf8")));
    } catch (error) {
      if (hasNodeErrorCode(error, "ENOENT")) {
        return null;
      }
      throw error;
    }
  };
  const before = await readTrial();
  const previous = gateway.evidenceIdentity;
  return async (options: { deadlineMs: number; expected?: "rollback" | "preparation" }) => {
    let trial = await readTrial();
    if (!trial || (trial.runId === before?.runId && trial.phase === before.phase)) {
      assert(!options.expected, "No new release trial for the expected update outcome");
      return;
    }
    const runId = trial.runId;
    if (options.expected !== "preparation" && !["committed", "rolled-back"].includes(trial.phase)) {
      trial = await waitForQaTransportCondition(
        async () => {
          const next = await readTrial();
          assert.equal(next?.runId, runId, "Launcher replaced the observed update trial");
          return next && ["committed", "rolled-back"].includes(next.phase) ? next : null;
        },
        options.deadlineMs - Date.now(),
        250,
        () => "Update trial did not settle",
      );
    }
    if (options.expected !== "rollback") {
      assert.notEqual(trial.phase, "rolled-back", "Update trial rolled back");
    }
    const archive = gateway.runtimeEnv.OPENCLAW_CURRENT_PACKAGE_TGZ;
    assert(archive, "Cannot verify this update without the selected candidate package");
    const { stdout } = await promisify(execFile)(
      "tar",
      ["-xOf", archive, "package/dist/build-info.json"],
      { timeout: Math.max(1, options.deadlineMs - Date.now()) },
    );
    const candidate = candidateIdentity.parse(JSON.parse(stdout));
    if (options.expected === "rollback") {
      assert.equal(trial.buildId, candidate.buildId, "Launcher rolled back a different candidate");
      assert.equal(trial.phase, "rolled-back", "Expected an update rollback");
      assert.equal(trial.outcome?.status, "rolled-back", "Missing expected rollback outcome");
      await gateway.call("health", {}, { deadlineMs: options.deadlineMs });
      assert(previous?.buildId, "No previous serving build for expected rollback");
      assert.equal(
        gateway.evidenceIdentity?.buildId,
        previous.buildId,
        "Rollback did not restore the serving build",
      );
      assert.equal(
        gateway.evidenceIdentity?.version,
        previous.version,
        "Rollback did not restore the serving version",
      );
      return;
    }
    if (options.expected === "preparation") {
      assert.equal(trial.phase, "pending", "Expected a prepared release, not an activated update");
      assert.equal(trial.buildId, candidate.buildId, "Updater prepared a different build");
      return;
    }
    await gateway.call("health", {}, { deadlineMs: options.deadlineMs });
    assertServingUpdate(candidate.buildId, gateway.evidenceIdentity?.buildId, trial);
    assert.equal(
      gateway.evidenceIdentity?.version,
      candidate.version,
      "Gateway is not serving the candidate version",
    );
  };
}
