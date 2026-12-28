import fs from "node:fs/promises";
import path from "node:path";
import { listDirectoryTreeStrict } from "openclaw/plugin-sdk/file-access-runtime";
import {
  walkRootDirectory,
  type RootWalkEntry,
  type RootWalkOptions,
} from "openclaw/plugin-sdk/root-walk";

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
): Promise<number> {
  const directory = await fs.realpath(path.join(rootDir, relativeDir));
  const entries = await listDirectoryTreeStrict(directory, {
    maxDepth: MEMORY_WIKI_WALK_MAX_DEPTH,
  });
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
