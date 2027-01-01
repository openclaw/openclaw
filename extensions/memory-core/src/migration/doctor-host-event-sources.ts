import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { root } from "openclaw/plugin-sdk/memory-core-host-engine-fs";
import { normalizeMemoryCoreWorkspaceKey } from "../memory-core-state.js";
import { resolveConfiguredWorkspaces } from "./doctor-workspaces.js";

export type LegacyMemoryHostEventSource =
  | {
      kind: "ready";
      configuredWorkspaceDir: string;
      workspaceDir: string;
      filePath: string;
      relativePath: string;
      root: Awaited<ReturnType<typeof root>>;
      storage: "active" | "claim" | "archive";
      archiveRelativePath?: string;
      generationKey?: string;
    }
  | {
      kind: "rejected";
      linked: boolean;
      workspaceDir: string;
      filePath: string;
      reason: string;
    };

export type ReadyLegacyMemoryHostEventSource = Extract<
  LegacyMemoryHostEventSource,
  { kind: "ready" }
>;

function legacyMemoryHostEventPatterns(relativePath: string) {
  const baseName = path.basename(relativePath).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return {
    archivePattern: new RegExp(`^${baseName}\\.migrated(?:\\.([2-9]|[1-9][0-9]+))?$`, "u"),
    claimPattern: new RegExp(`^\\.${baseName}\\.doctor-importing(?:\\.([2-9]|[1-9][0-9]+))?$`, "u"),
  };
}

export function memoryHostGenerationKey(generation: bigint) {
  return generation.toString().padStart(20, "0");
}

export function legacyMemoryHostEventParser(relativePath: string) {
  const active = path.basename(relativePath);
  const { archivePattern, claimPattern } = legacyMemoryHostEventPatterns(relativePath);
  return (entry: string) => {
    if (entry === active) {
      return { storage: "active", generation: undefined } as const;
    }
    const claim = claimPattern.exec(entry);
    const match = claim ?? archivePattern.exec(entry);
    if (!match) {
      return undefined;
    }
    return {
      storage: claim ? "claim" : "archive",
      generation: BigInt(match[1] ?? "1"),
    } as const;
  };
}

export function memoryHostWorkspacePrefix(workspaceDir: string): string {
  return crypto
    .createHash("sha256")
    .update(normalizeMemoryCoreWorkspaceKey(workspaceDir))
    .digest("hex")
    .slice(0, 24);
}

export async function hasLinkedFolder(workspaceDir: string, folders: string[]) {
  for (const folder of folders) {
    const stat = await fs.lstat(path.join(workspaceDir, folder)).catch(() => undefined);
    if (stat?.isSymbolicLink()) {
      return true;
    }
  }
  return false;
}

export async function collectLegacyMemoryHostEventSources(
  config: unknown,
  env: NodeJS.ProcessEnv,
): Promise<LegacyMemoryHostEventSource[]> {
  const { resolveMemoryHostEventLogPath } = await import("openclaw/plugin-sdk/memory-host-events");
  const sources: LegacyMemoryHostEventSource[] = [];
  const seenWorkspaces = new Set<string>();
  for (const workspaceDir of await resolveConfiguredWorkspaces(config, env)) {
    let canonicalWorkspaceDir = path.resolve(workspaceDir);
    let filePath = resolveMemoryHostEventLogPath(canonicalWorkspaceDir);
    let linked = false;
    try {
      const workspaceRoot = await root(workspaceDir, {
        hardlinks: "reject",
        maxBytes: Number.MAX_SAFE_INTEGER,
        mkdir: false,
        symlinks: "reject",
      });
      canonicalWorkspaceDir = workspaceRoot.rootReal;
      if (seenWorkspaces.has(canonicalWorkspaceDir)) {
        continue;
      }
      seenWorkspaces.add(canonicalWorkspaceDir);
      filePath = resolveMemoryHostEventLogPath(canonicalWorkspaceDir);
      const relativePath = path.relative(canonicalWorkspaceDir, filePath);
      const directoryRelativePath = path.dirname(relativePath);
      const parse = legacyMemoryHostEventParser(relativePath);
      linked = await hasLinkedFolder(canonicalWorkspaceDir, [
        path.dirname(directoryRelativePath),
        directoryRelativePath,
      ]);
      const entries = await fs.readdir(path.join(workspaceRoot.rootReal, directoryRelativePath));
      const candidates: Array<{
        entry: string;
        storage: "active" | "claim" | "archive";
        generation: bigint | undefined;
      }> = [];
      for (const entry of entries) {
        const source = parse(entry);
        if (source) {
          candidates.push({ entry, ...source });
        }
      }
      candidates.sort((left, right) => {
        if (left.generation === undefined) {
          return 1;
        }
        if (right.generation === undefined) {
          return -1;
        }
        return left.generation < right.generation ? -1 : left.generation > right.generation ? 1 : 0;
      });
      for (const candidate of candidates) {
        const candidateRelativePath = path.join(directoryRelativePath, candidate.entry);
        filePath = path.join(canonicalWorkspaceDir, candidateRelativePath);
        const stat = await workspaceRoot.stat(candidateRelativePath);
        if (!stat.isFile) {
          continue;
        }
        if (linked) {
          throw new Error("The folder is a link");
        }
        sources.push({
          kind: "ready",
          configuredWorkspaceDir: workspaceDir,
          workspaceDir: canonicalWorkspaceDir,
          filePath,
          relativePath: candidateRelativePath,
          root: workspaceRoot,
          storage: candidate.storage,
          ...(candidate.generation === undefined
            ? {}
            : {
                archiveRelativePath: `${relativePath}.migrated${candidate.generation === 1n ? "" : `.${candidate.generation}`}`,
                generationKey: memoryHostGenerationKey(candidate.generation),
              }),
        });
      }
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "not-found") {
        continue;
      }
      seenWorkspaces.add(canonicalWorkspaceDir);
      sources.push({
        kind: "rejected",
        linked,
        workspaceDir: canonicalWorkspaceDir,
        filePath,
        reason: `Skipped unsafe Memory Core host event source ${filePath}: ${String(error)}. Check permissions and use regular files and directories inside the workspace, then rerun openclaw doctor --fix. For shared notes, use resolved paths in memory.search.extraPaths; this does not migrate legacy events.`,
      });
    }
  }
  return sources;
}

export async function resolveMemoryHostEventArchivePath(
  source: ReadyLegacyMemoryHostEventSource,
): Promise<{ archiveRelativePath: string; claimRelativePath: string; generationKey: string }> {
  const { resolveMemoryHostEventLogPath } = await import("openclaw/plugin-sdk/memory-host-events");
  const activeRelativePath = path.relative(
    source.workspaceDir,
    resolveMemoryHostEventLogPath(source.workspaceDir),
  );
  const directoryPath = path.join(source.root.rootReal, path.dirname(activeRelativePath));
  const parse = legacyMemoryHostEventParser(activeRelativePath);
  let latestGeneration = 0n;
  for (const entry of await fs.readdir(directoryPath)) {
    const generation = parse(entry)?.generation;
    if (generation !== undefined && generation > latestGeneration) {
      latestGeneration = generation;
    }
  }
  const generation = latestGeneration + 1n;
  const generationText = generation.toString();
  if (generationText.length > 20) {
    throw new RangeError("Memory Core host event archive generation is too large");
  }
  const generationSuffix = generation === 1n ? "" : `.${generation}`;
  return {
    archiveRelativePath: `${activeRelativePath}.migrated${generationSuffix}`,
    claimRelativePath: path.join(
      path.dirname(activeRelativePath),
      `.${path.basename(activeRelativePath)}.doctor-importing${generationSuffix}`,
    ),
    generationKey: memoryHostGenerationKey(generation),
  };
}
