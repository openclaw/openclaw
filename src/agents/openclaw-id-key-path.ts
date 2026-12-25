import path from "node:path";
import type { DirectoryEntry } from "../infra/directory-entries.js";
import { ToolInputError } from "./tool-input-error.js";

const gatewayKey =
  /(?:^|\/)openclaw-id\/(?:gateway-v2(?:\.next)?\.key|(?:gateway|endpoint)\.key(?:\.next)?)$/i;
const nodeKey =
  /(?:^|\/)node-openclaw-id\/(?:endpoint\.key|v2\/[^/]+\/(?:endpoint|ed25519|ml-dsa-87)\.key)$/i;

function isIdentityKey(filePath: string): boolean {
  if (!/\.key/i.test(filePath)) {
    return false;
  }
  const normalized = path.posix.normalize(filePath.replaceAll("\\", "/")).replace(/\/$/, "");
  return gatewayKey.test(normalized) || nodeKey.test(normalized);
}

export function assertNotOpenClawIdKey(filePath: string): void {
  if (isIdentityKey(filePath)) {
    throw new ToolInputError("File tools cannot access an OpenClaw ID identity key.");
  }
}

export function omitOpenClawIdKeys(directory: string, entries: DirectoryEntry[]): DirectoryEntry[] {
  return entries.filter(({ name }) => !isIdentityKey(`${directory}/${name}`));
}
