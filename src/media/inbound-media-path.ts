import path from "node:path";
import { safeFileURLToPath } from "@openclaw/fs-safe/advanced";
import { resolveUserPath } from "../infra/home-dir.js";
import { relativePathEscapesRoot } from "../infra/path-guards.js";
import { parseInboundMediaUri } from "./inbound-media-uri.js";
import { getMediaDir } from "./store-path.js";

export function maybeLocalPathFromSource(source: string): string | null {
  if (/^file:/i.test(source)) {
    try {
      return safeFileURLToPath(source);
    } catch {
      return null;
    }
  }
  if (source.startsWith("~")) {
    return resolveUserPath(source);
  }
  if (path.isAbsolute(source)) {
    return source;
  }
  return null;
}

export function buildInboundMediaUriFromPath(source: string): string | undefined {
  const localPath = maybeLocalPathFromSource(source.trim());
  if (!localPath) {
    return undefined;
  }
  const inboundDir = path.resolve(getMediaDir(), "inbound");
  const relativePath = path.relative(inboundDir, path.resolve(localPath));
  if (
    !relativePath ||
    relativePathEscapesRoot(relativePath) ||
    relativePath.includes(path.sep) ||
    relativePath.includes("\\")
  ) {
    return undefined;
  }
  try {
    const encoded = relativePath.replace(/[%#?]/g, encodeURIComponent);
    const parsed = parseInboundMediaUri(`media://inbound/${encoded}`);
    return parsed?.normalizedSource;
  } catch {
    return undefined;
  }
}
