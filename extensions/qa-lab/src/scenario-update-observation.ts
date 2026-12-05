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
const runResponse = z.object({
  run: z
    .object({
      runId: z.string(),
      phase: z.string(),
      status: z.string(),
      reason: z.string().nullish(),
    })
    .nullable(),
});
const trialRecord = z.object({
  runId: z.string().min(1),
  buildId: z.string().optional(),
  phase: z.string(),
  outcome: z.object({ status: z.string() }).optional(),
});

export async function observeQaGatewayUpdate(
  gateway: Pick<
    QaSuiteRuntimeEnv["gateway"],
    "runtimeEnv" | "call" | "evidenceIdentity" | "acceptedUpdateRunIds"
  >,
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
  const start = gateway.acceptedUpdateRunIds?.length ?? 0;
  return async (options: {
    deadlineMs: number;
    expected?: "activation" | "rollback" | "preparation";
  }) => {
    const readFreshTrial = async () => {
      const trial = await readTrial();
      return trial?.runId === before?.runId && trial?.phase === before?.phase ? null : trial;
    };
    const first = await readFreshTrial();
    const accepted = gateway.acceptedUpdateRunIds?.slice(start) ?? [];
    if (!first && !accepted.length) {
      assert(!options.expected, "No new release trial for the expected update outcome");
      return;
    }
    const { trial } = await waitForQaTransportCondition(
      async () => {
        let current = await readFreshTrial();
        for (const id of accepted) {
          if (
            current?.runId === id &&
            (options.expected === "preparation" || current.phase === "rolled-back")
          ) {
            continue;
          }
          // update.run acknowledges admission before staging. Only follow requests in this attempt.
          const { run } = runResponse.parse(
            await gateway.call(
              "update.runs.get",
              { runId: id },
              { deadlineMs: options.deadlineMs },
            ),
          );
          if (!run || run.phase !== "finished") {
            return null;
          }
          assert.equal(run.runId, id, "Gateway returned a different update run");
          // The launcher can finish between our first filesystem read and the terminal RPC response.
          current = await readFreshTrial();
          if (run.status === "skipped" && run.reason === "already-current") {
            assert.notEqual(current?.runId, id, "Already-current update started a release trial");
            continue;
          }
          assert(
            current?.runId === id,
            `Update ${id} ${run.status} without a matching launcher trial`,
          );
          if (current.phase !== "rolled-back") {
            assert.equal(run.status, "succeeded", `Update ${id} did not succeed`);
          }
        }
        if (first) {
          assert.equal(current?.runId, first.runId, "Launcher replaced the observed update trial");
        }
        if (!current) {
          assert(!options.expected, "No new release trial for the expected update outcome");
        }
        if (
          !current ||
          options.expected === "preparation" ||
          ["committed", "rolled-back"].includes(current.phase)
        ) {
          return { trial: current };
        }
        return null;
      },
      options.deadlineMs - Date.now(),
      250,
      () => "Update did not settle",
    );
    if (options.expected !== "rollback") {
      assert.notEqual(trial?.phase, "rolled-back", "Update trial rolled back");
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
      assert(trial, "Missing expected rollback trial");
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
      assert(trial, "Missing expected preparation trial");
      assert.equal(trial.phase, "pending", "Expected a prepared release, not an activated update");
      assert.equal(trial.buildId, candidate.buildId, "Updater prepared a different build");
      return;
    }
    await gateway.call("health", {}, { deadlineMs: options.deadlineMs });
    assertServingUpdate(candidate.buildId, gateway.evidenceIdentity?.buildId, trial ?? undefined);
    assert.equal(
      gateway.evidenceIdentity?.version,
      candidate.version,
      "Gateway is not serving the candidate version",
    );
  };
}
