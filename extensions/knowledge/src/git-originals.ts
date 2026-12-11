import type { DatabaseSync } from "node:sqlite";
import type { EvidenceInspector, OriginalSink } from "./evidence-files.js";
import {
  assertGitContentPath,
  isMediaOriginal,
  CLAIM_GROUP_ORIGINAL_BYTES,
  PENDING_ORIGINAL_CHUNKS,
} from "./git-history.js";
import type { Evidence } from "./model.js";

const CHUNK_BYTES = 64 * 1024;
const chunkCount = (bytes: number) => Math.max(1, Math.ceil(bytes / CHUNK_BYTES));

/** Paths belong in the Git plan. All paths with the same digest share one
 * verified byte snapshot prepared before the acceptance transaction. */
export class GroupOriginals {
  readonly paths: Record<string, string> = {};
  private readonly byDigest = new Map<string, Uint8Array>();
  private bytes = 0;
  private chunks = 0;

  constructor(private readonly scope: string) {}

  collect(evidence: Evidence, size: number, inspector: EvidenceInspector) {
    if (isMediaOriginal(evidence)) {
      return;
    }
    assertGitContentPath(`${this.scope}/${evidence.path}`);
    this.paths[evidence.path] = evidence.sha256;
    if (this.byDigest.has(evidence.sha256)) {
      return;
    }
    this.bytes += size;
    this.chunks += chunkCount(size);
    if (this.bytes > CLAIM_GROUP_ORIGINAL_BYTES || this.chunks > PENDING_ORIGINAL_CHUNKS) {
      throw new Error(
        `A claim group can retain up to ${CLAIM_GROUP_ORIGINAL_BYTES / (1024 * 1024)} MiB of distinct originals in at most ${PENDING_ORIGINAL_CHUNKS} chunks. Split the group and retry with the same request IDs. ` +
          "If one claim exceeds the limit on its own, it needs smaller evidence inputs.",
      );
    }
    this.byDigest.set(evidence.sha256, inspector.originalBytes(evidence, size));
  }

  retain(db: DatabaseSync, scope: string, token: string) {
    if (!this.chunks) {
      return;
    }
    // The immediate transaction serializes this reservation across every partition.
    const pending = db.prepare("SELECT count(*) AS n FROM claim_git_originals_v1").get()!;
    if (Number(pending.n) + this.chunks > PENDING_ORIGINAL_CHUNKS) {
      throw new Error(
        "The vault has insufficient space for more pending Git originals. Resume its pending Git checkpoints, then retry with the same request IDs.",
      );
    }
    const insert = db.prepare("INSERT INTO claim_git_originals_v1 VALUES(?,?,?,?,?)");
    for (const [hash, bytes] of this.byDigest) {
      for (let part = 0; part < chunkCount(bytes.length); part++) {
        const start = part * CHUNK_BYTES;
        insert.run(scope, token, hash, part, bytes.subarray(start, start + CHUNK_BYTES));
      }
    }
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
