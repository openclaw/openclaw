import fs from "node:fs";

export function realpathOrUndefined(value: string): string | undefined {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return undefined;
  }
}
