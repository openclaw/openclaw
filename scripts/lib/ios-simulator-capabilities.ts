import {
  OperationError,
  operationError,
  type Arm,
  type TrialDependencies,
} from "../ios-release-e2e.js";
import { requireExactTestResults, summarizeTestResultShape } from "./ios-test-results.mjs";

export function resolveCapabilityExecutionBudget(
  deadline: string | undefined,
  now = Date.now(),
): number {
  const maximum = 75 * 60_000;
  if (deadline === undefined) {
    return maximum;
  }
  if (!/^[0-9]{1,16}$/u.test(deadline)) {
    throw new OperationError("native-test", "unsupported");
  }
  const epoch = Number(deadline);
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(now)) {
    throw new OperationError("native-test", "unsupported");
  }
  const remaining = epoch - now;
  if (remaining <= 0) {
    throw new OperationError("native-test", "timeout");
  }
  return Math.min(maximum, remaining);
}

export const IOS_SIMULATOR_CAPABILITY_SUITE = "OpenClawUITests/SimulatorCapabilityFidelityUITests";
export const IOS_SIMULATOR_CAPABILITY_TESTS = [
  `${IOS_SIMULATOR_CAPABILITY_SUITE}/testNetworkPathAndLoopback`,
  `${IOS_SIMULATOR_CAPABILITY_SUITE}/testNotificationCenterDeliveryAndRemoval`,
] as const;

export async function runSimulatorCapabilities(dependencies: TrialDependencies) {
  const trials: {
    arm: Arm;
    status: "passed" | "failed";
    cleanup: "passed" | "failed";
    tests: { testIdentifier: string; testResult: string }[];
    errors: string[];
    diagnostics: OperationError["diagnostic"][];
    resultValidation?: {
      reason: string;
      summary: ReturnType<typeof summarizeTestResultShape>;
    };
  }[] = [];
  for (const arm of ["stock", "simslim"] as const) {
    if (dependencies.signal.aborted) {
      break;
    }
    const trial: (typeof trials)[number] = {
      arm,
      status: "failed",
      cleanup: "failed",
      tests: [],
      errors: [],
      diagnostics: [],
    };
    trials.push(trial);
    let resources: Awaited<ReturnType<TrialDependencies["create"]>> | undefined;
    try {
      resources = await dependencies.create(arm, trials.length);
      if (!resources.testCapabilities) {
        throw new Error("capability-runner-required");
      }
      await resources.prepare();
      const results = await resources.testCapabilities();
      try {
        trial.tests = requireExactTestResults(results, IOS_SIMULATOR_CAPABILITY_TESTS);
      } catch (error) {
        const reasons = new Set([
          "invalid-json-object",
          "invalid-test-children",
          "missing-test-nodes",
          "test-skipped",
          "test-identity-or-result",
          "failed-test-child",
          "repeated-test",
        ]);
        trial.resultValidation = {
          reason:
            error instanceof Error && reasons.has(error.message) ? error.message : "unclassified",
          summary: summarizeTestResultShape(results, IOS_SIMULATOR_CAPABILITY_TESTS),
        };
        throw error;
      }
      trial.status = "passed";
    } catch (error) {
      const failure =
        error instanceof OperationError ? error : operationError("native-test", error);
      trial.errors.push(failure.message);
      trial.diagnostics.push(failure.diagnostic);
    } finally {
      try {
        if (resources) {
          await resources.cleanup();
          trial.cleanup = "passed";
        }
      } catch (error) {
        trial.errors.push(operationError("cleanup", error).message);
        trial.status = "failed";
      }
    }
    if (trial.status !== "passed" || trial.cleanup !== "passed") {
      break;
    }
  }
  return {
    kind: "simulator-capabilities" as const,
    complete: trials.length === 2 && trials.every((trial) => trial.status === "passed"),
    trials,
  };
}
