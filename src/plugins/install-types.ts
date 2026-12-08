import type { PluginInstallRecord } from "../config/types.plugins.js";
import type { NpmSpecResolution } from "../infra/npm-registry-spec.js";
import type { InstallPolicySource } from "../security/install-policy.js";
import type { PluginInstallArtifactInspection } from "./install-artifact-inspection.js";
import type { InstallSafetyOverrides } from "./install-security-scan.js";
import type { InstallPolicyWarningDetails } from "./install-security-scan.types.js";
import type { PackageManifest as PluginPackageManifest, PluginManifestSetup } from "./manifest.js";

export type PluginInstallLogger = import("../infra/install-progress.js").InstallActivityObserver & {
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

export type PackageManifest = PluginPackageManifest & {
  peerDependencies?: Record<string, string>;
};

export const PLUGIN_INSTALL_ERROR_CODE = {
  CONFIG_MUTATION_BLOCKED: "config_mutation_blocked",
  INVALID_NPM_SPEC: "invalid_npm_spec",
  INVALID_MIN_HOST_VERSION: "invalid_min_host_version",
  UNKNOWN_HOST_VERSION: "unknown_host_version",
  INCOMPATIBLE_HOST_VERSION: "incompatible_host_version",
  INCOMPATIBLE_PLUGIN_API: "incompatible_plugin_api",
  INVALID_PLUGIN_API: "invalid_plugin_api",
  MISSING_OPENCLAW_EXTENSIONS: "missing_openclaw_extensions",
  MISSING_PLUGIN_MANIFEST: "missing_plugin_manifest",
  EMPTY_OPENCLAW_EXTENSIONS: "empty_openclaw_extensions",
  INVALID_OPENCLAW_EXTENSIONS: "invalid_openclaw_extensions",
  NPM_METADATA_FAILURE: "npm_metadata_failure",
  NPM_PACKAGE_NOT_FOUND: "npm_package_not_found",
  RELEASE_COHORT_UNAVAILABLE: "release_cohort_unavailable",
  PLUGIN_ID_MISMATCH: "plugin_id_mismatch",
  SECURITY_SCAN_BLOCKED: "security_scan_blocked",
  SECURITY_SCAN_FAILED: "security_scan_failed",
  UNSUPPORTED_PLAIN_FILE_PLUGIN: "unsupported_plain_file_plugin",
} as const;

export type PluginInstallErrorCode =
  (typeof PLUGIN_INSTALL_ERROR_CODE)[keyof typeof PLUGIN_INSTALL_ERROR_CODE];

export type InstallPluginResult =
  | {
      ok: true;
      pluginId: string;
      targetDir: string;
      manifestName?: string;
      version?: string;
      extensions: string[];
      setup?: PluginManifestSetup;
      artifactInspection?: PluginInstallArtifactInspection;
      /** Only the native preparation operation returns this non-published outcome. */
      outcome?: "prepared";
      npmResolution?: NpmSpecResolution;
    }
  | {
      ok: false;
      error: string;
      code?: PluginInstallErrorCode;
      installPolicyWarning?: InstallPolicyWarningDetails;
    };

export type PluginInstallFailureResult = Extract<InstallPluginResult, { ok: false }>;

export type { NpmIntegrityDriftPayload as PluginNpmIntegrityDriftParams } from "../infra/npm-integrity.js";

export type PluginInstallPolicyRequest = {
  kind: "plugin-dir" | "plugin-archive" | "plugin-npm" | "plugin-git";
  requestedSpecifier?: string;
  source?: InstallPolicySource;
};

export type PluginInstallArtifactConsentRequest = {
  pluginId: string;
  currentArtifactDir?: string;
  stagedArtifactDir: string;
  mode: "install" | "update";
  /** Source facts supplied by the installer after validating the staged artifact. */
  sourceRecord?: PluginInstallRecord;
};

export type PluginInstallArtifactConsentHandler = (
  request: PluginInstallArtifactConsentRequest,
) => Promise<void>;

export type PluginInstallArtifactCallbacks = {
  onPluginArtifactInspect?: PluginInstallArtifactConsentHandler;
  /** Accepts the inert staged copy before its dependencies are prepared. */
  onPluginArtifactAccept?: PluginInstallArtifactConsentHandler;
  onBeforePluginArtifactCommit?: PluginInstallArtifactConsentHandler;
  beforePersistentApply?: () => void;
};

export type PackageInstallCommonParams = InstallSafetyOverrides &
  PluginInstallArtifactCallbacks & {
    extensionsDir?: string;
    npmDir?: string;
    timeoutMs?: number;
    workTimeoutMs?: number | null;
    logger?: PluginInstallLogger;
    mode?: "install" | "update";
    dryRun?: boolean;
    expectedPluginId?: string;
    requirePluginManifest?: boolean;
    allowSourceTypeScriptEntries?: boolean;
    installPolicyRequest?: PluginInstallPolicyRequest;
  };

export type InternalPackageInstallCommonParams = PackageInstallCommonParams & {
  onEffectiveMode?: (mode: "install" | "update") => void;
  prepareOnly?: boolean;
  repairDependencies?: Record<string, string>;
};

/**
 * Detects npm failures caused by a target that is not published, as opposed to a
 * broken install. Channel-aware installs use this to widen the selector instead
 * of failing when the requested release has no artifact.
 */
export function isUnavailableNpmTarget(result: { ok: false; code?: string }): boolean {
  // Only the target lookup owns absence. Later failures can quote arbitrary
  // package names, including npm error words, without authorizing fallback.
  return result.code === PLUGIN_INSTALL_ERROR_CODE.NPM_PACKAGE_NOT_FOUND;
}
