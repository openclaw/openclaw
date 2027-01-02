import fs from "node:fs/promises";
import { ignoreMissingPath } from "./errno.js";

export const backupScratchName =
  /^openclaw-backup-(?:owned-|retired-)?(?:[A-Za-z0-9]{6}|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/u;

export async function listBackupScratch(folder: string) {
  const root = await fs.realpath(folder).catch(ignoreMissingPath);
  if (!root) {
    return undefined;
  }
  const names = await fs.readdir(root);
  return { root, names: names.filter((name) => backupScratchName.test(name)) };
}
