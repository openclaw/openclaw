import type { ConfigWriteNotification } from "../config/io.js";
import type { RuntimeConfigSnapshotRefreshOptions } from "../config/runtime-snapshot.js";
import type {
  RuntimeConfigWriteApplicationClaim,
  RuntimeConfigWriteInput,
} from "../config/runtime-write-application.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import type { GatewayReloadPlan } from "./config-reload-plan.js";
import type { GatewayHotReloadApplication } from "./config-reload-status.types.js";

export type VerifiedSshDestinations = NonNullable<
  RuntimeConfigSnapshotRefreshOptions["verifiedSshDestinations"]
>;

export type GatewayConfigReloadCandidate = {
  config: OpenClawConfig;
  compareConfig: OpenClawConfig;
  persistedHash: ConfigFileSnapshot["hash"];
  origin: "write" | "file";
  afterWrite?: ConfigWriteNotification["afterWrite"];
  preparedCandidate?: ConfigWriteNotification["preparedCandidate"];
  runtimeRefresh?: RuntimeConfigSnapshotRefreshOptions;
  application?: RuntimeConfigWriteApplicationClaim;
  carriedApplications?: RuntimeConfigWriteApplicationClaim[];
  carriedSshWrites?: VerifiedSshDestinations[];
  epoch: number;
  snapshot: ConfigFileSnapshot;
};

export type GatewayConfigReloadTransactionOwnership = {
  supersedeSshWrite?: (write: VerifiedSshDestinations) => void;
  carriedSshWrites?: readonly VerifiedSshDestinations[];
  isCurrent: () => boolean;
  hasNewerSourceObservation: () => boolean;
  checkpoint: () => Promise<void>;
  withRestartPreparation: <T>(
    run: (ownership: GatewayConfigReloadTransactionOwnership) => Promise<T>,
  ) => Promise<T>;
  assertInvokerOwned?: () => void;
  markRuntimeCommitted: (
    runtimeConfig: OpenClawConfig,
    plan: GatewayReloadPlan,
    input?: RuntimeConfigWriteInput,
  ) => void;
  commitRuntimeEnv: () => void;
  publishRuntimeEnv: () => void;
  rollbackRuntimeEnv: () => void;
  reapplyRuntimeOverlays: (config: OpenClawConfig) => OpenClawConfig;
  runtimeEnv?: NonNullable<ConfigWriteNotification["preparedCandidate"]>["runtimeEnv"];
  runtimeRefresh?: RuntimeConfigSnapshotRefreshOptions;
};

export type PluginInstallRecords = Record<string, PluginInstallRecord>;

export type GatewayConfigReloaderOptions = {
  scheduler: GatewayScheduler;
  initialConfig: OpenClawConfig;
  initialCompareConfig?: OpenClawConfig;
  initialSnapshotRawHash: string | null;
  initialAuthoredConfig: unknown;
  initialSshSource?: import("../config/types.gateway.js").GatewayNodesConfig["ssh"];
  initialIncludedPaths?: readonly string[];
  initialSnapshotValid: boolean;
  initialSnapshotIssues: ConfigFileSnapshot["issues"];
  testDebounceMs?: number;
  onWatcherReady?: () => void;
  onReloadEnabledChange?: (enabled: boolean) => void;
  prepareConfigCandidate?: (params: {
    runtimeConfig: OpenClawConfig;
    sourceConfig: OpenClawConfig;
    previousSourceConfig: OpenClawConfig;
  }) => Promise<{
    runtimeConfig: OpenClawConfig;
    compareConfig: OpenClawConfig;
    runtimeEnv?: NonNullable<ConfigWriteNotification["preparedCandidate"]>["runtimeEnv"];
    reapplyRuntimeOverlays?: (config: OpenClawConfig) => OpenClawConfig;
    reapplyCompareOverlays?: (config: OpenClawConfig) => OpenClawConfig;
  }>;
  readSnapshot: typeof import("../config/io.js").readConfigFileSnapshotForRuntimeTransaction;
  onConfigCandidateObserved?: () => void;
  onConfigCandidateFailed?: (persistedHash: string) => void;
  onConfigChange?: (plan: GatewayReloadPlan, nextConfig: OpenClawConfig) => void | Promise<void>;
  onConfigApplied?: GatewayConfigReloaderOptions["onConfigChange"];
  onRuntimeConfigCommitted?: (plan: GatewayReloadPlan, nextConfig: OpenClawConfig) => void;
  onConfigRevisionApplied?: (hash: string) => void;
  hasOutstandingGatewayRestart?: () => boolean;
  canRetireDeferredRestart?: () => boolean;
  onConfigAccepted?: (
    nextConfig: OpenClawConfig,
    ownership: GatewayConfigReloadTransactionOwnership,
    sourceConfig: OpenClawConfig,
    acceptance: {
      runtimeApplied: boolean;
      revertsDeferredRestart?: boolean;
      publishSource?: () => Promise<void>;
    },
  ) => void | Promise<void>;
  onEffectiveConfigUnchanged?: (
    nextConfig: OpenClawConfig,
    ownership: GatewayConfigReloadTransactionOwnership,
    sourceConfig: OpenClawConfig,
  ) => Promise<{
    rollback: () => Promise<void>;
    commit?: () => void;
    sourceConfig?: OpenClawConfig;
  }>;
  onConfigCandidateCommitted?: (info: {
    path: string;
    persistedHash: string | null;
    changedPaths: readonly string[];
  }) => void;
  onNoopConfigCommit: (
    ...args: Parameters<GatewayConfigReloaderOptions["onHotReload"]>
  ) => Promise<void | GatewayHotReloadApplication>;
  onHotReload: (
    plan: GatewayReloadPlan,
    nextConfig: OpenClawConfig,
    ownership: GatewayConfigReloadTransactionOwnership,
    sourceConfig: OpenClawConfig,
  ) => Promise<GatewayHotReloadApplication>;
  onRestart: (
    ...args: Parameters<GatewayConfigReloaderOptions["onHotReload"]>
  ) => void | Promise<void | RuntimeConfigWriteInput>;
  runTransaction?: <T>(run: () => Promise<T>) => Promise<T>;
  promoteSnapshot?: (snapshot: ConfigFileSnapshot, reason: string) => Promise<boolean>;
  initialPluginInstallRecords?: PluginInstallRecords;
  readPluginInstallRecords?: () => Promise<PluginInstallRecords>;
  subscribeToWrites?: (
    listener: (event: ConfigWriteNotification) => void,
    getAcceptedSource?: () => OpenClawConfig,
  ) => () => void;
  log: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
  watchPath: string;
};
