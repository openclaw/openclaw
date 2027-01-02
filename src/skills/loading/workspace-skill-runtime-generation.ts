import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { LinuxNodeRuntimeArch } from "../../shared/node-runtime-release.js";
import {
  SANDBOX_BUN_FLAGS,
  SANDBOX_JS_EXEC,
  sandboxNodeExecutable,
  type SandboxSkillRuntimeInvocation,
} from "../../shared/sandbox-node-runtime.js";
import { shellEscape } from "../../shared/shell-quote.js";
import {
  decodeSkillLibraryFile,
  SKILL_LIBRARY_MAX_TREE_ENTRIES,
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

type SyncedSkillSelection = Pick<SyncedSkillGeneration, "contextKey" | "identity" | "skillName"> & {
  destination: string | null;
};

export type SyncedGuestCopy = {
  owner: string;
  destination: string;
  revision: string;
  receipt: string;
  // Acknowledged guests no longer need the receipt, but host cleanup can still be interrupted.
  retiredHost?: string;
};

export type SyncedSkillRuntime = {
  generations: SyncedSkillGeneration[];
  guestCopies?: SyncedGuestCopy[];
  selections?: SyncedSkillSelection[];
  legacyRetirements?: (SyncedSkillSelection & {
    destination: string;
    replacement?: string;
    consumer?: string;
    qualified?: true;
  })[];
};

export function isSkillRuntimeDestination(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value);
}

export function isSkillRuntimeReceipt(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= (SKILL_LIBRARY_MAX_TREE_ENTRIES + 4) * 65 - 1 &&
    /^[a-f0-9]{64}(?:-[a-f0-9]{64})+$/u.test(value)
  );
}

function validSelection(row: unknown): row is SyncedSkillSelection & Record<string, unknown> {
  return (
    isRecord(row) &&
    typeof row.contextKey === "string" &&
    /^[a-f0-9]{64}$/u.test(row.contextKey) &&
    typeof row.identity === "string" &&
    typeof row.skillName === "string" &&
    row.skillName.length > 0 &&
    (row.destination === null || isSkillRuntimeDestination(row.destination))
  );
}

export function parseSyncedSkillRuntime(value: unknown): SyncedSkillRuntime | undefined {
  if (
    !isRecord(value) ||
    !Array.isArray(value.generations) ||
    (value.guestCopies !== undefined &&
      (!Array.isArray(value.guestCopies) ||
        value.guestCopies.some(
          (copy) =>
            !isRecord(copy) ||
            !isSkillRuntimeDestination(copy.destination) ||
            !isSkillRuntimeReceipt(copy.receipt) ||
            (copy.retiredHost !== undefined &&
              (typeof copy.retiredHost !== "string" ||
                !/^\d+:\d+:-?\d+$/u.test(copy.retiredHost))) ||
            typeof copy.owner !== "string" ||
            !/^[a-f0-9]{64}$/u.test(copy.owner) ||
            typeof copy.revision !== "string" ||
            !/^[a-f0-9]{64}$/u.test(copy.revision),
        ))) ||
    (value.selections !== undefined &&
      (!Array.isArray(value.selections) || !value.selections.every(validSelection))) ||
    (value.legacyRetirements !== undefined &&
      (!Array.isArray(value.legacyRetirements) ||
        value.legacyRetirements.some(
          (retirement) =>
            !validSelection(retirement) ||
            retirement.destination === null ||
            (retirement.consumer !== undefined &&
              (typeof retirement.consumer !== "string" ||
                !/^[a-f0-9]{64}$/u.test(retirement.consumer))) ||
            (retirement.qualified !== undefined && retirement.qualified !== true) ||
            (retirement.replacement !== undefined &&
              !isSkillRuntimeDestination(retirement.replacement)),
        ))) ||
    value.generations.some(
      (generation) =>
        !validSelection(generation) ||
        generation.destination === null ||
        typeof generation.origin !== "string" ||
        !/^(skills|custodian-skills)\/[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(generation.origin) ||
        typeof generation.revision !== "string" ||
        !/^[a-f0-9]{64}$/u.test(generation.revision) ||
        typeof generation.sourceRevision !== "string" ||
        !/^[a-f0-9]{64}$/u.test(generation.sourceRevision) ||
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

export function generationSlot(row: Pick<SyncedSkillGeneration, "contextKey" | "identity">) {
  return JSON.stringify([row.contextKey, row.identity]);
}

export function skillRuntimeDestinations(runtime?: SyncedSkillRuntime): Set<string> {
  const paths = new Set<string>();
  if (runtime) {
    for (const row of [
      ...runtime.generations,
      ...(runtime.legacyRetirements ?? []),
      ...(runtime.selections ?? []),
    ]) {
      if (row.destination !== null) {
        paths.add(row.destination);
      }
    }
  }
  return paths;
}

export function obsoleteSkillDestinations(
  runtime: SyncedSkillRuntime,
  retirement: SyncedSkillRuntime,
  destinations: unknown,
) {
  const obsolete = skillRuntimeDestinations(runtime);
  for (const copy of runtime.guestCopies ?? []) {
    obsolete.add(copy.destination);
  }
  for (const copy of retirement.guestCopies ?? []) {
    obsolete.delete(copy.destination);
  }
  for (const name of skillRuntimeDestinations(retirement)) {
    obsolete.delete(name);
  }
  if (isRecord(destinations)) {
    for (const name of Object.values(destinations)) {
      if (typeof name === "string") {
        obsolete.delete(name);
      }
    }
  }
  return obsolete;
}

export function skillRetirementCandidates(runtime: SyncedSkillRuntime) {
  const latest = new Map<string, SyncedSkillGeneration>();
  const candidates = new Map<string, SyncedSkillGeneration>();
  for (const generation of runtime.generations) {
    const key = generationSlot(generation);
    if (latest.has(key)) {
      candidates.set(key, generation);
    }
    latest.set(key, generation);
  }
  for (const row of runtime.legacyRetirements ?? []) {
    const key = generationSlot(row);
    const replacement = latest.get(key);
    if (replacement && replacement.destination === row.replacement) {
      candidates.set(key, replacement);
    }
  }
  return candidates;
}

/**
 * Keep one reference to the released helper for guests that have yet to select it.
 * A departed guest cannot qualify anyone else's replacement. A fresh match can cover an
 * ownerless row only when there is no idle peer. A saved qualification still needs intact files.
 */
export async function planSkillRetirement(
  directory: string,
  runtime: SyncedSkillRuntime,
  qualified: readonly SyncedSkillGeneration[],
  verifyNode: (arch: LinuxNodeRuntimeArch) => Promise<boolean>,
  registeredConsumers?: readonly string[],
): Promise<SyncedSkillRuntime | undefined> {
  const live = new Map(qualified.map((row) => [generationSlot(row), row]));
  const selected = new Map(
    runtime.selections?.map((row) => [generationSlot(row), row.destination]),
  );
  const candidates = skillRetirementCandidates(runtime);
  const interpreters = new Map<LinuxNodeRuntimeArch, boolean>();
  const intact = async (replacement: SyncedSkillGeneration) => {
    if (!(await isIntactGeneration(directory, replacement))) {
      return false;
    }
    if (replacement.runtime.kind !== "bundled") {
      return true;
    }
    const arch = (["x64", "arm64"] as const).find((candidate) =>
      replacement.runtime.executable.endsWith(`/${sandboxNodeExecutable(candidate)}`),
    );
    if (arch && !interpreters.has(arch)) {
      interpreters.set(arch, await verifyNode(arch));
    }
    return Boolean(arch && interpreters.get(arch));
  };
  const verified = new Map<string, SyncedSkillGeneration>();
  for (const [key, generation] of live) {
    const replacement = candidates.get(key);
    if (
      replacement &&
      (!selected.has(key) || selected.get(key) === replacement.destination) &&
      isDeepStrictEqual(generation, replacement) &&
      (await intact(replacement))
    ) {
      verified.set(key, replacement);
    }
  }
  if (!verified.size) {
    return undefined;
  }
  const generations = runtime.generations.filter((row) => {
    const replacement = verified.get(generationSlot(row));
    return !replacement || row === replacement;
  });
  const consumers = registeredConsumers && new Set(registeredConsumers);
  const confirmedByDestination = new Map<string, Set<string>>();
  const departed = new Map<string, string>();
  const pending: NonNullable<SyncedSkillRuntime["legacyRetirements"]> = [];
  const unclaimed = new Map<string, (typeof pending)[number]>();
  for (const previous of runtime.legacyRetirements ?? []) {
    const row = { ...previous };
    const key = generationSlot(row);
    const verifiedNow = row.replacement && verified.get(key)?.destination === row.replacement;
    if (!consumers) {
      if (!verifiedNow) {
        pending.push(row);
      }
      continue;
    }
    if (!row.consumer && consumers.size === 1 && verifiedNow) {
      continue;
    }
    if (!row.consumer || !consumers.has(row.consumer)) {
      if (row.consumer) {
        departed.set(key, row.destination);
      }
      delete row.qualified;
      unclaimed.set(row.destination, row);
      continue;
    }
    const ready = confirmedByDestination.get(row.destination) ?? new Set<string>();
    confirmedByDestination.set(row.destination, ready);
    const previousMatch = row.qualified && !live.has(key) && candidates.get(key);
    if (
      verifiedNow ||
      (previousMatch &&
        previousMatch.destination === row.replacement &&
        selected.get(key) === row.replacement &&
        (await intact(previousMatch)))
    ) {
      row.qualified = true;
      ready.add(row.consumer);
    } else {
      delete row.qualified;
    }
    pending.push(row);
  }
  const legacyRetirements = pending.filter(
    (row) =>
      !row.qualified || confirmedByDestination.get(row.destination)?.size !== consumers?.size,
  );
  for (const [destination, row] of unclaimed) {
    if (!confirmedByDestination.has(destination)) {
      legacyRetirements.push(row);
    }
  }
  const selections = runtime.selections?.filter(
    (row) => row.destination !== departed.get(generationSlot(row)),
  );
  return {
    generations,
    ...(selections?.length ? { selections } : {}),
    ...(legacyRetirements.length ? { legacyRetirements } : {}),
  };
}

async function isIntactGeneration(directory: string, bundle: SyncedSkillGeneration) {
  const root = path.join(directory, bundle.destination);
  try {
    const verified = prepareSkillBundle(await readSkillBundleTree(root));
    if (verified.revision !== bundle.revision) {
      return false;
    }
    const document = verified.files.find((file) => file.path === "SKILL.md");
    const instructions = Buffer.from(sandboxRuntimeInstructions(bundle.runtime));
    if (!document?.bytes.subarray(-instructions.length).equals(instructions)) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

export async function readSyncedSkillGeneration(
  directory: string,
  bundle: SyncedSkillGeneration,
  sourceFilePath: string,
): Promise<SkillUsagePath | undefined> {
  if (!(await isIntactGeneration(directory, bundle))) {
    return undefined;
  }
  const readPath = path.join(directory, bundle.destination, "SKILL.md");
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
  const invocation = `${SANDBOX_JS_EXEC} ${shellEscape(runtime.executable)}${runtime.family === "bun" ? " " + SANDBOX_BUN_FLAGS : ""}`;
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
