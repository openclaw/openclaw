import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

type Variant = { fileName: string; source: Buffer };
const suffixes = [".br", ".gz"] as const;
const maxEntryBytes = 4 * 1024 * 1024;

function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function checksum(key: string, br: Uint8Array | null, gz: Uint8Array | null) {
  return digest(JSON.stringify([key, br && digest(br), gz && digest(gz)]));
}

// Offline build cache, not Gateway state. The caller supplies a trusted private directory.
// Raw SQLite keeps this optional build path free of runtime DB setup and dependencies.
export function openControlUiSidecarCache(
  root: string,
  policyFiles: readonly string[],
  maxBytes = 64 * 1024 * 1024,
) {
  if (!path.isAbsolute(root)) {
    return undefined;
  }
  let database: DatabaseSync | undefined;
  function close() {
    try {
      database?.close();
    } catch {
      // Cache cleanup must not change the build result.
    }
  }
  try {
    const identity = digest(
      JSON.stringify([
        process.platform,
        process.arch,
        process.versions,
        ...policyFiles.map((file) => digest(fs.readFileSync(file))),
      ]),
    );
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path.join(root, "control-ui-sidecars-v1.sqlite"));
    database = db;
    // Default rollback journaling and no busy wait: another builder can win the write.
    // A busy or full cache is expendable; canonical compression is not.
    const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
    const pages = Math.floor(maxBytes / pageSize);
    if (db.prepare("PRAGMA max_page_count = " + pages).get()?.max_page_count !== pages) {
      close();
      return undefined;
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS sidecars (
        key TEXT NOT NULL UNIQUE,
        br BLOB,
        gz BLOB,
        checksum TEXT NOT NULL
      ) STRICT
    `);
    const read = db.prepare(
      "SELECT br, gz, checksum FROM sidecars WHERE key = ? AND coalesce(length(br), 0) + coalesce(length(gz), 0) <= ?",
    );
    const write = db.prepare("INSERT OR REPLACE INTO sidecars VALUES (?, ?, ?, ?)");
    const evict = db.prepare(
      "DELETE FROM sidecars WHERE rowid IN (SELECT rowid FROM sidecars ORDER BY rowid LIMIT 64)",
    );
    let hits = 0;
    return {
      close,
      get hits() {
        return hits;
      },
      async resolve(
        fileName: string,
        source: Buffer,
        boot: boolean,
        compress: () => Promise<Variant[]>,
      ): Promise<Variant[]> {
        const key = digest(JSON.stringify([identity, fileName, boot, digest(source)]));
        try {
          const cached = read.get(key, maxEntryBytes);
          if (cached) {
            const { br, gz } = cached;
            if (
              (br === null || br instanceof Uint8Array) &&
              (gz === null || gz instanceof Uint8Array) &&
              cached.checksum === checksum(key, br, gz)
            ) {
              hits++;
              return [br, gz].flatMap((value, index) =>
                value === null
                  ? []
                  : [{ fileName: fileName + suffixes[index], source: Buffer.from(value) }],
              );
            }
          }
        } catch {
          // Read failures, including lock contention, are cache misses.
        }

        const variants = await compress();
        const br =
          variants.find((variant) => variant.fileName === fileName + ".br")?.source ?? null;
        const gz =
          variants.find((variant) => variant.fileName === fileName + ".gz")?.source ?? null;
        const bytes = (br?.byteLength ?? 0) + (gz?.byteLength ?? 0);
        if (bytes <= Math.min(maxEntryBytes, maxBytes / 4)) {
          try {
            const sum = checksum(key, br, gz);
            try {
              write.run(key, br, gz, sum);
            } catch (error) {
              // SQLITE_FULL: evict a bounded batch of oldest entries, then retry once.
              if (
                typeof error === "object" &&
                error !== null &&
                "errcode" in error &&
                error.errcode === 13
              ) {
                evict.run();
                write.run(key, br, gz, sum);
              }
            }
          } catch {
            // Cache writes never override the canonical result.
          }
        }
        return variants;
      },
    };
  } catch {
    close();
    return undefined;
  }
}
