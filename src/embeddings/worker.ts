import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dimensions, load, model, revision } from "./blink.js";
import type { EmbeddingRequest } from "./local.js";

const dir = join(process.argv[2]!, revision);
const vectors = new Map<string, Float32Array>();
let idle: NodeJS.Timeout | undefined;
let encoder: ReturnType<typeof load> | undefined;
let db: DatabaseSync | undefined;

async function handle(request: EmbeddingRequest) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const embed = await (encoder ??= load(dir));
  if ("text" in request) {
    return { model, vector: Array.from(embed(request.text)) };
  }
  const { documents, query, limit, minScore = -1 } = request;
  if (!db) {
    db = new DatabaseSync(join(dir, "index.sqlite"), { timeout: 5000 });
    db.exec("CREATE TABLE IF NOT EXISTS docs (digest TEXT PRIMARY KEY, vector BLOB NOT NULL)");
  }
  const q = embed(query);
  if (!q.some(Boolean)) {
    return { hits: [] };
  }
  const get = db.prepare("SELECT vector FROM docs WHERE digest=?");
  const put = db.prepare("INSERT OR REPLACE INTO docs VALUES (?,?)");
  const scores: { index: number; score: number }[] = [];
  for (const [index, { title, text: body }] of documents.entries()) {
    const text = title ? title + "\n" + body : body;
    const digest = createHash("sha256").update(text).digest("hex");
    let vector = vectors.get(digest);
    if (!vector) {
      const saved = get.get(digest)?.vector;
      if (
        saved instanceof Uint8Array &&
        saved.byteLength === dimensions * Float32Array.BYTES_PER_ELEMENT
      ) {
        vector = new Float32Array(saved.slice().buffer);
      } else {
        vector = embed(text);
        put.run(digest, vector);
      }
      vectors.set(digest, vector);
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

process.on("disconnect", () => process.exit());
process.on("message", async (request: EmbeddingRequest) => {
  clearTimeout(idle);
  const result = await handle(request).catch(() => process.exit(1));
  process.send!(result);
  idle = setTimeout(() => process.exit(), 2000);
});
