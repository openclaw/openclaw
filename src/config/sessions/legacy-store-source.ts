import fs from "node:fs";

export function isExistingLegacySessionStore(storePath: string): boolean {
  return !storePath.endsWith(".sqlite") && fs.existsSync(storePath);
}
