import type { DatabaseSync } from "node:sqlite";
import { sql, type ColumnType } from "kysely";
import type { TextQuery } from "../../infra/database-engine/text-contract.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { TRANSCRIPT_CJK_RUN } from "./session-transcript-search-policy.js";

export type CjkDatabase = DB & {
  session_transcript_fts: DB["session_transcript_fts"] & { rowid: number };
  session_transcript_cjk: { rowid: ColumnType<number, bigint, never>; tokens: string };
  session_transcript_cjk_rows: { id: bigint; checkpoint: number };
};

// This projection is optional on existing stores. Only its own table has a trigger:
// released writers can still insert and delete ordinary FTS identities unchanged.
export function ensureTranscriptCjkIndex(db: DatabaseSync): void {
  if (!tableExists(db, "session_transcript_cjk")) {
    db.exec(`CREATE VIRTUAL TABLE session_transcript_cjk USING fts5(
      tokens, content='', contentless_delete=1, tokenize='unicode61'
    );
    CREATE TABLE session_transcript_cjk_rows (
      id INTEGER PRIMARY KEY REFERENCES session_transcript_fts_rows(id) ON DELETE CASCADE,
      checkpoint INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX session_transcript_cjk_checkpoints ON session_transcript_cjk_rows(id) WHERE checkpoint=1;
    CREATE TRIGGER session_transcript_cjk_rows_delete AFTER DELETE ON session_transcript_cjk_rows
    BEGIN DELETE FROM session_transcript_cjk WHERE rowid=OLD.id; END;`);
  }
}

function encodedRuns(text: string): string[] {
  return Array.from(text.matchAll(TRANSCRIPT_CJK_RUN), ([run]) =>
    Array.from(run, (scalar) => `u${scalar.codePointAt(0)!.toString(16)}`).join(" "),
  );
}

export function transcriptCjkMatch(terms: string[]): TextQuery {
  return {
    kind: "all",
    clauses: terms.flatMap(encodedRuns).map((text) => ({ kind: "phrase", text })),
  };
}

// Both MAXs are indexed endpoint seeks. Checkpoints point to live allocation IDs, not
// a historical maximum: cascading a tail deletion also rewinds the covered prefix.
function checkpoint(db: DatabaseSync) {
  return getNodeSqliteKysely<CjkDatabase>(db)
    .selectFrom("session_transcript_cjk_rows")
    .select((eb) => eb.fn.max<bigint | null>("id").as("id"))
    .where("checkpoint", "=", sql.lit(1));
}

export function transcriptCjkIndexCaughtUp(db: DatabaseSync, before?: bigint): boolean {
  const q = getNodeSqliteKysely<CjkDatabase>(db);
  const end = q
    .selectFrom("session_transcript_fts_rows")
    .select((eb) => eb.fn.max("id").as("id"))
    .$if(before !== undefined, (b) => b.where("id", "<", sql<number>`${before}`));
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      q.selectNoFrom(
        /* kysely-allow-raw: SQLite IS compares both integer endpoints exactly, including two empty tables. */
        sql<number>`(${end}) IS (${checkpoint(db)})`.as("ready"),
      ),
    )?.ready,
  );
}

export function indexTranscriptCjkRows(
  db: DatabaseSync,
  rows: readonly { id: bigint; text: string | null }[],
  contiguous: boolean,
): void {
  const q = getNodeSqliteKysely<CjkDatabase>(db);
  const tokens = rows.flatMap(({ id, text }) => {
    const encoded = text && encodedRuns(text).join(" gap ");
    return encoded ? [{ rowid: id, tokens: encoded }] : [];
  });
  const last = contiguous ? rows.at(-1)?.id : undefined;
  const owners = tokens.map(({ rowid }) => ({ id: rowid, checkpoint: Number(rowid === last) }));
  if (last !== undefined && owners.at(-1)?.id !== last) {
    owners.push({ id: last, checkpoint: 1 });
  }
  if (owners.length) {
    executeSqliteQuerySync(db, q.replaceInto("session_transcript_cjk_rows").values(owners));
  }
  if (tokens.length) {
    executeSqliteQuerySync(db, q.replaceInto("session_transcript_cjk").values(tokens));
  }
}

/** Publish at most one bounded keyset page with its checkpoint in the maintenance transaction. */
export function maintainTranscriptCjkIndex(db: EngineConnection, readinessOnly: boolean): boolean {
  if (isPostgresSqlConnection(db)) {
    return false;
  }
  ensureTranscriptCjkIndex(db);
  if (readinessOnly) {
    return !transcriptCjkIndexCaughtUp(db);
  }
  const q = getNodeSqliteKysely<CjkDatabase>(db);
  const through = executeSqliteQueryTakeFirstSync(
    db,
    q.selectNoFrom((eb) => eb.cast<string | null>(checkpoint(db), "text").as("id")),
  )?.id;
  // Stream at most one large message beyond the byte budget. Keep identities in their
  // exact 64-bit representation across the JS boundary, including older imported stores.
  const page = q
    .selectFrom("session_transcript_fts_rows as mapped")
    .leftJoin("session_transcript_fts as f", "f.rowid", "mapped.id")
    .$if(through != null, (b) => b.where("mapped.id", ">", sql<number>`${through}`))
    .select((eb) => [eb.cast<string>("mapped.id", "text").as("id"), "f.text"])
    .orderBy("mapped.id")
    .limit(128);
  const rows = [];
  let chars = 0;
  for (const row of iterateSqliteQuerySync(db, page)) {
    rows.push({ id: BigInt(row.id), text: row.text });
    chars += row.text?.length ?? 0;
    if (chars >= 128 * 1024) {
      break;
    }
  }
  indexTranscriptCjkRows(db, rows, true);
  return rows.length === 128 || chars >= 128 * 1024;
}
