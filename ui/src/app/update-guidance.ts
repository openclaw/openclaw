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
  dirty: "dirty",
  "no-upstream": "noUpstream",
  "not-git-install": "notGitInstall",
  "not-openclaw-root": "notOpenclawRoot",
  "deps-install-failed": "depsInstallFailed",
  "build-failed": "buildFailed",
  "build-dirty": "buildDirty",
  "ui-build-failed": "uiBuildFailed",
  "global-install-failed": "globalInstallFailed",
  "restart-disabled": "restartDisabled",
  "launcher-node-unavailable": "launcherNodeUnavailable",
  "restart-unavailable": "restartUnavailable",
  "external-supervisor-update-required": "externalSupervisorUpdateRequired",
  "restart-unhealthy": "restartUnhealthy",
  "restart-revision-mismatch": "restartRevisionMismatch",
  "restart-revision-unavailable": "restartRevisionUnavailable",
  "homebrew-install": "homebrew",
  "nix-install": "nix",
  "downgrade-confirmation-required": "confirmDowngrade",
  "service-pins-release": "pinnedService",
  "package-not-writable": "packageOwner",
  "already-current": "alreadyCurrent",
  "managed-service-handoff-already-running": "managedServiceHandoffAlreadyRunning",
  "managed-service-handoff-unavailable": "managedServiceHandoffUnavailable",
  "doctor-failed": "doctorFailed",
  "managed-service-handoff-failed": "managedServiceHandoffFailed",
  "managed-service-handoff-spawn-failed": "managedServiceHandoffSpawnFailed",
  "managed-service-handoff-helper-failed": "managedServiceHandoffFailed",
  "managed-service-handoff-parent-timeout": "managedServiceHandoffParentTimeout",
};

export function resolveKnownUpdateGuidance(reason: string | null): string | undefined {
  registerEnglishCatalog(registerUpdateToastEnglish);
  return reason && Object.hasOwn(UPDATE_FAILURE_REASON_KEYS, reason)
    ? t(`updates.failureReasons.${UPDATE_FAILURE_REASON_KEYS[reason]}`)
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
