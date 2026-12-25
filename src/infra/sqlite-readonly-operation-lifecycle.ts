import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SqliteReadOnlyOperations } from "./sqlite-readonly-operation-registry.js";

const sqliteReadOnlyOperationProcessLifecycle = {
  "startupMetadata.readCurrent": "retire-after-result",
  "startupMetadata.rollbackRecoveryRequired": "retire-after-result",
} as const satisfies Partial<Record<keyof SqliteReadOnlyOperations, "retire-after-result">>;

export function sqliteReadOnlyOperationRequiresProcessRetirement(
  type: string,
  result?: unknown,
): boolean {
  if (type === "stateSchema.inspectSnapshot") {
    // An exceptional result can retain an unclosed native snapshot handle.
    return asOptionalRecord(asOptionalRecord(result)?.value)?.ok === false;
  }
  return type in sqliteReadOnlyOperationProcessLifecycle;
}
