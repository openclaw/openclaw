import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginLogger } from "./logger-types.js";
import type { PluginRuntime } from "./runtime/types.js";

export type PluginConfigMigration = (config: OpenClawConfig) =>
  | {
      config: OpenClawConfig;
      changes: string[];
    }
  | null
  | undefined;

type MigrationDeferredApplyContract = {
  retrySafe: true;
  retryGuidance?: () => readonly string[] | Promise<readonly string[]>;
};

export type MigrationItem = {
  id: string;
  kind:
    | (
        | "auth"
        | "config"
        | "secret"
        | "memory"
        | "skill"
        | "workspace"
        | "session"
        | "file"
        | "archive"
        | "manual"
      )
    | (string & {});
  action:
    | ("copy" | "create" | "update" | "merge" | "append" | "archive" | "skip" | "manual")
    | (string & {});
  status: "planned" | "migrated" | "skipped" | "warning" | "conflict" | "error";
  source?: string;
  target?: string;
  message?: string;
  reason?: string;
  sensitive?: boolean;
  applyPhase?: "before-promotion" | "after-promotion";
  deferredCompletion?: true;
  sourceRevision?: { algorithm: "sha256"; digest: string };
  details?: Record<string, unknown>;
};

export type MigrationSummary = {
  total: number;
  planned: number;
  migrated: number;
  skipped: number;
  conflicts: number;
  errors: number;
  sensitive: number;
};

export type MigrationDetection = {
  found: boolean;
  source?: string;
  label?: string;
  confidence?: "low" | "medium" | "high";
  message?: string;
};

export type MigrationPlan = {
  providerId: string;
  source: string;
  target?: string;
  summary: MigrationSummary;
  items: MigrationItem[];
  warnings?: string[];
  nextSteps?: string[];
  metadata?: Record<string, unknown>;
};

export type MigrationApplyResult = MigrationPlan & {
  backupPath?: string;
  reportDir?: string;
};

type MigrationProviderPreparation = {
  dispose?: () => void | Promise<void>;
};

export type MigrationConfigRuntime = Pick<
  NonNullable<PluginRuntime["config"]>,
  "current" | "mutateConfigFile"
>;

export type MigrationProviderContext = {
  config: OpenClawConfig;
  runtime?: PluginRuntime;
  configRuntime?: MigrationConfigRuntime;
  logger: PluginLogger;
  stateDir: string;
  targetAgentId?: string;
  itemKinds?: readonly string[];
  source?: string;
  includeSecrets?: boolean;
  overwrite?: boolean;
  providerOptions?: Record<string, unknown>;
  backupPath?: string;
  reportDir?: string;
  signal?: AbortSignal;
};

export type MigrationProviderPlugin = {
  id: string;
  label: string;
  description?: string;
  supportedItemKinds?: readonly string[];
  deferredApply?: MigrationDeferredApplyContract;
  formatDoctorNextStep?: (command: string) => string;
  detect?: (ctx: MigrationProviderContext) => MigrationDetection | Promise<MigrationDetection>;
  prepareApply?: (
    ctx: MigrationProviderContext,
  ) => MigrationProviderPreparation | Promise<MigrationProviderPreparation | undefined> | undefined;
  plan: (ctx: MigrationProviderContext) => MigrationPlan | Promise<MigrationPlan>;
  apply: (
    ctx: MigrationProviderContext,
    plan?: MigrationPlan,
  ) => MigrationApplyResult | Promise<MigrationApplyResult>;
};

export type PluginSetupAutoEnableProbe = (ctx: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}) => string | string[] | null | undefined;
