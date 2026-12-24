import { z } from "zod";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { withSqliteDatabaseWriteScope } from "../infra/sqlite-database-admission.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { isSafeTemplateRelativePath } from "./schema-portability.js";

const scope = "template-scripts";
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const receiptSchema = z.object({
  integrity: digest,
  files: z.array(
    z.object({
      path: z.string().refine(isSafeTemplateRelativePath),
      sourcePath: z.string().refine(isSafeTemplateRelativePath).optional(),
      digest,
      skill: z.object({ path: z.string().refine(isSafeTemplateRelativePath), digest }).optional(),
    }),
  ),
});
export type TemplateScriptReceipt = z.infer<typeof receiptSchema>;

export function readTemplateScriptsInDatabase(db: EngineConnection, workspace: string) {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<Pick<DB, "cache_entries">>(db)
      .selectFrom("cache_entries")
      .select("value_json")
      .where("scope", "=", scope)
      .where("key", "=", workspace),
  );
  return row?.value_json ? receiptSchema.parse(JSON.parse(row.value_json)) : undefined;
}

export function saveTemplateScriptsInDatabase(
  db: EngineConnection,
  input: { workspace: string; receipt: TemplateScriptReceipt },
) {
  const data = { value_json: JSON.stringify(input.receipt), updated_at: Date.now() };
  withSqliteDatabaseWriteScope(db, [], () =>
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<DB, "cache_entries">>(db)
        .insertInto("cache_entries")
        .values({ scope, key: input.workspace, ...data })
        .onConflict((c) => c.columns(["scope", "key"]).doUpdateSet(data)),
    ),
  );
}

export function deleteTemplateScriptsInDatabase(db: EngineConnection) {
  withSqliteDatabaseWriteScope(db, [], () =>
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<DB, "cache_entries">>(db)
        .deleteFrom("cache_entries")
        .where("scope", "=", scope),
    ),
  );
}
