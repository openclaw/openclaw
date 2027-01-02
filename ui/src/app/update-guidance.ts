import { classifyUpdateRunCause } from "../../../src/infra/update-run-cause.ts";
import {
  projectUpdateRunHistory,
  type UpdateRunServingIdentity,
} from "../../../src/infra/update-run-history-projection.ts";
import type { UpdateRunRecord } from "../../../src/infra/update-run-record.ts";
import { UPDATE_INSTALL_SKIP_GUIDANCE } from "../../../src/shared/update-outcome.ts";
import { t } from "../i18n/index.ts";
import { registerUpdateToastEnglish } from "../i18n/locales/en-update-toast.ts";
import { registerEnglishCatalog } from "../lib/reactive/i18n.ts";

const UPDATE_FAILURE_REASON_KEYS: Record<string, string> = {
  dirty: "updates.failureReasons.dirty",
  "no-upstream": "updates.failureReasons.noUpstream",
  "not-git-install": "updates.failureReasons.notGitInstall",
  "not-openclaw-root": "updates.failureReasons.notOpenclawRoot",
  "installation-unclassified": "updates.failureReasons.installationUnclassified",
  "prefix-not-writable": "updates.failureReasons.prefixNotWritable",
  "deps-install-failed": "updates.failureReasons.depsInstallFailed",
  "build-failed": "updates.failureReasons.buildFailed",
  "build-dirty": "updates.failureReasons.buildDirty",
  "ui-build-failed": "updates.failureReasons.uiBuildFailed",
  "global-install-failed": "updates.failureReasons.globalInstallFailed",
  "restart-disabled": "updates.failureReasons.restartDisabled",
  "launcher-node-unavailable": "updates.failureReasons.launcherNodeUnavailable",
  "restart-unavailable": "updates.failureReasons.restartUnavailable",
  "external-supervisor-update-required": "updates.failureReasons.externalSupervisorUpdateRequired",
  "restart-unhealthy": "updates.failureReasons.restartUnhealthy",
  "restart-revision-mismatch": "updates.failureReasons.restartRevisionMismatch",
  "restart-revision-unavailable": "updates.failureReasons.restartRevisionUnavailable",
  "homebrew-install": "updates.failureReasons.homebrew",
  "nix-install": "updates.failureReasons.nix",
  "downgrade-confirmation-required": "updates.failureReasons.confirmDowngrade",
  "service-pins-release": "updates.failureReasons.pinnedService",
  "package-not-writable": "updates.failureReasons.packageOwner",
  "already-current": "updates.failureReasons.alreadyCurrent",
  "managed-service-handoff-already-running":
    "updates.failureReasons.managedServiceHandoffAlreadyRunning",
  "managed-service-handoff-unavailable": "updates.failureReasons.managedServiceHandoffUnavailable",
  "doctor-failed": "updates.failureReasons.doctorFailed",
  "managed-service-handoff-failed": "updates.failureReasons.managedServiceHandoffFailed",
  "managed-service-handoff-spawn-failed": "updates.failureReasons.managedServiceHandoffSpawnFailed",
  "managed-service-handoff-helper-failed": "updates.failureReasons.managedServiceHandoffFailed",
  "managed-service-handoff-parent-timeout":
    "updates.failureReasons.managedServiceHandoffParentTimeout",
};

export function resolveKnownUpdateGuidance(reason: string | null): string | undefined {
  registerEnglishCatalog(registerUpdateToastEnglish);
  return reason && Object.hasOwn(UPDATE_FAILURE_REASON_KEYS, reason)
    ? t(UPDATE_FAILURE_REASON_KEYS[reason]!)
    : reason && Object.hasOwn(UPDATE_INSTALL_SKIP_GUIDANCE, reason)
      ? UPDATE_INSTALL_SKIP_GUIDANCE[reason]
      : undefined;
}

export function historicalUpdateHeadline(run: UpdateRunRecord, serving?: UpdateRunServingIdentity) {
  const cause =
    run.status === "failed" && serving
      ? classifyUpdateRunCause({ status: run.status, reason: run.reason, facts: [] })
      : undefined;
  const reason =
    run.reason &&
    (Object.hasOwn(UPDATE_FAILURE_REASON_KEYS, run.reason) ||
      ["post-update-failed", "build-id-mismatch", "version-mismatch"].includes(run.reason))
      ? run.reason
      : typeof cause === "string" && cause !== "unknown"
        ? cause
        : null;
  return projectUpdateRunHistory(
    { status: run.status, reason, verification: run.verification },
    serving,
  );
}
