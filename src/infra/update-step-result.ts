import type { UpdateRecoveryStep } from "../shared/update-outcome.js";
import type {
  UpdateDoctorConfigChange,
  UpdateDoctorConfigWriteRefusal,
} from "./update-doctor-config.js";
import type { UpdateDoctorLintFinding } from "./update-doctor-lint-schema.js";
import type { PackageUpdateStepAdvisory } from "./update-doctor-result.js";
import type { UpdateFailureFact } from "./update-failure-facts.js";
import type { UpdateSnapshotCapacity } from "./update-snapshot-capacity.js";

type UpdateStepAdvisory =
  | PackageUpdateStepAdvisory
  | { kind: "candidate-runtime-unavailable" | "recoverable-maintenance"; message: string };

export type UpdateStepResult = {
  name: string;
  command: string;
  cwd: string;
  durationMs: number;
  exitCode: number | null;
  stdoutTail?: string | null;
  stderrTail?: string | null;
  signal?: NodeJS.Signals | null;
  killed?: boolean;
  outputLimitExceeded?: boolean;
  termination?: "exit" | "timeout" | "no-output-timeout" | "signal";
  advisory?: UpdateStepAdvisory;
  warnings?: string[];
  diagnostics?: string[];
  recoverySteps?: readonly UpdateRecoveryStep[];
  failureFacts?: UpdateFailureFact[];
  doctorLintFindings?: UpdateDoctorLintFinding[];
  deferredInspectionCheckIds?: string[] | null;
  configChanges?: UpdateDoctorConfigChange[];
  configWriteRefusal?: UpdateDoctorConfigWriteRefusal;
  snapshotCapacity?: UpdateSnapshotCapacity;
};
