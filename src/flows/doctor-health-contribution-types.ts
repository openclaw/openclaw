import type { RetiredAuthProfileCleanupPlan } from "../commands/doctor-auth-legacy-oauth.js";
import type { DoctorRepairEvidenceSink } from "../commands/doctor-externally-managed-repair.js";
import type { probeGatewayMemoryStatus } from "../commands/doctor-gateway-health.js";
import type { DoctorMaintenancePending } from "../commands/doctor-maintenance-pending.js";
import type { DoctorOptions, DoctorPrompter } from "../commands/doctor-prompter.js";
import type { DoctorConfigReferenceSource } from "../commands/doctor/shared/config-flow-steps.js";
import type { ProviderRename } from "../commands/doctor/shared/provider-rename.js";
import type { ConfigWritePostCommitError } from "../config/io.write-errors.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import type { buildGatewayConnectionDetails } from "../gateway/call.js";
import type {
  LegacyStateMigrationStepReceipt,
  PreparedPostSessionPluginMigration,
} from "../infra/state-migrations.types.js";
import type { UpdatePostInstallDoctorResult } from "../infra/update-doctor-result.js";
import type { UpdateRecoveryBaselineRef } from "../infra/update-recovery-baseline-capture.js";
import type { PluginMetadataSnapshotScopeRunner } from "../plugins/current-plugin-metadata-snapshot.js";
import type { RuntimeEnv } from "../runtime.js";
import type { AgentDatabaseAdmissionRefusal } from "../state/agent-database-admission.js";
import type { DoctorUpdateBudget, DoctorUpdateWork } from "./doctor-update-budget.js";
import type { DoctorHealthCheck } from "./health-check-runner-types.js";
import type { HealthCheckContext, HealthFinding } from "./health-checks.js";

type DoctorConfigResult = {
  cfg: OpenClawConfig;
  heartbeatMigrationSource?: OpenClawConfig;
  warnings?: string[];
  referenceSource?: DoctorConfigReferenceSource;
  path?: string;
  shouldWriteConfig?: boolean;
  confirmedConfigSource?: { path: string; hash: string | null };
  pendingChangePanels?: readonly string[];
  modelBillingRouteWarnings?: readonly string[];
  modelRetirementRepairRan?: boolean;
  retirementOnly?: boolean;
  retirementOnlyBlockers?: readonly string[];
  sourceConfigValid?: boolean;
  sourceLastTouchedVersion?: string;
  skipPluginValidationOnWrite?: boolean;
  explicitSetPaths?: readonly (readonly string[])[];
  persistCanonicalAgentRoster?: boolean;
  skipWizardMetadataForIncludeWrite?: boolean;
  preservedLegacyRootKeys?: readonly string[];
  shouldRepairCronCodexModelRefsAfterConfigWrite?: boolean;
  retiredPhoneControlStateCleanupPending?: boolean;
  retiredAuthProfileCleanupPlans?: readonly RetiredAuthProfileCleanupPlan[];
  blockedCodexModelIdentities?: readonly string[];
  openAICodexAuthProfileIdMap?: ReadonlyMap<string, string>;
  retiredModelRefConfig?: Pick<OpenClawConfig, "agents" | "models">;
  providerRenames?: readonly ProviderRename[];
  runWithPluginMetadataSnapshot?: PluginMetadataSnapshotScopeRunner;
  invalidatePluginMetadataSnapshot?: () => void;
  stateMigrationStepReceipts?: LegacyStateMigrationStepReceipt[];
  postSessionPluginMigration?: PreparedPostSessionPluginMigration;
  postSessionPluginMigrationPlanBound?: boolean;
  preflightLegacyStateConfig?: OpenClawConfig;
};

export type DoctorHealthFlowContext = {
  retirementOnly?: boolean;
  runtime: RuntimeEnv;
  options: DoctorOptions;
  prompter: DoctorPrompter;
  configResult: DoctorConfigResult;
  cfg: OpenClawConfig;
  cfgForPersistence: OpenClawConfig;
  configResultWriteCommitted?: boolean;
  externalConfigRepairsPending?: boolean;
  configWriteRefusal?: "validation" | "cron-owner-safety" | "include-ownership" | "config-conflict";
  configWriteError?: ConfigWritePostCommitError;
  postConfigWriteRepairsCommitted?: boolean;
  sourceConfigValid: boolean;
  configPath: string;
  originalCapture?: UpdateRecoveryBaselineRef;
  stateDirExistedAtStart?: boolean;
  env?: NodeJS.ProcessEnv;
  gatewayMaintenanceActive?: boolean;
  afterRestartContributions?: DoctorHealthContribution[];
  agentDatabaseRefusals?: readonly AgentDatabaseAdmissionRefusal[];
  preparedAgentCount?: number;
  updateBudget?: DoctorUpdateBudget;
  authProfileHealthReady?: boolean;
  gatewayDetails?: ReturnType<typeof buildGatewayConnectionDetails>;
  healthOk?: boolean;
  gatewayHealthSkipped?: boolean;
  gatewayStatus?: import("../status/summary.js").StatusSummary;
  gatewayMemoryProbe?: Awaited<ReturnType<typeof probeGatewayMemoryStatus>>;
  postInstallDoctorResult?: UpdatePostInstallDoctorResult;
  /** Bounded updater display projection; classify raw warnings via recordDoctorHealthWarnings. */
  updateWarnings?: string[];
  healthFindings?: HealthFinding[];
  runWithPluginMetadataSnapshot?: PluginMetadataSnapshotScopeRunner;
  invalidatePluginMetadataSnapshot?: () => void;
  repairEvidence?: DoctorRepairEvidenceSink;
};

export type DoctorHealthCheckContext = HealthCheckContext & {
  readonly lintConfigSnapshot?: Pick<ConfigFileSnapshot, "exists" | "issues" | "warnings">;
  readonly runWithPluginMetadataSnapshot?: PluginMetadataSnapshotScopeRunner;
  readonly agentDatabaseRefusals?: readonly AgentDatabaseAdmissionRefusal[];
  readonly deferInspectionDisposal?: (dispose: () => Promise<void>) => void;
};

export type DoctorHealthContribution = {
  id: string;
  label: string;
  required?: true;
  updateWork?: DoctorUpdateWork;
  healthChecks: readonly DoctorHealthCheck[];
  healthCheckIds: readonly string[];
  pending?: DoctorContributionPending;
  placement?: "after-restart";
  backgroundReport?: {
    during: "doctor:database-engine" | "doctor:db-bloat";
    prepare: (ctx: DoctorHealthFlowContext) => Promise<() => void | Promise<void>>;
  };
  run: (ctx: DoctorHealthFlowContext) => Promise<void>;
};

type DoctorContributionPending =
  | "diagnostic-only"
  | ((
      ctx: DoctorHealthFlowContext,
    ) => DoctorMaintenancePending | Promise<DoctorMaintenancePending>);

export type DoctorContributionHealthCheck = Omit<DoctorHealthCheck, "id" | "kind" | "source"> & {
  readonly id?: string;
};
