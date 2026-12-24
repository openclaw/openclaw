import type { CronStorePartitionInventory } from "../../state/openclaw-state-db-cron-identity-migration.js";

export const CRON_PARTITION_SELECTION_PROMPT = "Select the default cron partition";

export function formatCronPartitionSelectionMessage(
  partitions: readonly CronStorePartitionInventory[],
  repair = "openclaw doctor --fix",
): string {
  const inventory = partitions.length
    ? partitions.map((partition) => JSON.stringify(partition)).join("; ")
    : "(no persisted cron partitions)";
  return `Default cron partition selection is unresolved; cron is paused. Run ${repair} in an interactive terminal and complete the "${CRON_PARTITION_SELECTION_PROMPT}" selection step. Partition inventory: ${inventory}`;
}
