import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isGatewayClientRequestError } from "openclaw/plugin-sdk/gateway-runtime";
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

export async function readQaGatewayUpdateTrial(stateDir: string) {
  try {
    return trialRecord.parse(
      JSON.parse(
        await fs.readFile(path.join(stateDir, "git-install", "releases", ".trial"), "utf8"),
      ),
    );
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
}

async function readDuringQaRestart<T>(read: () => Promise<T>, deadlineMs: number, label: string) {
  const observed = await waitForQaTransportCondition(
    async () => {
      try {
        return { value: await read() };
      } catch (error) {
        const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
        if (
          cause instanceof Error &&
          (/^gateway (?:closed \((?:1000|1001|1006|1012)\):|not connected$)/u.test(cause.message) ||
            (isGatewayClientRequestError(cause) &&
              cause.gatewayCode === "UNAVAILABLE" &&
              cause.retryable))
        ) {
          return null;
        }
        throw error;
      }
    },
    deadlineMs - Date.now(),
    250,
    () => `Gateway unavailable during ${label}`,
  );
  return observed.value;
}

export async function observeQaGatewayUpdate(
  gateway: Pick<
    QaSuiteRuntimeEnv["gateway"],
    "runtimeEnv" | "call" | "evidenceIdentity" | "acceptedUpdateRunIds" | "readUpdateTrial"
  >,
) {
  const stateDir = gateway.runtimeEnv.OPENCLAW_STATE_DIR;
  assert(stateDir, "No isolated Gateway state directory for update verification");
  const readTrial = async (deadlineMs?: number) => {
    const readRemote = gateway.readUpdateTrial;
    const record = readRemote
      ? trialRecord
          .nullable()
          .parse(
            deadlineMs === undefined
              ? await readRemote()
              : await readDuringQaRestart(
                  () => readRemote({ deadlineMs }),
                  deadlineMs,
                  "release trial",
                ),
          )
      : await readQaGatewayUpdateTrial(stateDir);
    if (!record) {
      return null;
    }
    const { runId: updateId, ...trial } = record;
    return { ...trial, updateId };
  };
  const before = await readTrial();
  const previous = gateway.evidenceIdentity;
  const start = gateway.acceptedUpdateRunIds?.length ?? 0;
  return async (options: {
    deadlineMs: number;
    expected?: "activation" | "rollback" | "preparation";
  }) => {
    const readFreshTrial = async () => {
      const trial = await readTrial(options.deadlineMs);
      return trial?.updateId === before?.updateId && trial?.phase === before?.phase ? null : trial;
    };
    const first = await readFreshTrial();
    const accepted = gateway.acceptedUpdateRunIds?.slice(start) ?? [];
    if (!first && !accepted.length) {
      assert(!options.expected, "No new release trial for the expected update outcome");
      return;
    }
    // Only repeat read-only observations; update.run may already have changed the serving process.
    const readDuringRestart = async (
      method: "health" | "update.runs.get",
      params: Record<string, unknown>,
    ) => {
      return readDuringQaRestart(
        () => gateway.call(method, params, { deadlineMs: options.deadlineMs }),
        options.deadlineMs,
        method,
      );
    };
    const { trial } = await waitForQaTransportCondition(
      async () => {
        let current = await readFreshTrial();
        for (const id of accepted) {
          if (
            current?.updateId === id &&
            (options.expected === "preparation" || current.phase === "rolled-back")
          ) {
            continue;
          }
          // update.run acknowledges admission before staging. Only follow requests in this attempt.
          const { run } = runResponse.parse(
            await readDuringRestart("update.runs.get", { runId: id }),
          );
          if (!run || run.phase !== "finished") {
            return null;
          }
          assert.equal(run.runId, id, "Gateway returned a different update run");
          // The launcher can finish between our first filesystem read and the terminal RPC response.
          current = await readFreshTrial();
          if (run.status === "skipped" && run.reason === "already-current") {
            assert.notEqual(
              current?.updateId,
              id,
              "Already-current update started a release trial",
            );
            continue;
          }
          assert(
            current?.updateId === id,
            `Update ${id} ${run.status} without a matching launcher trial`,
          );
          if (current.phase !== "rolled-back") {
            assert.equal(run.status, "succeeded", `Update ${id} did not succeed`);
          }
        }
        if (first) {
          assert.equal(
            current?.updateId,
            first.updateId,
            "Launcher replaced the observed update trial",
          );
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
    await readDuringRestart("health", {});
    if (options.expected === "rollback" || options.expected === "preparation") {
      const rollback = options.expected === "rollback";
      assert(trial, "No new release trial for the expected update outcome");
      assert.equal(trial.buildId, candidate.buildId, "Launcher selected a different candidate");
      assert.equal(
        trial.phase,
        rollback ? "rolled-back" : "pending",
        "Unexpected release trial phase",
      );
      if (rollback) {
        assert.equal(trial.outcome?.status, "rolled-back", "Missing expected rollback outcome");
      }
      assert(previous?.buildId, "No previous serving build to verify");
      assert.equal(
        gateway.evidenceIdentity?.buildId,
        previous.buildId,
        "Previous build is not serving",
      );
      assert.equal(
        gateway.evidenceIdentity?.version,
        previous.version,
        "Previous version is not serving",
      );
      return;
    }
    assertServingUpdate(candidate.buildId, gateway.evidenceIdentity?.buildId, trial ?? undefined);
    assert.equal(
      gateway.evidenceIdentity?.version,
      candidate.version,
      "Gateway is not serving the candidate version",
    );
  };
}
