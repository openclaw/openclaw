import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { hasNodeErrorCode } from "openclaw/plugin-sdk/path-existence-runtime";
import { z } from "zod";
import { assertServingUpdate } from "../update-oracle.js";
import type { QaSuiteRuntimeEnv } from "./suite-runtime-types.js";

const trialRecord = z.object({
  runId: z.string().min(1),
  version: z.string().min(1),
  buildId: z.string().optional(),
  phase: z.string(),
  outcome: z.object({ status: z.string() }).optional(),
});

export async function observeQaGatewayUpdate(gateway: QaSuiteRuntimeEnv["gateway"]) {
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
  const previousBuildId = gateway.evidenceIdentity?.buildId;
  return async (expectsRollback: boolean) => {
    const trial = await readTrial();
    if (!trial || (trial.runId === before?.runId && trial.phase === before.phase)) {
      return;
    }
    const servingBuildId = gateway.evidenceIdentity?.buildId;
    if (expectsRollback && trial.phase === "rolled-back") {
      assert.equal(trial.outcome?.status, "rolled-back", "Missing expected rollback outcome");
      assert(previousBuildId, "No previous serving build for expected rollback");
      assert.equal(servingBuildId, previousBuildId, "Rollback did not restore the serving build");
      return;
    }
    assertServingUpdate(trial.buildId, servingBuildId, trial);
    assert.equal(
      gateway.evidenceIdentity?.version,
      trial.version,
      "Gateway is not serving the candidate version",
    );
  };
}
