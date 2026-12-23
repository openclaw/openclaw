import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
} from "../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { dimensions, load, model, revision } from "./blink.js";
import type { EmbeddingRequest } from "./local.js";

const dir = join(process.argv[2]!, revision);
let idle: NodeJS.Timeout | undefined;
let encoder: ReturnType<typeof load> | undefined;
let cache: ReturnType<typeof openCache> | undefined;

function openCache() {
  type Doc = { digest: string; vector: Uint8Array };
  const db = openNodeSqliteDatabase(join(dir, "index.sqlite"), { timeout: 5000 });
  const sql = getNodeSqliteKysely<{ docs: Doc }>(db);
  executeSqliteQuerySync(
    db,
    sql.schema
      .createTable("docs")
      .ifNotExists()
      .addColumn("digest", "text", (column) => column.primaryKey())
      .addColumn("vector", "blob", (column) => column.notNull()),
  );
  const get = prepareSqliteQueryTakeFirstSync<string, Pick<Doc, "vector">>(db, (param) =>
    sql
      .selectFrom("docs")
      .select("vector")
      .where(
        "digest",
        "=",
        param((digest) => digest),
      ),
  );
  const put = prepareSqliteQuerySync<Doc>(db, (param) => {
    const vector = param((row) => row.vector);
    return sql
      .insertInto("docs")
      .values({ digest: param((row) => row.digest), vector })
      .onConflict((conflict) => conflict.column("digest").doUpdateSet({ vector }));
  });
  return { db, get, put };
}

async function handle(request: EmbeddingRequest) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const embed = await (encoder ??= load(dir));
  if ("text" in request) {
    return { model, vector: Array.from(embed(request.text)) };
  }
  const { documents, query, limit, minScore = -1 } = request;
  const q = embed(query);
  if (!q.some(Boolean)) {
    return { hits: [] };
  }
  const { get, put } = (cache ??= openCache());
  const scores: { index: number; score: number }[] = [];
  for (const [index, { title, text: body }] of documents.entries()) {
    const text = title ? title + "\n" + body : body;
    const digest = createHash("sha256").update(text).digest("hex");
    const saved = get(digest)?.vector;
    let vector: Float32Array;
    if (
      saved instanceof Uint8Array &&
      saved.byteLength === dimensions * Float32Array.BYTES_PER_ELEMENT
    ) {
      vector = new Float32Array(saved.slice().buffer);
    } else {
      vector = embed(text);
      put({ digest, vector: new Uint8Array(vector.buffer) });
    }
    let score = 0;
    for (let i = 0; i < q.length; i++) {
      score += q[i]! * vector[i]!;
    }
    if (score >= minScore && (score !== 0 || vector.some(Boolean))) {
      scores.push({ index, score });
    }
  }
  return { hits: scores.toSorted((a, b) => b.score - a.score).slice(0, limit) };
}

process.once("disconnect", () => {
  clearTimeout(idle);
  cache?.db.close();
});
process.on("message", (request: EmbeddingRequest) => {
  clearTimeout(idle);
  void handle(request)
    .then((result) => {
      if (process.connected) {
        process.send!(result);
        idle = setTimeout(() => process.disconnect?.(), 2000);
      }
    })
    .catch(() => {
      process.exitCode = 1;
      if (process.connected) {
        process.disconnect?.();
      }
    });
});
