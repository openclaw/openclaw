import fs from "node:fs";
import path from "node:path";
import { hasErrnoCode } from "./errno.js";

export type ManagedHandoffStoreDefect =
  | "unsafe-file"
  | "unsafe-directory"
  | "unreadable-database"
  | "undecodable-record";

export function quarantineManagedHandoffStore(
  databasePath: string,
  defect: ManagedHandoffStoreDefect,
  warn: (message: string) => void = (message) => console.warn(message),
): string | undefined {
  const retained = `${databasePath}.${defect}.${Date.now()}`;
  try {
    fs.renameSync(databasePath, retained);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    try {
      fs.rmSync(databasePath, { force: true });
    } catch {
      return undefined;
    }
    warn(
      `[openclaw] managed handoff lease store was ${defect}; removed ${path.basename(databasePath)} to restore updates`,
    );
    return undefined;
  }
  warn(
    `[openclaw] managed handoff lease store was ${defect}; retained it as ${path.basename(retained)} and started a new one`,
  );
  return retained;
}
