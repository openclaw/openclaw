import path from "node:path";
import { extnameFromAnyPath } from "@openclaw/media-core/file-name";
import { resolveConfigDir } from "../infra/config-dir.js";

export function getMediaDir(env: NodeJS.ProcessEnv = process.env) {
  return path.join(resolveConfigDir(env), "media");
}

const SAVED_MEDIA_ID =
  /^(?:(.+)---)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

export function parseSavedMediaId(id: string): { name?: string; ext: string } | undefined {
  const ext = extnameFromAnyPath(id);
  const match = SAVED_MEDIA_ID.exec(path.basename(id, ext));
  return match ? { name: match[1], ext } : undefined;
}

export function readSavedInboundMediaId(filePath: string, env?: NodeJS.ProcessEnv) {
  if (path.dirname(filePath) !== path.join(getMediaDir(env), "inbound")) {
    return undefined;
  }
  return parseSavedMediaId(path.basename(filePath));
}
