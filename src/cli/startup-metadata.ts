import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STARTUP_METADATA_FILE = "cli-startup-metadata.json";
const startupMetadataByPath = new Map<string, Record<string, unknown> | null>();

export function readCliStartupMetadata(moduleUrl: string): Record<string, unknown> | null {
  const moduleDir = path.dirname(fileURLToPath(moduleUrl));
  for (const metadataPath of [
    path.resolve(moduleDir, STARTUP_METADATA_FILE),
    path.resolve(moduleDir, "..", STARTUP_METADATA_FILE),
  ]) {
    const cached = startupMetadataByPath.get(metadataPath);
    if (cached !== undefined) {
      if (cached) {
        return cached;
      }
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as Record<string, unknown>;
      startupMetadataByPath.set(metadataPath, parsed);
      return parsed;
    } catch {
      startupMetadataByPath.set(metadataPath, null);
    }
  }
  return null;
}
