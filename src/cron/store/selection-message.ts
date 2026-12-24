import { formatDoctorRecoveryCommand } from "../../cli/doctor-recovery-command.js";
import type { CronStorePartitionInventory } from "../../state/openclaw-state-db-cron-identity-migration.js";

export const CRON_PARTITION_SELECTION_PROMPT = "Select the default cron partition";

export function formatCronPartitionSelectionMessage(
  partitions: readonly CronStorePartitionInventory[],
  env: NodeJS.ProcessEnv,
): string {
  const inventory = partitions.length
    ? partitions.map((partition) => JSON.stringify(partition)).join("; ")
    : "(no persisted cron partitions)";
  const repair = formatDoctorRecoveryCommand("openclaw doctor --fix", env);
  return `Default cron partition selection is unresolved; cron is paused. Run ${repair} in an interactive terminal and complete the "${CRON_PARTITION_SELECTION_PROMPT}" selection step. Partition inventory: ${inventory}`;
}

export function formatCronPartitionFixHint(env: NodeJS.ProcessEnv): string {
  const repair = formatDoctorRecoveryCommand("openclaw doctor --fix", env);
  return `Run ${repair} in an interactive terminal and complete ${CRON_PARTITION_SELECTION_PROMPT}. --yes does not choose a partition.`;
}
