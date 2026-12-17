import fs from "node:fs";

export const APPLIED_UPGRADE_PREFIX = ".upgraded-";
export const UPGRADE_WORK_PREFIX = ".upgrade-";

export function fsyncPath(pathname: string, directory = false): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(pathname, directory ? "r" : "r+");
    fs.fsyncSync(fd);
  } catch (error) {
    // Windows cannot open directories for fsync; the rename is still durable there.
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (!(directory && (code === "EISDIR" || code === "EPERM" || code === "EACCES"))) {
      throw error;
    }
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}
