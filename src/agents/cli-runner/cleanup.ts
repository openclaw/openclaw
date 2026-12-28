import { formatErrorMessage, toErrorObject } from "../../infra/errors.js";
import { recordModelFallbackStop } from "../failover-error.js";
import { runOwnedAgentCleanup } from "../run-cleanup-timeout.js";
import { cliBackendLog } from "./log.js";
import type { RunCliAgentParams } from "./types.js";

export function sequenceCliCleanups(
  ...cleanups: Array<(() => void | Promise<void>) | undefined>
): (() => Promise<void>) | undefined {
  return cleanups.reduceRight<(() => Promise<void>) | undefined>((remaining, cleanup) => {
    if (!cleanup) {
      return remaining;
    }
    return async () => {
      try {
        await cleanup();
      } finally {
        await remaining?.();
      }
    };
  }, undefined);
}

export async function runCliCleanup(
  params: Pick<RunCliAgentParams, "runId" | "sessionId" | "oneShotCliRun">,
  step: string,
  cleanup: () => Promise<void>,
  settlement?: "required",
): Promise<void> {
  try {
    await runOwnedAgentCleanup({ ...params, step, cleanup, settlement, log: cliBackendLog });
  } catch (error) {
    if (settlement !== "required") {
      throw error;
    }
    const failure = toErrorObject(error, "CLI resource cleanup failed");
    recordModelFallbackStop(failure);
    throw failure;
  }
}

export function preserveCliRequiredCleanupStop(error: unknown): Error {
  const failure = error instanceof Error ? error : new Error(formatErrorMessage(error));
  recordModelFallbackStop(failure);
  return failure;
}

export async function throwCliPreparationFailure(
  params: Pick<RunCliAgentParams, "runId" | "sessionId" | "oneShotCliRun">,
  error: unknown,
  cleanup: (() => void | Promise<void>) | undefined,
): Promise<never> {
  try {
    await runCliCleanup(
      params,
      "cli-prepare-failure",
      async () => {
        await cleanup?.();
      },
      "required",
    );
  } catch (cleanupError) {
    cliBackendLog.warn(`cli backend cleanup after prepare failure failed: ${String(cleanupError)}`);
    throw preserveCliRequiredCleanupStop(error);
  }
  throw error;
}
