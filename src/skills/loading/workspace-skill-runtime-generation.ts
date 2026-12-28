import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SandboxSkillRuntimeInvocation } from "../../shared/sandbox-node-runtime.js";
import { shellEscape } from "../../shared/shell-quote.js";
import {
  decodeSkillLibraryFile,
  prepareSkillBundle,
  readSkillBundleTree,
} from "../library/bundle.js";
import type { SkillUsagePath } from "../types.js";

export type SyncedSkillGeneration = {
  contextKey: string;
  identity: string;
  destination: string;
  origin: string;
  revision: string;
  sourceRevision: string;
  skillName: string;
  runtime: SandboxSkillRuntimeInvocation;
};

export type SyncedSkillRuntime = {
  generations: SyncedSkillGeneration[];
};

export function parseSyncedSkillRuntime(value: unknown): SyncedSkillRuntime | undefined {
  if (
    !isRecord(value) ||
    !Array.isArray(value.generations) ||
    value.generations.some(
      (generation) =>
        !isRecord(generation) ||
        typeof generation.contextKey !== "string" ||
        !/^[a-f0-9]{64}$/u.test(generation.contextKey) ||
        typeof generation.identity !== "string" ||
        typeof generation.destination !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(generation.destination) ||
        typeof generation.origin !== "string" ||
        !/^(skills|custodian-skills)\/[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(generation.origin) ||
        typeof generation.revision !== "string" ||
        !/^[a-f0-9]{64}$/u.test(generation.revision) ||
        typeof generation.sourceRevision !== "string" ||
        !/^[a-f0-9]{64}$/u.test(generation.sourceRevision) ||
        typeof generation.skillName !== "string" ||
        !generation.skillName ||
        !isRecord(generation.runtime) ||
        (generation.runtime.kind !== "installed" && generation.runtime.kind !== "bundled") ||
        (generation.runtime.family !== "node" && generation.runtime.family !== "bun") ||
        (generation.runtime.kind === "bundled" && generation.runtime.family !== "node") ||
        typeof generation.runtime.executable !== "string" ||
        !/^\/[^`\r\n\0]+$/u.test(generation.runtime.executable),
    )
  ) {
    return undefined;
  }
  return value as SyncedSkillRuntime;
}

export function currentSkillGenerations(generations: SyncedSkillGeneration[]) {
  const selected = new Map<string, SyncedSkillGeneration>();
  for (const generation of generations) {
    selected.set(JSON.stringify([generation.contextKey, generation.identity]), generation);
  }
  return [...selected.values()];
}

export async function readSyncedSkillGeneration(
  directory: string,
  generation: SyncedSkillGeneration,
): Promise<SkillUsagePath | undefined> {
  const root = path.join(directory, generation.destination);
  try {
    if (prepareSkillBundle(await readSkillBundleTree(root)).revision !== generation.revision) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const readPath = path.join(root, "SKILL.md");
  return {
    readPath,
    skillFile: readPath,
    skillName: generation.skillName,
    skillSource: "bundled",
    sourceRevision: generation.sourceRevision,
    sourceArtifact: generation.origin,
  };
}

export function projectSandboxSkillFiles(
  files: Awaited<ReturnType<typeof readSkillBundleTree>>,
  runtime: SandboxSkillRuntimeInvocation,
) {
  const invocation = `${shellEscape(runtime.executable)}${runtime.family === "bun" ? " --no-install" : ""}`;
  return files.map((file) =>
    file.path === "SKILL.md"
      ? {
          ...file,
          encoding: "utf8" as const,
          content:
            decodeSkillLibraryFile(file).toString("utf8") +
            `\n\n## Sandbox JavaScript runtime\n\nFor this sandbox copy, run JavaScript helpers with \`${invocation}\` directly before the helper path and script arguments. Replace the entire host runtime prefix (Node, Bun, or compiled OpenClaw), including runtime-only flags and environment switches. Keep the helper path and script arguments unchanged. This verified runtime is scoped to the selected bundled skills; do not change PATH.\n`,
        }
      : file,
  );
}
