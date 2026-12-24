import { formatDoctorRecoveryCommand } from "../../../cli/doctor-recovery-command.js";
import { CronStoreSelectionRequiredError } from "../../../cron/store/selection-error.js";
import {
  CRON_PARTITION_SELECTION_PROMPT,
  formatCronPartitionSelectionMessage,
} from "../../../cron/store/selection-message.js";
import { formatErrorMessage } from "../../../infra/errors.js";

export function cronPartitionRepair(
  selection: CronStoreSelectionRequiredError["selection"],
  env: NodeJS.ProcessEnv,
) {
  const repair = formatDoctorRecoveryCommand("openclaw doctor --fix", env);
  return {
    message: formatCronPartitionSelectionMessage(selection.partitions, repair),
    fixHint: `Run ${repair} in an interactive terminal and complete ${CRON_PARTITION_SELECTION_PROMPT}. --yes does not choose a partition.`,
  };
}

export function cronPartitionError(error: unknown, env: NodeJS.ProcessEnv) {
  return error instanceof CronStoreSelectionRequiredError
    ? cronPartitionRepair(error.selection, env)
    : undefined;
}

export function formatDoctorCronError(error: unknown, env: NodeJS.ProcessEnv = process.env) {
  return cronPartitionError(error, env)?.message ?? formatErrorMessage(error);
}
