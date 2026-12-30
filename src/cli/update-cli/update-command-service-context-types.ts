import type { DaemonRuntimePinSnapshot } from "../../daemon/runtime-pin-types.js";
import type { ServiceInspectionReason } from "../../daemon/service-inspection-error.js";
import type { GatewayServiceDefinitionBackupReceipt } from "../../daemon/service-stage.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceControlArgs,
  GatewayServiceState,
  SystemdServiceIdentity,
} from "../../daemon/service-types.js";
import type {
  PackageDirectoryIdentity,
  PackageLauncherFingerprint,
} from "../../infra/package-update-integrity.js";
import type { UpdateFailureFact } from "../../infra/update-failure-facts.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { OpenClawSchemaVersions } from "../../state/openclaw-schema-versions.js";
import type { UpdateCommandOptions } from "./shared.js";
import type { PluginUpdateWarning } from "./update-command-plugins-internals.js";
import type { WindowsTaskAutoStartRecovery } from "./update-command-windows-task.js";

export type UpdateServiceDefinitionRecovery = {
  backup?: GatewayServiceDefinitionBackupReceipt;
  preserved?: boolean;
  unverified?: boolean;
};

export type ManagedGatewayUpdateVerdict =
  | { kind: "absent" | "foreign" }
  | {
      kind: "owned";
      root: string;
      fingerprint: string;
      refreshDefinition: boolean;
      requiresInstallRootRefresh?: boolean;
      definitionRefusal?: string;
    }
  | { kind: "unresolved"; root: string; fingerprint: string }
  | { kind: "unavailable"; message: string; inspectionReason?: ServiceInspectionReason };

export type ManagedGatewayServiceObservation = {
  serviceUpdateVerdict?: ManagedGatewayUpdateVerdict;
  serviceEnv?: NodeJS.ProcessEnv;
  serviceManagerUid?: number;
};

export type ManagedGatewayRuntimeObservation = ManagedGatewayServiceObservation & {
  running: boolean;
  serviceDefinitionEnv?: NodeJS.ProcessEnv;
  serviceNodeRunner?: string;
  serviceMutationAllowed?: boolean;
};

export type PreManagedServiceStop = ManagedGatewayRuntimeObservation & {
  stoppedAtMs?: number;
  stopped: boolean;
  inspected: boolean;
  runtimeInspected: boolean;
  servicePid?: number;
  serviceAutoStartEnabled?: boolean;
  serviceControlGroup?: string;
  serviceMembershipSourceAbsent?: boolean;
  offline?: boolean;
  serviceMutationSkipMessage?: string;
  blockMessage?: string;
  blockFailureFacts?: UpdateFailureFact[];
  servicePort?: number;
  serviceIdentity?: { version: string; buildId?: string };
  serviceSystemdIdentity?: SystemdServiceIdentity;
  windowsTaskAutoStartRecovery?: WindowsTaskAutoStartRecovery;
};

export type UpdateRestartParams = {
  originalManagedServiceRuntime?: OriginalManagedServiceRuntime;
  result: UpdateRunResult;
  root: string;
  preManagedServiceStop?: PreManagedServiceStop;
  ownedManagedUpdateEnv?: NodeJS.ProcessEnv;
  invocationCwd?: string;
  shouldRestart: boolean;
  updateStepTimeoutMs: number;
  serviceRuntimeRefreshRequired?: boolean;
};

export type OriginalManagedServiceRuntime = {
  root: string;
  nodeRunner: string;
  version: string | null;
  buildId?: string;
  schemaVersions?: OpenClawSchemaVersions;
  verified: boolean;
  definition: {
    command: GatewayServiceCommandConfig;
    fingerprint: string;
    rebound?: string;
    reboundRuntimePin?: string;
    runtimePin: DaemonRuntimePinSnapshot | undefined;
  };
  service: ManagedGatewayServiceObservation;
  packageIdentity: PackageDirectoryIdentity;
  launcher: {
    path: string;
    realPath: string;
    fingerprint: PackageLauncherFingerprint;
    targetFingerprint: PackageLauncherFingerprint;
  };
  nodeIdentity: string;
};

export type ManagedServiceRootRedirect = {
  root: string;
  previousRoot: string;
};

export type ManagedServicePackageUpdatePlan = {
  rootRedirect: ManagedServiceRootRedirect | null;
  serviceRoot?: string;
  nodeRunner?: string;
  serviceUnitTarget?: string;
  service?: ManagedGatewayRuntimeObservation;
};

export type ManagedServiceStopParams = {
  recovery?: unknown;
  updateRun?: UpdateCommandOptions["run"];
  recordPhase?: (phase: "activating") => Promise<void>;
  updateInstallKind: "git" | "package";
  root: string;
  shouldRestart: boolean;
  jsonMode: boolean;
  phase?: "inspect" | "prepare" | "refresh";
  handoffRoot?: string;
  handoffFromGateway?: (state: GatewayServiceState) => Promise<boolean>;
  expectedService?: ManagedGatewayServiceObservation &
    Partial<Pick<PreManagedServiceStop, "stopped">>;
  allowInstallRootChange?: boolean;
  onStopped?: (state: PreManagedServiceStop) => void;
  retainNativeIdentity?: boolean;
  assertCurrent?: (phase?: "restore") => void;
  assertDeadline?: () => void;
  deadline?: GatewayServiceControlArgs["deadline"];
  waitForCurrent?: () => Promise<void>;
  timeoutMs?: number;
  warn?: (message: string) => void;
} & (
  | { recordPhase: (phase: "activating") => Promise<void> }
  | { updateRun?: undefined }
  | { phase: "inspect" | "refresh" }
);

export type UpdateServiceRestartParams = {
  originalManagedServiceRuntime?: OriginalManagedServiceRuntime;
  shouldRestart: boolean;
  observePackageReplacement?: boolean;
  gitReleaseRestartMode?: "observe" | "signal" | "native";
  result: UpdateRunResult;
  opts: UpdateCommandOptions;
  refreshServiceEnv: boolean;
  serviceRuntimeRefreshRequired?: boolean;
  serviceEnv?: NodeJS.ProcessEnv;
  serviceInstallEnv?: NodeJS.ProcessEnv | null;
  serviceUpdateVerdict?: ManagedGatewayUpdateVerdict;
  serviceManagerUid?: number;
  gatewayPort: number;
  invocationCwd?: string;
  nodeRunner?: string;
  skipLegacyServiceRestart?: boolean;
  requireRunningServiceAfterRestart?: boolean;
  serviceMutationSkipMessage?: string;
  timeoutMs: number;
  onVerificationFailure?: (reason: string) => void;
  onPluginWarnings?: (warnings: readonly PluginUpdateWarning[]) => void;
  onVerified?: (verifiedAtMs: number) => void;
  onGatewayStartAttempted?: () => void;
  definitionRecovery?: UpdateServiceDefinitionRecovery;
  expectedGatewayIdentity?: { version: string; buildId?: string };
  rollbackBlockedReason?: "state-migrated-no-rollback" | "rollback-state-unverified";
};
