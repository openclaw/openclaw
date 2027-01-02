import type { DatabaseSync } from "node:sqlite";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SqliteVectorPlan, VectorKnnResponse } from "./sqlite-vector-types.js";
import { matchesVectorRow } from "./vector-contract.js";

const MAX_VECTOR_KNN_K = 4096;

export function runSqliteVectorQuery(
  db: Pick<DatabaseSync, "prepare">,
  plan: SqliteVectorPlan,
): VectorKnnResponse {
  const run = (candidateLimit: number) => {
    const parameters = [...plan.query.parameters];
    parameters[plan.candidateParameter] = candidateLimit;
    const rows = db.prepare(plan.query.sql).all(...parameters);
    for (const row of rows) {
      if (!matchesVectorRow(row, plan.rowShape)) {
        throw new Error("memory vector KNN query returned an invalid row");
      }
      const prefix = plan.textPrefix;
      const text = prefix && row[prefix.column];
      if (prefix && typeof text === "string") {
        row[prefix.column] = truncateUtf16Safe(text, prefix.maxChars);
      }
    }
    return rows;
  };
  const candidateLimit = Math.min(plan.limit * 8, MAX_VECTOR_KNN_K);
  let rows = run(candidateLimit);
  if (rows.length < plan.limit) {
    const count = Number(
      db.prepare(plan.scopeCount.sql).get(...plan.scopeCount.parameters)?.count ?? 0,
    );
    if (count > rows.length) {
      const vectorCount = Number(
        db
          .prepare(`SELECT COUNT(*) AS count FROM (SELECT 1 FROM ${plan.vectorTable} LIMIT ?)`)
          .get(MAX_VECTOR_KNN_K + 1)?.count ?? 0,
      );
      const widenedLimit = Math.min(vectorCount, MAX_VECTOR_KNN_K);
      if (widenedLimit > candidateLimit) {
        rows = run(widenedLimit);
      }
      if (vectorCount > MAX_VECTOR_KNN_K && rows.length < Math.min(plan.limit, count)) {
        return { rows: [], fallbackScanRequired: true };
      }
    }
  }
  return { rows, fallbackScanRequired: false };
}
