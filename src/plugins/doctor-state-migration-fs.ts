import fs from "node:fs/promises";
import path from "node:path";
import { safeStat } from "../infra/path-existence.js";

export async function legacyStateFileExists(filePath: string): Promise<boolean> {
  return (await safeStat(filePath))?.isFile() ?? false;
}

export async function archiveLegacyStateSource(params: {
  filePath: string;
  archiveDirectory?: string;
  label: string;
  changes: string[];
  warnings: string[];
}): Promise<void> {
  const archiveBase = params.archiveDirectory
    ? path.join(params.archiveDirectory, path.basename(params.filePath))
    : params.filePath;
  let archivedPath = `${archiveBase}.migrated`;
  try {
    if (params.archiveDirectory) {
      if ((await fs.lstat(params.filePath)).isSymbolicLink()) {
        throw new Error("Cannot move a symbolic-link legacy source into an archive directory");
      }
      await fs.mkdir(params.archiveDirectory, { recursive: true });
    }
    if (await legacyStateFileExists(archivedPath)) {
      const [sourceBytes, archiveBytes] = await Promise.all([
        fs.readFile(params.filePath),
        fs.readFile(archivedPath),
      ]);
      if (sourceBytes.equals(archiveBytes)) {
        await fs.rm(params.filePath, { force: true });
        params.changes.push(
          `Removed already-archived ${params.label} legacy source ${params.filePath}`,
        );
        return;
      }
      for (let index = 2; ; index++) {
        archivedPath = `${archiveBase}.migrated.${index}`;
        if (!(await legacyStateFileExists(archivedPath))) {
          break;
        }
      }
    }
    await fs.rename(params.filePath, archivedPath);
    params.changes.push(`Archived ${params.label} legacy source -> ${archivedPath}`);
  } catch (err) {
    params.warnings.push(`Failed archiving ${params.label} legacy source: ${String(err)}`);
  }
}
