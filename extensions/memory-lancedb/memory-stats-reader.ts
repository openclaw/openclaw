import { existsSync, readFileSync } from "node:fs";
import type { Connection, Table } from "@lancedb/lancedb";
import { resolveLocalTablePath } from "./lancedb-custody.js";
import { hasAgentScopeColumn, quoteLanceSqlString } from "./lancedb-schema.js";

type MemoryStatsRequest = {
  page?: { cursor?: string };
  dbPath: string;
  storageOptions?: Record<string, string>;
  tableName: string;
  predicate: string;
};

// Four full-size stored memories fit the feature tool's 256 KiB JSON response even with escaped text.
const importPageSize = 4;
async function readPage(table: Table, predicate: string, cursor?: string) {
  const { isRecallableMemoryText } = await import("./memory-policy.js");
  // A deletion behind the cursor cannot shift the next unread row past this page.
  const rows = await table
    .query()
    .where(cursor ? `(${predicate}) AND id > ${quoteLanceSqlString(cursor)}` : predicate)
    .select(["id", "text", "createdAt"])
    .orderBy({ columnName: "id", ascending: true })
    .limit(importPageSize + 1)
    .toArray();
  const entries: { id: string; text: string; createdAt: number }[] = [];
  let lastId: string | undefined;
  for (const { id, text, createdAt } of rows.slice(0, importPageSize)) {
    if (typeof id !== "string" || typeof text !== "string" || typeof createdAt !== "number") {
      throw new Error("A LanceDB memory is missing its ID, text, or creation date.");
    }
    lastId = id;
    if (isRecallableMemoryText(text)) {
      entries.push({ id, text, createdAt });
    }
  }
  return {
    entries,
    ...(rows.length > importPageSize ? { nextCursor: lastId } : {}),
  };
}

// The child owns uncancellable native calls and only reads existing memory data. It takes
// no custody lease, so it never writes into the table directory; `ltm optimize` prunes no
// versions, so the files it reads survive compaction.
export async function runMemoryStatsReader(
  loadLanceDbModule: typeof import("./lancedb-runtime.js").loadLanceDbModule,
): Promise<void> {
  const input: MemoryStatsRequest = JSON.parse(readFileSync(0, "utf8"));
  let db: Connection | undefined;
  let table: Table | undefined;
  const result: {
    legacy?: true;
    count?: number;
    page?: Awaited<ReturnType<typeof readPage>>;
    error?: string;
  } = !input.page ? { count: 0 } : { page: { entries: [] } };
  try {
    const localPath = resolveLocalTablePath(input.dbPath);
    if (localPath === null || existsSync(localPath)) {
      const lancedb = await loadLanceDbModule();
      db = await lancedb.connect(input.dbPath, { storageOptions: input.storageOptions });
      if ((await db.tableNames()).includes(input.tableName)) {
        table = await db.openTable(input.tableName);
        const schema = await table.schema();
        if (!hasAgentScopeColumn(schema)) {
          result.legacy = true;
        } else if (!input.page) {
          result.count = await table.countRows(input.predicate);
        } else {
          result.page = await readPage(table, input.predicate, input.page.cursor);
        }
      }
    }
  } catch (error) {
    result.error = String(error);
  } finally {
    table?.close();
    db?.close();
  }
  process.stdout.write(JSON.stringify(result));
}
