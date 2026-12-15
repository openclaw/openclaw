import fs, { constants } from "node:fs/promises";
import { readArchiveEntry } from "../infra/archive.js";

// A local archive can sit on a mount that never answers, and Node cannot cancel an in-flight
// filesystem call -- `process.exit()` waits for it too, so the read happens here. Exit 0 writes
// the manifest; exit 1 reports any failure, which the resolver leaves to its `npm pack` fallback.
const [source = "", dest = "", entry = "", limit = "0"] = process.argv.slice(-4);

try {
  // A staged copy is owed only when the destination differs from the source.
  if (dest !== source) {
    await fs.copyFile(source, dest, constants.COPYFILE_FICLONE);
  }
  process.stdout.write(await readArchiveEntry(dest, entry, { maxBytes: Number(limit) }));
} catch {
  process.exitCode = 1;
}
