import { createLazyRuntimeMethodBinder } from "../shared/lazy-runtime.js";
import type { InstallPolicyWarningDetails } from "./install-security-scan.types.js";
export type {
  InstallSafetyOverrides,
  SkillInstallSpecMetadata,
} from "./install-security-scan.types.js";

export type InstallSecurityScanResult = {
  blocked?: {
    code?: "security_scan_blocked" | "security_scan_failed";
    reason: string;
    installPolicyWarning?: InstallPolicyWarningDetails;
  };
};

const bindInstallSecurityScanRuntime = createLazyRuntimeMethodBinder(
  () => import("./install-security-scan.runtime.js"),
);

export const scanBundleInstallSource = bindInstallSecurityScanRuntime(
  (runtime) => runtime.scanBundleInstallSourceRuntime,
);

export const scanPackageInstallSource = bindInstallSecurityScanRuntime(
  (runtime) => runtime.scanPackageInstallSourceRuntime,
);

export const scanInstalledPackageDependencyTree = bindInstallSecurityScanRuntime(
  (runtime) => runtime.scanInstalledPackageDependencyTreeRuntime,
);

export const preflightPluginNpmInstallPolicy = bindInstallSecurityScanRuntime(
  (runtime) => runtime.preflightPluginNpmInstallPolicyRuntime,
);

export const preflightPluginGitInstallPolicy = bindInstallSecurityScanRuntime(
  (runtime) => runtime.preflightPluginGitInstallPolicyRuntime,
);

export const evaluateSkillInstallPolicy = bindInstallSecurityScanRuntime(
  (runtime) => runtime.evaluateSkillInstallPolicyRuntime,
);
