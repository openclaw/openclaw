import fs from "node:fs/promises";
import { ignoreMissingPath } from "./errno.js";

const root = await fs.realpath(process.argv[2]!).catch(ignoreMissingPath);
if (root) {
  const names = await fs.readdir(root);
  const candidates = names.filter((name) => name.startsWith("openclaw-backup-"));
  process.stdout.write([root, ...candidates].join("\0"));
}
