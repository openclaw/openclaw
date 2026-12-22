import "../../config/io.write.js";
import { prepareDeferredPluginMigrationRuntime } from "../../infra/deferred-plugin-migrations.js";
import { prepareUpdateDatabaseBackupRuntime } from "../../infra/update-database-backup.js";

await Promise.all([prepareDeferredPluginMigrationRuntime(), prepareUpdateDatabaseBackupRuntime()]);

export {
  executeGitSwitchUpdate,
  executeMutableUpdate,
  executeNodePackageUpdate,
} from "./update-command-execution.js";
export { createUpdateCommandExecutionGuards } from "./update-command-execution-guards.js";
export { finishAlreadyCurrentUpdate } from "./update-command-noop.js";
export {
  continueMigratedUpdateInFreshProcess,
  inspectActivatedUpdateState,
} from "./update-command-migrated.js";
export { finishUpdate } from "./update-command-post-update.js";
export { resumePostCoreUpdate } from "./update-command-resume.js";
export { restoreFailedUpdateDatabases } from "./update-command-database-backup.js";
export { createUpdateCommandFinalizationFence } from "./update-command-recovery.js";
