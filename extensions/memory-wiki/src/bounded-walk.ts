import path from "node:path";
import {
  walkRootDirectory,
  type RootWalkEntry,
  type RootWalkOptions,
} from "openclaw/plugin-sdk/root-walk";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

const MEMORY_WIKI_WALK_MAX_DEPTH = 128;
export const MEMORY_WIKI_WALK_MAX_ENTRIES = 20_000;

type MemoryWikiWalkLimits = {
  maxDepth?: number;
  maxEntries?: number;
  entryFilter?: RootWalkOptions["entryFilter"];
  onDirectoryError?: RootWalkOptions["onDirectoryError"];
};

export async function walkMemoryWikiDirectory(
  rootDir: string,
  relativePath: string,
  limits: MemoryWikiWalkLimits = {},
): Promise<RootWalkEntry[]> {
  const entries: RootWalkEntry[] = [];
  try {
    for await (const entry of walkRootDirectory(rootDir, relativePath, {
      maxDepth: limits.maxDepth ?? MEMORY_WIKI_WALK_MAX_DEPTH,
      maxEntries: limits.maxEntries ?? MEMORY_WIKI_WALK_MAX_ENTRIES,
      symlinkPolicy: "skip",
      limitBehavior: "throw",
      ...(limits.entryFilter ? { entryFilter: limits.entryFilter } : {}),
      ...(limits.onDirectoryError ? { onDirectoryError: limits.onDirectoryError } : {}),
    })) {
      entries.push(entry);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "not-file" || code === "not-found") {
      return [];
    }
    throw error;
  }
  return entries;
}

export async function countMemoryWikiDirectoryEntries(
  rootDir: string,
  relativeDir: string,
  limits: Pick<MemoryWikiWalkLimits, "maxDepth" | "maxEntries"> = {},
): Promise<number> {
  const entries: { relativePath: string }[] = [];
  try {
    for await (const entry of walkRootDirectory(rootDir, relativeDir, {
      maxDepth: limits.maxDepth ?? MEMORY_WIKI_WALK_MAX_DEPTH,
      maxEntries: limits.maxEntries ?? MEMORY_WIKI_WALK_MAX_ENTRIES,
      symlinkPolicy: "include",
      limitBehavior: "throw",
    })) {
      entries.push(entry);
    }
  } catch (error) {
    const code = asNullableRecord(error)?.code;
    if (code === "not-file" || code === "not-found") {
      return 0;
    }
    if (code === "too-large" && error instanceof Error) {
      error.message = `${relativeDir}/ is larger or deeper than \`wiki compile\` can walk (${error.message}). Move entries out of it or flatten its folders, then retry.`;
    }
    throw error;
  }
  return entries.length;
}

export async function listMemoryWikiPageFiles(rootDir: string, relativeDir: string) {
  const entries = await walkMemoryWikiDirectory(rootDir, relativeDir);
  return entries.filter(
    (entry) =>
      entry.kind === "file" &&
      entry.relativePath.endsWith(".md") &&
      path.basename(entry.relativePath) !== "index.md",
  );
}

export async function listMemoryWikiPagePaths(
  rootDir: string,
  relativeDir: string,
): Promise<string[]> {
  const files = await listMemoryWikiPageFiles(rootDir, relativeDir);
  return files.map((entry) => entry.relativePath.split(path.sep).join("/"));
}
