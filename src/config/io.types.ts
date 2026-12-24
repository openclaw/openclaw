import type { DeferredPluginMigration } from "../infra/deferred-plugin-migrations.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import type { ConfigIoDeps, ConfigSnapshotReadMeasure } from "./io.read.types.js";
import type { ConfigMutationBase } from "./mutation-types.js";
import type {
  ConfigWriteAfterWrite,
  RuntimeConfigSnapshotRefreshOptions,
  RuntimeConfigWriteNotification,
} from "./runtime-snapshot.js";
import type { ConfigFileSnapshot, ConfigValidationIssue, OpenClawConfig } from "./types.js";

export const configWriteCommittedSnapshot = Symbol("configWriteCommittedSnapshot");

export type ConfigWriteResult = {
  persistedHash: string;
  persistedConfig: OpenClawConfig;
  persistedSourceConfig?: OpenClawConfig;
  [configWriteCommittedSnapshot]?: { hash: string; sourceConfig: OpenClawConfig };
};

export type ConfigWriteInputBasis = { kind: ConfigMutationBase; config: unknown };

export const configWritePostCommitRollback = Symbol("configWritePostCommitRollback");
export const configWriteSecretMigration = Symbol("configWriteSecretMigration");

export type InternalConfigWriteResult = ConfigWriteResult & {
  [configWritePostCommitRollback]?: {
    restoreFile: (assertCurrent: () => void) => Promise<boolean>;
    restoreEffects: (assertCurrent: () => void) => Promise<void>;
  };
};

export type ConfigWriteAuditOrigin =
  | "doctor"
  | "system-agent"
  | "config-rpc"
  | "plugin-install"
  | "cli";

export type ConfigWriteOptions = {
  databaseAccess?: "none";
  deferredPluginMigrations?: readonly DeferredPluginMigration[];
  inputBase?: ConfigMutationBase;
  auditOrigin?: ConfigWriteAuditOrigin;
  envSnapshotForRestore?: Record<string, string | undefined>;
  expectedConfigPath?: string;
  ownedConfigPathForWrite?: string;
  assertConfigPathForWrite?: () => void;
  assertCurrent?: () => void;
  assertBeforePublish?: () => void;
  unsetPaths?: string[][];
  explicitSetPaths?: readonly (readonly string[])[];
  explicitSetValueSource?: OpenClawConfig;
  persistCanonicalAgentRoster?: boolean;
  allowedAgentRosterRemovals?: readonly string[];
  allowIncludeAncestorExplicitSetPaths?: boolean;
  baseSnapshot?: ConfigFileSnapshot;
  basePluginMetadataSnapshot?: PluginMetadataSnapshot;
  skipRuntimeSnapshotRefresh?: boolean;
  runtimeRefresh?: RuntimeConfigSnapshotRefreshOptions;
  allowDestructiveWrite?: boolean;
  allowConfigSizeDrop?: boolean;
  skipOutputLogs?: boolean;
  afterWrite?: ConfigWriteAfterWrite;
  preservedLegacyRootKeys?: readonly string[];
  skipPluginValidation?: boolean;
  observe?: boolean;
  lastTouchedVersionOverride?: string;
  preCommitRuntimePreflight?: (sourceConfig: OpenClawConfig) => Promise<unknown>;
  beforeCommit?: () => void | Promise<void>;
  includeFileHashesForWrite?: Record<string, string>;
  includeFileTargetsForWrite?: Record<string, string>;
};

export type ReadConfigFileSnapshotForWriteResult = {
  snapshot: ConfigFileSnapshot;
  writeOptions: ConfigWriteOptions;
};

export type ConfigWriteNotification = RuntimeConfigWriteNotification;

export class ConfigRuntimeRefreshError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConfigRuntimeRefreshError";
  }
}

export type ConfigIoFactoryOptions = ConfigIoDeps & {
  pluginValidation?: "full" | "skip" | "core-only";
  preservedLegacyRootKeys?: readonly string[];
  deferredPluginMigrations?: readonly DeferredPluginMigration[];
  shellEnvFallback?: "load" | "defer";
};

export type ConfigSnapshotReadOptions = {
  deferredPluginMigrations?: readonly DeferredPluginMigration[];
  measure?: ConfigSnapshotReadMeasure;
  observe?: boolean;
  isolateEnv?: boolean;
  lowerPrecedenceEnv?: Readonly<Record<string, string>>;
  allowCurrentPluginMetadata?: boolean;
  recoverSuspicious?: boolean;
  onSourceEnvApplied?: (restore: () => void) => void;
  allowSuspiciousRecovery?: (
    candidate: OpenClawConfig,
    current: OpenClawConfig,
  ) => boolean | Promise<boolean>;
  pluginValidation?: "full" | "skip" | "core-only";
  skipPluginValidation?: boolean;
  preservedLegacyRootKeys?: readonly string[];
  suppressFutureVersionWarning?: boolean;
};

export type ConfigSnapshotMetadataReadOptions = ConfigSnapshotReadOptions & {
  prepareValidation?: "runtime" | "strict";
  completePluginMetadata?: boolean;
};

export type ReadConfigFileSnapshotInternalResult = {
  strictIssues?: ConfigValidationIssue[];
  snapshot: ConfigFileSnapshot;
  envSnapshotForRestore?: Record<string, string | undefined>;
  includeFileHashesForWrite?: Record<string, string>;
  includeFileTargetsForWrite?: Record<string, string>;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
};

export type ReadConfigFileSnapshotWithPluginMetadataResult = Pick<
  ReadConfigFileSnapshotInternalResult,
  "strictIssues" | "snapshot" | "pluginMetadataSnapshot"
>;

export type PreparedConfigRecovery = ReadConfigFileSnapshotWithPluginMetadataResult & {
  backupPath: string;
  assertBackupUnchanged: () => void;
  apply: (beforeCommit?: () => void) => Promise<void>;
};

export type BestEffortConfigSnapshot = {
  config: OpenClawConfig;
  sourceConfig: OpenClawConfig;
  configDiagnostics: { path: string; issues: ConfigValidationIssue[] } | null;
};

export type ConfigRecoveryCandidate = {
  raw: string;
  parsed: unknown;
  config?: OpenClawConfig;
};

export type ConfigRecoveryCandidatePreparation =
  | { ok: true; candidate: ConfigRecoveryCandidate }
  | { ok: false; reason: string };

export type PrepareConfigRecoveryCandidate = (
  candidate: ConfigRecoveryCandidate,
) => ConfigRecoveryCandidatePreparation;

export type AcceptConfigRecoveryCandidate = (
  candidate: ConfigRecoveryCandidate,
  backupPath: string,
) => boolean;
