import type { RetiredAuthProfileCleanupPlan } from "../commands/doctor-auth-legacy-oauth.js";
import type { probeGatewayMemoryStatus } from "../commands/doctor-gateway-health.js";
import type { DoctorMaintenancePending } from "../commands/doctor-maintenance-pending.js";
import type { DoctorOptions, DoctorPrompter } from "../commands/doctor-prompter.js";
import type { CronBindingRenameProofs } from "../commands/doctor/cron/inference-binding-rename.js";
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
import type { PluginMetadataSnapshotScopeRunner } from "../plugins/current-plugin-metadata-snapshot.js";
import type { RuntimeEnv } from "../runtime.js";
import type { AgentDatabaseAdmissionRefusal } from "../state/agent-database-admission.js";
import type { DoctorUpdateBudget, DoctorUpdateWork } from "./doctor-update-budget.js";
import type { DoctorHealthCheck } from "./health-check-runner-types.js";
import type { HealthCheckContext, HealthFinding } from "./health-checks.js";

type DoctorConfigResult = {
  cfg: OpenClawConfig;
  /** Captured before config retirement; shared by every heartbeat migration step. */
  heartbeatMigrationSource?: OpenClawConfig;
  warnings?: string[];
  /** Original authored/resolved pair; retained across every committed Doctor write. */
  referenceSource?: DoctorConfigReferenceSource;
  path?: string;
  shouldWriteConfig?: boolean;
  /** Active planning revision, advanced on success and cleared after partial publication. */
  confirmedConfigSource?: { path: string; hash: string | null };
  /** Repair panels held back until the atomic config write commits. */
  pendingChangePanels?: readonly string[];
  /** Billing changes reported once after the model migration is durable. */
  modelBillingRouteWarnings?: readonly string[];
  /** Successful retirement pass awaiting the config-write/no-change boundary. */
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
  /** Store cleanup deferred until the repaired config reaches disk. */
  retiredAuthProfileCleanupPlans?: readonly RetiredAuthProfileCleanupPlan[];
  blockedCodexModelIdentities?: readonly string[];
  /** Ephemeral doctor-only auth rename plan; never part of persisted config. */
  openAICodexAuthProfileIdMap?: ReadonlyMap<string, string>;
  /** Cron bindings proven current for an account before Doctor renamed it. */
  cronBindingRenameProofs?: CronBindingRenameProofs;
  /** Transient pre-retirement alias/default interpretation; current config owns auth and routes. */
  retiredModelRefConfig?: Pick<OpenClawConfig, "agents" | "models">;
  /** Matched source providers whose references must move before config publication. */
  providerRenames?: readonly ProviderRename[];
  runWithPluginMetadataSnapshot?: PluginMetadataSnapshotScopeRunner;
  invalidatePluginMetadataSnapshot?: () => void;
  stateMigrationStepReceipts?: LegacyStateMigrationStepReceipt[];
  postSessionPluginMigration?: PreparedPostSessionPluginMigration;
  postSessionPluginMigrationPlanBound?: boolean;
  preflightLegacyStateConfig?: OpenClawConfig;
};

export type DoctorConfigWriteReport = { originalBackup?: string; backupPath?: string };

export type DoctorHealthFlowContext = {
  /** Cleared when a retained owner discovers work requiring the full pass. */
  retirementOnly?: boolean;
  runtime: RuntimeEnv;
  options: DoctorOptions;
  prompter: DoctorPrompter;
  configResult: DoctorConfigResult;
  cfg: OpenClawConfig;
  cfgForPersistence: OpenClawConfig;
  /** The finalized config-flow candidate crossed the atomic writer boundary. */
  configResultWriteCommitted?: boolean;
  /** External config edits are advisory; dependent cleanup still requires persistence. */
  externalConfigRepairsPending?: boolean;
  /** The requested config write was refused; later repairs must not consume its candidate. */
  configWriteRefusal?: "validation" | "cron-owner-safety" | "include-ownership" | "config-conflict";
  /** A post-commit failure is terminal for this context; retry needs a fresh inspected snapshot. */
  configWriteError?: ConfigWritePostCommitError;
  /** One-shot repairs that require a durable config write have completed. */
  postConfigWriteRepairsCommitted?: boolean;
  sourceConfigValid: boolean;
  configPath: string;
  /** The latest committed write per physical file, drained by the repair summary. */
  configWriteReports?: Map<string, DoctorConfigWriteReport>;
  readOriginalConfigBackupPath?: (writtenIncludePath?: string) => Promise<string | undefined>;
  /** Whether the selected state directory already existed before doctor startup work. */
  stateDirExistedAtStart?: boolean;
  env?: NodeJS.ProcessEnv;
  /** State migration owns service activation until final readiness passes. */
  gatewayMaintenanceActive?: boolean;
  /** Set under Doctor's own stop: after-restart contributions the pass reached, in order. */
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
  updateWarnings?: string[];
  /** Findings awaiting the final current-state summary; effects and prompts remain streamed. */
  healthFindings?: HealthFinding[];
  runWithPluginMetadataSnapshot?: PluginMetadataSnapshotScopeRunner;
  invalidatePluginMetadataSnapshot?: () => void;
};

/** Internal facts carried through Doctor detect/repair/validate passes without widening the SDK. */
export type DoctorHealthCheckContext = HealthCheckContext & {
  /** Read-only lint validates the source once; mutable Doctor passes must reread it. */
  readonly lintConfigSnapshot?: Pick<ConfigFileSnapshot, "exists" | "issues" | "warnings">;
  readonly runWithPluginMetadataSnapshot?: PluginMetadataSnapshotScopeRunner;
  readonly agentDatabaseRefusals?: readonly AgentDatabaseAdmissionRefusal[];
  /** The isolated lint worker retains its private state until these disposers settle. */
  readonly deferInspectionDisposal?: (dispose: () => Promise<void>) => void;
};

export type DoctorHealthContribution = {
  id: string;
  label: string;
  required?: true;
  /** Diagnostics with no update migration or readiness dependency stay in standalone Doctor. */
  updateWork?: DoctorUpdateWork;
  healthChecks: readonly DoctorHealthCheck[];
  healthCheckIds: readonly string[];
  /** Read-only work check traced under Gateway maintenance; without one the contribution has work. */
  pending?: DoctorContributionPending;
  /**
   * "after-restart": when Doctor's own `--fix` stop restores the Gateway, this runs after the
   * restart beside the serving Gateway, reporting the repaired state. Only a "diagnostic-only"
   * contribution whose results no later repair reads may declare it.
   */
  placement?: "after-restart";
  /** Read-only collection, without printing or changing the flow; its report runs in list order. */
  backgroundReport?: {
    during: "doctor:database-engine" | "doctor:db-bloat";
    prepare: (ctx: DoctorHealthFlowContext) => Promise<() => void | Promise<void>>;
  };
  run: (ctx: DoctorHealthFlowContext) => Promise<void>;
};

/**
 * "diagnostic-only" declares that `run` never writes under `--fix`, so it never has work;
 * doctor-health-contributions.diagnostic-only.test.ts runs each declared contribution in
 * repair mode and fails when one changes a store. A function is the owner's read-only check
 * and must decide with the same predicate as `run`.
 */
type DoctorContributionPending =
  | "diagnostic-only"
  | ((
      ctx: DoctorHealthFlowContext,
    ) => DoctorMaintenancePending | Promise<DoctorMaintenancePending>);

export type DoctorContributionHealthCheck = Omit<DoctorHealthCheck, "id" | "kind" | "source"> & {
  readonly id?: string;
};
