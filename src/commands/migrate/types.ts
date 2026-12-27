import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MigrationPlan } from "../../plugins/types.js";

export type MigrateCommonOptions = {
  provider?: string;
  source?: string;
  includeSecrets?: boolean;
  authCredentials?: boolean;
  overwrite?: boolean;
  skills?: string[];
  plugins?: string[];
  verifyPluginApps?: boolean;
  json?: boolean;
  suppressPlanLog?: boolean;
  configOverride?: OpenClawConfig;
  configPatchMode?: "return";
  targetAgentId?: string;
  itemKinds?: string[];
  itemIds?: string[];
};

export type MigrateApplyOptions = MigrateCommonOptions & {
  yes?: boolean;
  noBackup?: boolean;
  force?: boolean;
  backupOutput?: string;
  preferHomeBackupOutput?: boolean;
  preflightPlan?: MigrationPlan;
  allowPartialResult?: boolean;
};

export type MigrateDefaultOptions = MigrateApplyOptions & {
  dryRun?: boolean;
};
