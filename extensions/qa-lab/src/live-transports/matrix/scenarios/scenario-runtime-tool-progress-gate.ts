import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  MATRIX_QA_TOOL_PROGRESS_MENTION_GATE_DIRECTORY,
  type MatrixQaScenarioContext,
} from "./scenario-runtime-shared.js";

const MATRIX_QA_GATE_POLL_INTERVAL_MS = 50;

async function waitForMatrixMentionProgressGateConsumption(gatePath: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      await stat(gatePath);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return true;
      }
      throw error;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(MATRIX_QA_GATE_POLL_INTERVAL_MS);
  }
}

export async function prepareMatrixMentionProgressGate(
  context: Pick<MatrixQaScenarioContext, "gatewayWorkspaceDir" | "timeouts">,
  opts: { consumeTimeoutMs?: number } = {},
) {
  if (!context.gatewayWorkspaceDir) {
    throw new Error("Matrix mention-safety progress requires a Gateway workspace directory.");
  }
  const gatePath = path.join(
    context.gatewayWorkspaceDir,
    MATRIX_QA_TOOL_PROGRESS_MENTION_GATE_DIRECTORY,
  );
  await rm(gatePath, { force: true, recursive: true });
  let closed = false;
  let consumptionPromise: Promise<boolean> | undefined;
  const waitForConsumption = () =>
    (consumptionPromise ??= mkdir(gatePath).then(() =>
      waitForMatrixMentionProgressGateConsumption(
        gatePath,
        opts.consumeTimeoutMs ??
          resolveTimeoutMs("plugin.qa-lab.matrix.tool-progress.gate-consume", 5_000, context),
      ),
    ));
  const release = async () => {
    if (closed) {
      throw new Error("Matrix mention progress gate has already been cleaned up.");
    }
    if (!(await waitForConsumption())) {
      await rm(gatePath, { force: true, recursive: true });
      throw new Error("Matrix mention progress command did not consume its release gate.");
    }
  };
  const cleanup = async () => {
    if (closed) {
      return;
    }
    closed = true;
    try {
      await waitForConsumption();
    } finally {
      await rm(gatePath, { force: true, recursive: true });
    }
  };
  return {
    release,
    cleanup,
    [Symbol.asyncDispose]: cleanup,
  };
}
