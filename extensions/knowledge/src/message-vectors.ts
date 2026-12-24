import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  openNodeSqliteDatabase,
  runSqliteImmediateTransactionSync,
  sqliteStringSet,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";

type Vector = { hash: string; vector: number[] };
export type SemanticQuery = {
  identity: string;
  vector: number[];
  floor: number;
  batch: number;
  cache: boolean;
  updates?: Vector[];
};

type Schema = { vectors: { hash: string; vector: Uint8Array } };

export class MessageVectors {
  private db?: DatabaseSync;
  private identity?: string;

  close() {
    this.db?.close();
    this.db = undefined;
  }

  rank(query: SemanticQuery, hashes: ReadonlySet<string>) {
    const missing = new Set(hashes);
    const matches: { hash: string; score: number }[] = [];
    let totalDistance = 0;
    const compare = (hash: string, vector: Float32Array | number[]) => {
      if (vector.length !== query.vector.length || !missing.delete(hash)) {
        return;
      }
      let score = 0;
      for (let i = 0; i < vector.length; i++) {
        score += vector[i]! * query.vector[i]!;
      }
      totalDistance += 1 - score;
      if (score >= query.floor) {
        matches.push({ hash, score });
      }
    };

    if (!query.cache || this.identity !== query.identity) {
      this.close();
    }
    if (query.cache) {
      if (!this.db) {
        this.db = openNodeSqliteDatabase(":memory:");
        this.db.exec("CREATE TABLE vectors (hash TEXT PRIMARY KEY, vector BLOB NOT NULL) STRICT");
        this.identity = query.identity;
      }
      const db = this.db;
      const sql = getNodeSqliteKysely<Schema>(db);
      const updates = (query.updates ?? []).filter((row) => hashes.has(row.hash));
      if (updates.length) {
        runSqliteImmediateTransactionSync(
          db,
          () => {
            executeSqliteQuerySync(
              db,
              sql.deleteFrom("vectors").where("hash", "not in", sqliteStringSet([...hashes])),
            );
            executeSqliteQuerySync(
              db,
              sql
                .insertInto("vectors")
                .values(
                  updates.map(({ hash, vector }) => ({
                    hash,
                    vector: new Uint8Array(Float32Array.from(vector).buffer),
                  })),
                )
                .onConflict((oc) =>
                  oc.column("hash").doUpdateSet((eb) => ({ vector: eb.ref("excluded.vector") })),
                ),
            );
          },
          { operationLabel: "knowledge.messageVectors" },
        );
      }
      for (const { hash, vector } of iterateSqliteQuerySync(
        db,
        sql.selectFrom("vectors").selectAll(),
      )) {
        if (hashes.has(hash)) {
          const bytes = vector.byteOffset % 4 ? Uint8Array.from(vector) : vector;
          compare(hash, new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));
        }
      }
    } else {
      for (const row of query.updates ?? []) {
        compare(row.hash, row.vector);
      }
    }
    const count = hashes.size - missing.size;
    const maxDistance = count >= 10 ? (0.75 * totalDistance) / count : 0.4;
    const ranked = matches
      .filter((m) => 1 - m.score <= maxDistance)
      .toSorted((a, b) => b.score - a.score || a.hash.localeCompare(b.hash));
    return { ranked, missing };
  }
}
