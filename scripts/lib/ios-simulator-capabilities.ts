import {
  OperationError,
  operationError,
  type Arm,
  type TrialDependencies,
} from "../ios-release-e2e.js";
import { requireExactTestResults, summarizeTestResultShape } from "./ios-test-results.mjs";

export const IOS_SIMULATOR_CAPABILITY_SUITE = "OpenClawTests/SimulatorCapabilityFidelityTests";
export const IOS_SIMULATOR_CAPABILITY_TESTS = [
  `${IOS_SIMULATOR_CAPABILITY_SUITE}/network path and loopback`,
  `${IOS_SIMULATOR_CAPABILITY_SUITE}/notification center delivery and removal`,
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
        trial.tests = requireExactTestResults(
          results,
          IOS_SIMULATOR_CAPABILITY_TESTS,
          "Unit test bundle",
        );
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
