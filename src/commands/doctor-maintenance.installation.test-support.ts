export type DoctorInstallationCase = {
  platform: "linux" | "darwin" | "win32";
  mode: "maintenance" | "direct";
  bun?: boolean;
  launcherOverride?: boolean;
  installFails?: boolean;
  stopFailsWithPairedDevice?: boolean;
  stateBusyDuringStop?: boolean;
  callerRevokedDuringStop?: boolean;
  tokenRecovery?: "success" | "writer-unavailable" | "no-consent";
  revoked?: "unchanged" | "restored" | "unclassified";
  initiallyStopped?: boolean;
  nativePolicy?:
    | "disabled-before"
    | "disabled-during"
    | "disabled-before-activation"
    | "disabled-before-install"
    | "unavailable-before";
  releaseStateBeforeFinish?: boolean;
  pendingRuntimePinMigration?: boolean;
  inspectionFailure?: "lost-before-install";
  restorationInspectionFailure?: "unknown-runtime";
  inspectionScenario?: "slow-admission" | "competing-update";
  invocationPort?: string;
  updateInProgress?: boolean;
  definitionRepair?: "repaired" | "tampered" | "not-needed" | "blocked";
  consent?: {
    aggressive: boolean;
    approved: boolean;
    interactive: boolean;
    mixed?: "custom-argv" | "version-managed-runtime";
  };
};
