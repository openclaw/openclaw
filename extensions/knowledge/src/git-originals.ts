import type { DatabaseSync } from "node:sqlite";
import type { EvidenceInspector, OriginalSink } from "./evidence-files.js";
import { ORIGINAL_MAX_BYTES } from "./git-history.js";

const CHUNK_BYTES = 64 * 1024;

/** Accept the verified bytes in the same transaction as the file plan. Small
 * originals are already in the citation inspector. Large originals are copied
 * in bounded chunks and verified against the accepted digest before commit. */
export function retainGitOriginals(
  db: DatabaseSync,
  scope: string,
  token: string,
  originals: Record<string, string>,
  inspector: EvidenceInspector,
) {
  const insert = db.prepare("INSERT INTO claim_git_originals_v1 VALUES(?,?,?,?,?)");
  const captured = new Set<string>();
  for (const [path, hash] of Object.entries(originals)) {
    if (captured.has(hash)) {
      continue;
    }
    let part = 0;
    inspector.copyOriginal(path, hash, {
      start(size) {
        if (size >= ORIGINAL_MAX_BYTES) {
          throw new Error("Original exceeds the Git checkpoint limit.");
        }
      },
      write(bytes) {
        for (let i = 0; i < bytes.length; i += CHUNK_BYTES) {
          insert.run(scope, token, hash, part++, bytes.subarray(i, i + CHUNK_BYTES));
        }
      },
    });
    if (!part) {
      insert.run(scope, token, hash, 0, new Uint8Array());
    }
    captured.add(hash);
  }
}

/** A lost acknowledgement retries the commit's private bytes, even if an editor
 * has since replaced the original. Older path-only jobs still use their hash fence. */
export function checkpointOriginalReader(db: DatabaseSync, scope: string, token: string) {
  const size = db.prepare(
    "SELECT sum(length(data)) AS n FROM claim_git_originals_v1 WHERE scope=? AND token=? AND hash=?",
  );
  const chunks = db.prepare(
    "SELECT data FROM claim_git_originals_v1 WHERE scope=? AND token=? AND hash=? ORDER BY part",
  );
  return (hash: string, sink: OriginalSink): boolean => {
    const n = size.get(scope, token, hash)?.n;
    if (typeof n !== "number") {
      return false;
    }
    sink.start(n);
    for (const row of chunks.iterate(scope, token, hash)) {
      if (!(row.data instanceof Uint8Array)) {
        throw new Error("Invalid checkpoint original.");
      }
      sink.write(row.data);
    }
    return true;
  };
}
