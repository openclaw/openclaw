import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";

function canonicalCodexCatalogHome(value: string): string {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function codexCatalogHomeId(codexHome: string): string {
  return codexCatalogHomeIdFromCanonicalPath(canonicalCodexCatalogHome(codexHome));
}

export function codexCatalogHomeIdFromCanonicalPath(codexHome: string): string {
  return sha256Hex(`openclaw:codex-session-catalog-home:v1\0${codexHome}`);
}
