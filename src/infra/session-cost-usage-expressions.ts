import {
  collectErrorGraphCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import {
  expressionBuilder,
  type Expression,
  type ExpressionWrapper,
  type ExtractTypeFromReferenceExpression,
} from "kysely";
import type { DB } from "../state/openclaw-agent-db.generated.js";

const cacheExpressions = expressionBuilder<Pick<DB, "cache_entries">, "cache_entries">();

export const USAGE_CACHE_READ_BYTES = 16 * 1024 * 1024;
const USAGE_MEMORY_BUDGET_CODE = "ERR_USAGE_COST_MEMORY_BUDGET";

export class UsageMemoryLimitError extends WorkerTaskError {
  constructor() {
    const message = "Usage data exceeds the worker memory budget. Try a shorter date range.";
    super(message, "unavailable", {
      cause: Object.assign(new Error(message), { code: USAGE_MEMORY_BUDGET_CODE }),
    });
  }
}

export function isUsageCostMemoryFailure(error: unknown): boolean {
  return collectErrorGraphCandidates(error, (entry) =>
    entry instanceof AggregateError
      ? [entry.cause, ...entry.errors]
      : entry instanceof Error
        ? [entry.cause]
        : [],
  ).some((entry) => {
    const code = extractErrorCode(entry);
    return code === USAGE_MEMORY_BUDGET_CODE || code === "ERR_WORKER_OUT_OF_MEMORY";
  });
}

export function boundedUsagePayload<T>(
  value: Expression<T>,
  bytes: Expression<number>,
  limit = USAGE_CACHE_READ_BYTES,
) {
  return cacheExpressions.case().when(bytes, "<=", limit).then(value).else(null).end();
}

export function chargeUsagePayload(budget: { remainingBytes: number }, bytes: number): void {
  budget.remainingBytes -= bytes;
  if (budget.remainingBytes < 0) {
    throw new UsageMemoryLimitError();
  }
}

export function usageCacheJsonText(value: string | Uint8Array) {
  return typeof value === "string"
    ? value
    : cacheExpressions.cast<string>(cacheExpressions.val(value), "text");
}

export function boundedUsageCacheColumn<Column extends "value_json" | "blob">(
  column: Column,
  budget?: { remainingBytes: number },
): ExpressionWrapper<
  Pick<DB, "cache_entries">,
  "cache_entries",
  ExtractTypeFromReferenceExpression<Pick<DB, "cache_entries">, "cache_entries", Column> | null
> {
  if (!budget) {
    return cacheExpressions.ref(column);
  }
  return cacheExpressions
    .case()
    .when(
      cacheExpressions.fn<number>(column === "value_json" ? "octet_length" : "length", [column]),
      "<=",
      column === "value_json" ? 64 * 1024 : Math.min(1024 * 1024, budget.remainingBytes),
    )
    .then(cacheExpressions.ref(column))
    .else(null)
    .end();
}
