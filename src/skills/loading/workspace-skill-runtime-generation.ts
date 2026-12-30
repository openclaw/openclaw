import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  SANDBOX_BUN_FLAGS,
  type SandboxSkillRuntimeInvocation,
} from "../../shared/sandbox-node-runtime.js";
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
  // Ordinary copies predate runtime admission. These paths protect existing users
  // through first cutover; they never authorize a new selection or invocation.
  legacyRetirements?: (Pick<
    SyncedSkillGeneration,
    "contextKey" | "identity" | "destination" | "skillName"
  > & { replacement: string })[];
};

export function parseSyncedSkillRuntime(value: unknown): SyncedSkillRuntime | undefined {
  if (
    !isRecord(value) ||
    !Array.isArray(value.generations) ||
    (value.legacyRetirements !== undefined &&
      (!Array.isArray(value.legacyRetirements) ||
        value.legacyRetirements.some(
          (retirement) =>
            !isRecord(retirement) ||
            typeof retirement.contextKey !== "string" ||
            !/^[a-f0-9]{64}$/u.test(retirement.contextKey) ||
            typeof retirement.identity !== "string" ||
            typeof retirement.destination !== "string" ||
            !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(retirement.destination) ||
            typeof retirement.replacement !== "string" ||
            !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(retirement.replacement) ||
            typeof retirement.skillName !== "string" ||
            !retirement.skillName,
        ))) ||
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
  // SAFETY: The guard validates every generation, invocation and optional retirement field.
  return value as SyncedSkillRuntime;
}

export function currentSkillGenerations(generations: SyncedSkillGeneration[]) {
  const selected = new Map<string, SyncedSkillGeneration>();
  for (const generation of generations) {
    selected.set(JSON.stringify([generation.contextKey, generation.identity]), generation);
  }
  return [...selected.values()];
}

export function replacedLegacySkillDestinations(runtime: SyncedSkillRuntime): Set<string> {
  return new Set(
    (runtime.legacyRetirements ?? [])
      .filter((retirement) =>
        runtime.generations.some(
          (generation) =>
            generation.contextKey === retirement.contextKey &&
            generation.identity === retirement.identity &&
            generation.destination === retirement.replacement,
        ),
      )
      .map((retirement) => retirement.destination),
  );
}

export async function readSyncedSkillGeneration(
  directory: string,
  bundle: SyncedSkillGeneration,
  sourceFilePath: string,
): Promise<SkillUsagePath | undefined> {
  const root = path.join(directory, bundle.destination);
  try {
    const verified = prepareSkillBundle(await readSkillBundleTree(root));
    if (verified.revision !== bundle.revision) {
      return undefined;
    }
    if (bundle.runtime.family === "bun") {
      // Older projections can match their own digest while still loading workspace .env files.
      // Keep their bytes for active readers but require the current invocation for new selections.
      const document = verified.files.find((file) => file.path === "SKILL.md")!;
      const instructions = Buffer.from(sandboxRuntimeInstructions(bundle.runtime));
      if (!document.bytes.subarray(-instructions.length).equals(instructions)) {
        return undefined;
      }
    }
  } catch {
    return undefined;
  }
  const readPath = path.join(root, "SKILL.md");
  return {
    readPath,
    sourceFilePath,
    skillFile: sourceFilePath,
    skillName: bundle.skillName,
    skillSource: "bundled",
    sourceRevision: bundle.sourceRevision,
    sourceArtifact: bundle.origin,
  };
}

function sandboxRuntimeInstructions(runtime: SandboxSkillRuntimeInvocation) {
  const invocation = `${shellEscape(runtime.executable)}${runtime.family === "bun" ? " " + SANDBOX_BUN_FLAGS : ""}`;
  return `\n\n## Sandbox JavaScript runtime\n\nFor this sandbox copy, run JavaScript helpers with \`${invocation}\` directly before the helper path and script arguments. Replace the entire host runtime prefix (Node, Bun, or compiled OpenClaw), including runtime-only flags and environment switches. Keep the helper path and script arguments unchanged. This verified runtime is scoped to the selected bundled skills; do not change PATH.\n`;
}

export function projectSandboxSkillFiles(
  files: Awaited<ReturnType<typeof readSkillBundleTree>>,
  runtime: SandboxSkillRuntimeInvocation,
) {
  return files.map((file) =>
    file.path === "SKILL.md"
      ? {
          ...file,
          encoding: "utf8" as const,
          content:
            decodeSkillLibraryFile(file).toString("utf8") + sandboxRuntimeInstructions(runtime),
        }
      : file,
  );
}
