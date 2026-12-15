import {
  OperationError,
  operationError,
  type Arm,
  type TrialDependencies,
} from "../ios-release-e2e.js";
import { requireExactTestResults } from "./ios-test-results.mjs";

export const IOS_SIMULATOR_CAPABILITY_TESTS = [
  "OpenClawTests/SimulatorCapabilityFidelityTests/network path and loopback",
  "OpenClawTests/SimulatorCapabilityFidelityTests/notification center delivery and removal",
] as const;

export async function runSimulatorCapabilities(dependencies: TrialDependencies) {
  const trials: {
    arm: Arm;
    status: "passed" | "failed";
    cleanup: "passed" | "failed";
    tests: { testIdentifier: string; testResult: string }[];
    errors: string[];
    diagnostics: OperationError["diagnostic"][];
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
      trial.tests = requireExactTestResults(
        await resources.testCapabilities(),
        IOS_SIMULATOR_CAPABILITY_TESTS,
        "Unit test bundle",
      );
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
