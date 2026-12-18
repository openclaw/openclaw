import type { UPDATE_GLOBAL_PERMISSION_REASON } from "../shared/update-outcome.js";
import type { LocalPackageOverridesResult } from "./package-local-overrides.js";
import type { PackageRefusalCode } from "./package-update-refusal.js";
import type { UpdateRecovery } from "./update-recovery.js";
import type { UpdateStepResult } from "./update-step-result.js";

export type PackageUpdateStepsResult = {
  localOverrides?: LocalPackageOverridesResult;
  reason?: "already-current" | typeof UPDATE_GLOBAL_PERMISSION_REASON | PackageRefusalCode;
  steps: UpdateStepResult[];
  activePackageRoot: string | null;
  afterVersion: string | null;
  failedStep: UpdateStepResult | null;
  recovery: UpdateRecovery;
};
