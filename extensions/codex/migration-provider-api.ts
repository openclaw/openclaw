import path from "node:path";
import { fileURLToPath } from "node:url";
import { setManagedCodexPluginRoot } from "./src/app-server/managed-binary.js";
import { buildCodexMigrationProvider } from "./src/migration/provider.js";

export function buildMigrationProvider(params?: Parameters<typeof buildCodexMigrationProvider>[0]) {
  setManagedCodexPluginRoot(path.dirname(fileURLToPath(import.meta.url)));
  return buildCodexMigrationProvider(params);
}
