import fs from "node:fs";
import path from "node:path";
import { isUnscopedSessionKeySentinel } from "../../routing/session-key.js";

export function normalizeSessionFileRegistryKey(
  sessionFile: string | undefined,
): string | undefined {
  const normalized = sessionFile?.trim();
  if (!normalized) {
    return undefined;
  }
  if (
    normalized.startsWith("agent:") ||
    normalized.startsWith("sqlite:") ||
    normalized.startsWith("in-memory:") ||
    isUnscopedSessionKeySentinel(normalized)
  ) {
    return normalized;
  }
  const resolved = path.resolve(normalized);
  const parent = path.dirname(resolved);
  try {
    return path.join(fs.realpathSync(parent), path.basename(resolved));
  } catch {
    return resolved;
  }
}
