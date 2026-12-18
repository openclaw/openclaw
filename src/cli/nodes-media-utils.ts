import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { extnameFromAnyPath } from "@openclaw/media-core/file-name";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";

function normalizeMediaExtension(value: string): string | undefined {
  const raw = (value.startsWith(".") ? value.slice(1) : value).toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,15}$/u.test(raw)) {
    return undefined;
  }
  return raw === "jpeg" ? ".jpg" : `.${raw}`;
}

export function mediaPathMatchesFormat(filePath: string, format: string): boolean {
  const current = extnameFromAnyPath(filePath);
  if (!current) {
    return true;
  }
  const desired = normalizeMediaExtension(format);
  return !desired || normalizeMediaExtension(current) === desired;
}

export function resolveTempPathParts(opts: { ext: string; tmpDir?: string; id?: string }) {
  const tmpDir = opts.tmpDir ?? resolvePreferredOpenClawTmpDir();
  const rawExt = opts.ext.startsWith(".") ? opts.ext : `.${opts.ext}`;
  if (!/^\.[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/u.test(rawExt)) {
    throw new Error("invalid media format");
  }
  if (!opts.tmpDir) {
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  }
  return {
    tmpDir,
    id: opts.id ?? randomUUID(),
    ext: rawExt,
  };
}
