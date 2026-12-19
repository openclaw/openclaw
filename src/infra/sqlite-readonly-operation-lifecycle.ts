import type { SqliteReadOnlyOperations } from "./sqlite-readonly-operation-registry.js";

const sqliteReadOnlyOperationProcessLifecycle = {
  "startupMetadata.readCurrent": "retire-after-result",
  "startupMetadata.rollbackRecoveryRequired": "retire-after-result",
} as const satisfies Partial<Record<keyof SqliteReadOnlyOperations, "retire-after-result">>;

export function sqliteReadOnlyOperationRequiresProcessRetirement(type: string): boolean {
  return type in sqliteReadOnlyOperationProcessLifecycle;
}
