import type { ConfigFileSnapshot } from "../../config/types.openclaw.js";
import type { PackageUpdateTransaction } from "../../infra/package-update-swap-contract.js";
import type { UpdateStateSchemaVersion } from "../../infra/update-candidate-state.js";
import type { UpdateChannel } from "../../infra/update-channels.js";
import type { readControlPlaneUpdateSentinelMeta } from "../../infra/update-control-plane-sentinel.js";
import type { UpdateDatabaseBackup } from "../../infra/update-database-backup.js";
import type { loadInstalledPluginIndexInstallRecords } from "../../plugins/installed-plugin-index-records.js";
import type { OpenClawSchemaVersions } from "../../state/openclaw-schema-versions.js";
import type { UpdateCommandOptions } from "./shared.js";
import type {
  OriginalManagedServiceRuntime,
  UpdateRestartParams,
} from "./update-command-service-context-types.js";
export type FinishUpdateParams = UpdateRestartParams & {
  stoppedNode?: import("./update-command-node-service.js").StoppedUpdateNode;
  coreAlreadyCurrent?: boolean;
  /** A Git install update, which switches the release link. */
  gitRelease?: boolean;
  deferredMaintenance?: string;
  failure?: { cause: unknown; detail: string };
  mutationStarted: boolean;
  expectedVersion?: string;
  previousInstallRoot?: string;
  installKindChanged: boolean;
  configSnapshot: ConfigFileSnapshot;
  requestedChannel: UpdateChannel | null;
  storedChannel: UpdateChannel | null;
  channel: UpdateChannel;
  downgradeRisk: boolean;
  opts: UpdateCommandOptions;
  controlPlaneUpdateSentinelMeta: Awaited<ReturnType<typeof readControlPlaneUpdateSentinelMeta>>;
  preUpdatePluginInstallRecords: Awaited<ReturnType<typeof loadInstalledPluginIndexInstallRecords>>;
  startedAt: number;
  packageUpdateNodeRunner?: string;
  packageTransaction?: PackageUpdateTransaction;
  databaseBackup?: UpdateDatabaseBackup;
  schemaVersions?: UpdateStateSchemaVersion[];
  candidateSchemaVersions?: OpenClawSchemaVersions;
  previousSchemaVersions?: OpenClawSchemaVersions;
  previousVerified?: boolean;
  originalManagedServiceRuntime?: OriginalManagedServiceRuntime;
  activationConfig?: import("./update-command-config-snapshot.js").UpdateConfigSnapshot;
  rollbackBlockedReason?: "state-migrated-no-rollback" | "rollback-state-unverified";
};

export type FinishUpdateOptions = {
  candidateRuntime?: boolean;
  /** Set by the candidate after it adopts restart and terminal reporting. */
  adoptedFinalization?: true;
  /** Includes a node-only service start: the migrated parent must not overwrite a live writer. */
  onGatewayStartAttempted?: () => void;
  beforeFinalization?: () => Promise<void>;
};
