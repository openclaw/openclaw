import type { DatabaseSync } from "node:sqlite";
import { sql, type Kysely, type ColumnType, type Expression } from "kysely";
import { jsonArrayElements } from "../../infra/database-engine/json-values.js";
import {
  createSqliteQueryCache,
  prepareSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { createSqliteTableWithoutRowid } from "../../state/sqlite-table-layout-migration.js";
import { TRANSCRIPT_CJK_RUN } from "./session-transcript-search-policy.js";

export type CjkDatabase = DB & {
  session_transcript_fts: DB["session_transcript_fts"] & { rowid: number };
  session_transcript_fts_cjk_postings: { gram: number; id: ColumnType<number, bigint, never> };
};

export const TRANSCRIPT_CJK_POSTINGS = "session_transcript_fts_cjk_postings";
// The checkpoint is outside both gram ranges. Each pair is an exact integer
// even at U+10FFFF: radix + first * radix + second stays below 2^41.
const SCALAR_RADIX = 0x110000;
const CHECKPOINT = -1;

export function ensureTranscriptCjkIndex(db: DatabaseSync): void {
  if (!tableExists(db, TRANSCRIPT_CJK_POSTINGS)) {
    // Git snapshots omit the word FTS family and rebuild it from transcripts.
    // Keep this projection in that family, with no standalone trigger or index.
    createSqliteTableWithoutRowid(
      db,
      TRANSCRIPT_CJK_POSTINGS,
      `(
      gram INTEGER NOT NULL,
      id INTEGER NOT NULL REFERENCES session_transcript_fts_rows(id) ON DELETE CASCADE,
      PRIMARY KEY (gram, id), UNIQUE (id, gram)
    )`,
      "STRICT",
    );
  }
}

function cjkGrams(text: string, forQuery: boolean): Set<number> {
  const grams = new Set<number>();
  for (const [run] of text.matchAll(TRANSCRIPT_CJK_RUN)) {
    let previous: number | undefined;
    for (const ch of run) {
      const scalar = ch.codePointAt(0)!;
      if (!forQuery || ch.length === run.length) {
        grams.add(scalar);
      }
      if (previous !== undefined) {
        grams.add(SCALAR_RADIX + previous * SCALAR_RADIX + scalar);
      }
      previous = scalar;
    }
  }
  return grams;
}

export function transcriptCjkCandidates(
  db: EngineConnection,
  terms: string[],
  scopedId?: Expression<number>,
) {
  const grams = [...cjkGrams(terms.join(" "), true)];
  const q = getNodeSqliteKysely<CjkDatabase>(db);
  const postings = q.selectFrom(TRANSCRIPT_CJK_POSTINGS).select("id");
  // A selected window or generation probes its own mapped IDs rather than
  // grouping every occurrence of a common pair across unrelated sessions.
  const matches = scopedId ? postings.where("id", "=", scopedId) : postings;
  // Probe the primary key directly for the common one-character or pair search.
  // For longer queries a single bound list intersects postings without a join or
  // SQL predicate per character. Source text verifies order and multiplicity.
  return grams.length === 1
    ? matches.where("gram", "=", grams[0]!)
    : matches
        .where("gram", "in", selectGrams(db, sql.val(JSON.stringify(grams))))
        .groupBy("id")
        .having((eb) => eb.fn.countAll(), "=", grams.length);
}

// Seek past the last live checkpoint. A cascading tail delete rewinds coverage;
// the empty-prefix bound is strictly below every signed 64-bit SQLite identity.
export function unindexedTranscriptRows(q: Kysely<CjkDatabase>) {
  const checkpoint = q
    .selectFrom(TRANSCRIPT_CJK_POSTINGS)
    .select((eb) => eb.fn.max<number | null>("id").as("id"))
    .where("gram", "=", sql.lit(CHECKPOINT));
  return q
    .selectFrom("session_transcript_fts_rows as mapped")
    .where((eb) => eb("mapped.id", ">", eb.fn.coalesce(checkpoint, eb.lit(-1e20))));
}

function selectGrams(db: EngineConnection, encoded: Expression<string>) {
  return getNodeSqliteKysely<CjkDatabase>(db)
    .selectFrom(jsonArrayElements(db, encoded).as("grams"))
    .select((eb) => eb.cast<number>("value", "bigint").as("gram"));
}

const insertGrams = createSqliteQueryCache((db: DatabaseSync) => {
  const q = getNodeSqliteKysely<CjkDatabase>(db);
  return prepareSqliteQuerySync<{ id: bigint; grams: string; first: bigint }>(db, (param) => {
    const grams = selectGrams(
      db,
      param((row) => row.grams),
    );
    const first = param((row) => row.first);
    const gap = unindexedTranscriptRows(q)
      .select("mapped.id")
      .where((eb) => eb("mapped.id", "<", eb.cast<number>(first, "integer")));
    return q
      .insertInto(TRANSCRIPT_CJK_POSTINGS)
      .columns(["gram", "id"])
      .expression(
        q
          .selectFrom(grams.as("postings"))
          .select(["gram", param((row) => row.id).as("id")])
          // An append ahead of the backfill writes its grams but not the checkpoint.
          .where((eb) => eb.or([eb("gram", "!=", sql.lit(CHECKPOINT)), eb.not(eb.exists(gap))])),
      )
      .onConflict((conflict) => conflict.columns(["gram", "id"]).doNothing());
  });
});

export function indexTranscriptCjkRows(
  db: DatabaseSync,
  rows: readonly { id: bigint; text: string | null }[],
): void {
  const insert = insertGrams(db);
  const last = rows.at(-1)?.id;
  for (const { id, text } of rows) {
    const grams = cjkGrams(text ?? "", false);
    if (id === last) {
      grams.add(CHECKPOINT);
    }
    if (grams.size) {
      insert({ id, grams: JSON.stringify([...grams]), first: rows[0]!.id });
    }
  }
}

/** Publish at most one bounded keyset page with its checkpoint in the maintenance transaction. */
export function maintainTranscriptCjkIndex(db: EngineConnection, readinessOnly: boolean): boolean {
  if (isPostgresSqlConnection(db)) {
    return false;
  }
  ensureTranscriptCjkIndex(db);
  // Preflight needs only the first pending identity, never its potentially large FTS text.
  const page = unindexedTranscriptRows(getNodeSqliteKysely<CjkDatabase>(db))
    .select((eb) => eb.cast<string>("mapped.id", "text").as("id"))
    .$if(!readinessOnly, (b) =>
      b.leftJoin("session_transcript_fts as f", "f.rowid", "mapped.id").select("f.text"),
    )
    .orderBy("mapped.id")
    .limit(readinessOnly ? 1 : 128);
  const rows = [];
  let chars = 0;
  for (const row of iterateSqliteQuerySync(db, page)) {
    if (readinessOnly) {
      return true;
    }
    rows.push({ id: BigInt(row.id), text: row.text ?? null });
    chars += row.text?.length ?? 0;
    if (chars >= 128 * 1024) {
      break;
    }
  }
  indexTranscriptCjkRows(db, rows);
  return rows.length === 128 || chars >= 128 * 1024;
}
