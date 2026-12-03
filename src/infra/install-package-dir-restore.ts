import fs from "node:fs";

// The backup is authoritative for missing entries; never overwrite the held entries.
export function restoreMissingPackageEntries(
  backup: string,
  target: string,
  assertCurrent: () => void,
): void {
  fs.cpSync(backup, target, {
    recursive: true,
    verbatimSymlinks: true,
    force: false,
    mode: fs.constants.COPYFILE_EXCL,
    filter: (source, destination) => {
      assertCurrent();
      const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
      const sourceStat = fs.lstatSync(source);
      if (
        existing &&
        (existing.isDirectory() !== sourceStat.isDirectory() ||
          existing.isSymbolicLink() !== sourceStat.isSymbolicLink())
      ) {
        throw new Error(`install entry changed during rollback: ${destination}`);
      }
      return !existing || existing.isDirectory();
    },
  });
}
