import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ignoreMissingPath } from "../../infra/errno.js";
import { hashSessionArchiveBytes } from "./session-accessor.sqlite-archive-artifact.js";

const coldFile = z
  .strictObject({
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    firstSeq: z.number().int().nonnegative(),
    lastSeq: z.number().int().nonnegative(),
  })
  .refine(({ firstSeq, lastSeq }) => firstSeq <= lastSeq);
const manifestFiles = z.strictObject({
  version: z.literal(1),
  agentId: z.string().min(1),
  sessionKey: z.string().min(1),
  sessionId: z.string().min(1),
  createdAt: z.number().optional(),
  archivedAt: z.number(),
  lastActivityAt: z.number(),
  label: z.string().optional(),
  displayName: z.string().optional(),
  parentSessionKey: z.string().optional(),
  windows: z
    .array(
      z.strictObject({
        sessionId: z.string().min(1),
        coldPublishedAt: z.number(),
        chunks: z.array(coldFile).min(1),
      }),
    )
    .min(1),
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
      for (const { chunks } of manifest.windows) {
        for (const file of chunks) {
          names.add(file.sha256 + ".jsonl.zst");
        }
      }
    } catch (cause) {
      throw new Error("Cannot verify detached cold session manifest " + entry.name, { cause });
    }
  }
  return names;
}
