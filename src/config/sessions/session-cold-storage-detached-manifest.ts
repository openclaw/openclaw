import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ignoreMissingPath } from "../../infra/errno.js";
import { hashSessionArchiveBytes } from "./session-accessor.sqlite-archive-artifact.js";

const coldFile = z
  .object({
    archive_name: z.string().regex(/^[a-f0-9]{64}.jsonl.zst$/u),
    archive_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .refine(({ archive_name, archive_sha256 }) => archive_name === archive_sha256 + ".jsonl.zst");
const manifestFiles = z.object({
  version: z.literal(1),
  sessionKey: z.string().min(1),
  sessionId: z.string().min(1),
  windows: z.array(z.object({ archive: coldFile, chunks: z.array(coldFile) })).min(1),
});

export function detachedSessionManifestName(sessionId: string): string {
  return "detached-" + hashSessionArchiveBytes(Buffer.from(sessionId)) + ".json";
}

export function readDetachedSessionColdFileNames(directory: string): Set<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    ignoreMissingPath(error);
    return new Set();
  }
  const names = new Set<string>();
  for (const entry of entries) {
    if (!entry.name.startsWith("detached-") || !entry.name.endsWith(".json")) {
      continue;
    }
    try {
      if (!entry.isFile()) {
        throw new Error("Expected a regular manifest file");
      }
      const manifest = manifestFiles.parse(
        JSON.parse(fs.readFileSync(path.join(directory, entry.name), "utf8")),
      );
      if (entry.name !== detachedSessionManifestName(manifest.sessionId)) {
        throw new Error("Manifest session identity does not match its name");
      }
      for (const { archive, chunks } of manifest.windows) {
        for (const file of chunks.length ? chunks : [archive]) {
          names.add(file.archive_name);
        }
      }
    } catch (cause) {
      throw new Error("Cannot verify detached cold session manifest " + entry.name, { cause });
    }
  }
  return names;
}
