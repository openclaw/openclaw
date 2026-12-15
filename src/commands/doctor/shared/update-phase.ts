import { isTruthyEnvValue } from "../../../infra/env.js";
import { VERSION } from "../../../version.js";

export const UPDATE_IN_PROGRESS_ENV = "OPENCLAW_UPDATE_IN_PROGRESS";
export const DOCTOR_SQLITE_NOCOW_REPAIR_ENV = "OPENCLAW_DOCTOR_SQLITE_NOCOW_REPAIR";
export const UPDATE_POST_CORE_CONVERGENCE_ENV = "OPENCLAW_UPDATE_POST_CORE_CONVERGENCE";
export const UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR_ENV =
  "OPENCLAW_UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR";
export const UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE_ENV =
  "OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE";
export const UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION_ENV =
  "OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION";
export const UPDATE_PARENT_RUNS_POST_ACTIVATION_INSPECTIONS_ENV =
  "OPENCLAW_UPDATE_PARENT_RUNS_POST_ACTIVATION_INSPECTIONS";
export const UPDATE_POST_ACTIVATION_INSPECTIONS_REPORT_MODE = "reported-checks";

export function isUpdateDoctorInspectionReportMode(env: NodeJS.ProcessEnv): boolean {
  return (
    env[UPDATE_PARENT_RUNS_POST_ACTIVATION_INSPECTIONS_ENV] ===
    UPDATE_POST_ACTIVATION_INSPECTIONS_REPORT_MODE
  );
}

export function resolvePostCoreConvergenceEnv(
  env: NodeJS.ProcessEnv | undefined,
  compatibilityHostVersion?: string,
): NodeJS.ProcessEnv {
  return {
    ...env,
    OPENCLAW_COMPATIBILITY_HOST_VERSION: compatibilityHostVersion ?? VERSION,
    [UPDATE_POST_CORE_CONVERGENCE_ENV]: "1",
  };
}

function isExplicitOptOutEnvValue(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase() ?? "";
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

export function shouldSkipLegacyUpdateDoctorConfigWrite(env: NodeJS.ProcessEnv): boolean {
  return (
    isExplicitOptOutEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS) &&
    !isExplicitOptOutEnvValue(env[UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE_ENV])
  );
}

export function isUpdateDoctorLintPass(env: NodeJS.ProcessEnv): boolean {
  return (
    isTruthyEnvValue(env[UPDATE_IN_PROGRESS_ENV]) ||
    isPostCoreConvergencePass(env) ||
    isTruthyEnvValue(env[UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE_ENV])
  );
}

export function isUpdatePackageSwapInProgress(env: NodeJS.ProcessEnv): boolean {
  return !isPostCoreConvergencePass(env) && isTruthyEnvValue(env[UPDATE_IN_PROGRESS_ENV]);
}

export function shouldDeferConfiguredPluginInstallRepair(env: NodeJS.ProcessEnv): boolean {
  return (
    isUpdatePackageSwapInProgress(env) &&
    (isTruthyEnvValue(env[UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR_ENV]) ||
      isTruthyEnvValue(env[UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE_ENV]))
  );
}

export function isLegacyParentWritableUpdateDoctorPass(env: NodeJS.ProcessEnv): boolean {
  return (
    isUpdatePackageSwapInProgress(env) &&
    isTruthyEnvValue(env[UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE_ENV]) &&
    !isTruthyEnvValue(env[UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR_ENV])
  );
}

export function isPostCoreConvergencePass(env: NodeJS.ProcessEnv): boolean {
  return isTruthyEnvValue(env[UPDATE_POST_CORE_CONVERGENCE_ENV]);
}
