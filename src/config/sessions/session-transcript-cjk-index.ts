import type { DatabaseSync } from "node:sqlite";
import { sql, type Kysely, type ColumnType, type Expression } from "kysely";
import {
  createSqliteQueryCache,
  prepareSqliteQuerySync,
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
    db.exec(`CREATE TABLE session_transcript_fts_cjk_postings (
      gram INTEGER NOT NULL,
      id INTEGER NOT NULL REFERENCES session_transcript_fts_rows(id) ON DELETE CASCADE,
      PRIMARY KEY (gram, id), UNIQUE (id, gram)
    ) STRICT, WITHOUT ROWID`);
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
  db: Kysely<CjkDatabase>,
  terms: string[],
  scopedId?: Expression<number>,
) {
  const grams = [...cjkGrams(terms.join(" "), true)];
  const postings = db.selectFrom(TRANSCRIPT_CJK_POSTINGS).select("id");
  // A selected window or generation probes its own mapped IDs rather than
  // grouping every occurrence of a common pair across unrelated sessions.
  const matches = scopedId ? postings.where("id", "=", scopedId) : postings;
  // Probe the primary key directly for the common one-character or pair search.
  // For longer queries a single bound list intersects postings without a join or
  // SQL predicate per character. Source text verifies order and multiplicity.
  return grams.length === 1
    ? matches.where("gram", "=", grams[0]!)
    : matches
        .where(
          "gram",
          "in",
          /* kysely-allow-raw: expand the bounded numeric gram set with one SQLite parameter. */ sql<number>`(SELECT value FROM json_each(${JSON.stringify(grams)}))`,
        )
        .groupBy("id")
        .having((eb) => eb.fn.countAll(), "=", grams.length);
}

// Both MAXs are indexed endpoint seeks. Checkpoints point to live allocation IDs, not
// a historical maximum: cascading a tail deletion also rewinds the covered prefix.
function checkpoint(db: DatabaseSync) {
  return getNodeSqliteKysely<CjkDatabase>(db)
    .selectFrom(TRANSCRIPT_CJK_POSTINGS)
    .select((eb) => eb.fn.max<bigint | null>("id").as("id"))
    .where("gram", "=", sql.lit(CHECKPOINT));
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

const insertGrams = createSqliteQueryCache((db: DatabaseSync) => {
  const q = getNodeSqliteKysely<CjkDatabase>(db);
  return prepareSqliteQuerySync<{ id: bigint; grams: string }>(db, (param) =>
    q
      .insertInto(TRANSCRIPT_CJK_POSTINGS)
      .orIgnore()
      .columns(["gram", "id"])
      .expression(
        q
          .selectFrom(
            /* kysely-allow-raw: SQLite expands one message's distinct integers with one binding, regardless of message length. */
            sql<{ value: number }>`json_each(${param((row) => row.grams)})`.as("grams"),
          )
          .select(["value as gram", param((row) => row.id).as("id")]),
      ),
  );
});

export function indexTranscriptCjkRows(
  db: DatabaseSync,
  rows: readonly { id: bigint; text: string | null }[],
  contiguous: boolean,
): void {
  const insert = insertGrams(db);
  const last = contiguous ? rows.at(-1)?.id : undefined;
  for (const { id, text } of rows) {
    const grams = cjkGrams(text ?? "", false);
    if (id === last) {
      grams.add(CHECKPOINT);
    }
    if (grams.size) {
      insert({ id, grams: JSON.stringify([...grams]) });
    }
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
