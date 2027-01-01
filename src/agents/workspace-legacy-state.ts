import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveLegacyStateDirs, resolveStateDir } from "../config/paths.js";
import { openRootFile, readFileDescriptorBounded } from "../infra/boundary-file-read.js";
import { hasErrnoCode, isMissingPathError } from "../infra/errno.js";
import { root as fsRoot } from "../infra/fs-safe.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { pathMayExistSync } from "../infra/path-existence.js";
import { StartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import { formatDoctorStateRepairFailure } from "../infra/state-repair-message.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import { resolveUserPath } from "../utils.js";
import type {
  LegacyWorkspaceResetPlan,
  LegacyWorkspaceResetResult,
  WorkspaceFilesystemReply,
  WorkspaceLegacyResetOperation,
} from "./workspace-filesystem.types.js";
import {
  assertWorkspaceFilesystemEvidence,
  captureWorkspaceFilesystemEvidence,
} from "./workspace-state-guard.js";
import {
  resolveCanonicalWorkspacePath,
  resolveCanonicalWorkspacePathAsync,
  createWorkspaceStateIdentity,
  normalizeWorkspaceIdentityPath,
} from "./workspace-state-identity.js";

export const LEGACY_WORKSPACE_STATE_CURRENT_FILENAME = "openclaw-workspace-state.json";
export const LEGACY_WORKSPACE_ATTESTATION_DIRNAME = "workspace-attestations";
const LEGACY_WORKSPACE_ATTESTATION_SUFFIX = ".attested";
export const LEGACY_WORKSPACE_ATTESTATION_HEADER = "openclaw-workspace-attestation:v1";
export const LEGACY_WORKSPACE_ATTESTATION_MAX_BYTES = 2048;
export const WORKSPACE_DOCTOR_CLAIM_SUFFIX = ".doctor-importing";

const checkedWorkspaceSourceSets = new Set<string>();

type LegacyWorkspaceSourcePaths = {
  workspacePath: string;
  setupStatePaths: string[];
  stateDirAttestationPaths: string[];
  siblingAttestationPaths: string[];
};

function uniqueSiblingPaths(paths: readonly string[]): string[] {
  return dedupeByKey(paths, (candidate) => {
    let key = path.resolve(candidate);
    try {
      key = path.join(fs.realpathSync.native(path.dirname(candidate)), path.basename(candidate));
    } catch {}
    return key;
  });
}

export function resolveLegacyWorkspaceSourcePaths(
  workspaceDir: string,
  options?: { env?: NodeJS.ProcessEnv; homedir?: () => string },
): LegacyWorkspaceSourcePaths {
  const workspacePath = resolveUserPath(workspaceDir, options?.env, options?.homedir);
  const sources = createLegacyWorkspaceSourcePaths(
    workspacePath,
    resolveCanonicalWorkspacePath(workspacePath),
    options,
  );
  sources.siblingAttestationPaths = uniqueSiblingPaths(sources.siblingAttestationPaths);
  return sources;
}

function createLegacyWorkspaceSourcePaths(
  workspaceDir: string,
  canonicalDirectoryPath: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    homedir?: () => string;
    stateDir?: string;
    stateDirOnly?: boolean;
  },
  scope: "workspace" | "alias" = "workspace",
): LegacyWorkspaceSourcePaths {
  const workspacePath = path.resolve(resolveUserPath(workspaceDir, options?.env));
  const canonicalIdentity = createWorkspaceStateIdentity(
    normalizeWorkspaceIdentityPath(canonicalDirectoryPath),
  );
  const workspaceKeys = [
    createHash("sha256").update(workspacePath).digest("hex"),
    ...(scope === "workspace" ? [canonicalIdentity.workspaceKey] : []),
  ];
  const workspacePaths =
    scope === "workspace" ? [workspacePath, canonicalDirectoryPath] : [workspacePath];
  const env = options?.env ?? process.env;
  // Known workspaces retain historical-root cleanup; discovered names only
  // authorize claims inside the state root selected for this operation.
  const stateDirs = [
    options?.stateDir ?? resolveStateDir(env, options?.homedir),
    ...(options?.stateDirOnly
      ? []
      : resolveLegacyStateDirs(options?.homedir ?? (() => resolveRequiredHomeDir(env)))),
  ];
  return {
    workspacePath,
    setupStatePaths:
      scope === "workspace"
        ? [path.join(canonicalDirectoryPath, LEGACY_WORKSPACE_STATE_CURRENT_FILENAME)]
        : [],
    stateDirAttestationPaths: [...new Set(stateDirs)].flatMap((stateDir) =>
      [...new Set(workspaceKeys)].map((workspaceKey) =>
        path.join(
          stateDir,
          LEGACY_WORKSPACE_ATTESTATION_DIRNAME,
          `${workspaceKey}${LEGACY_WORKSPACE_ATTESTATION_SUFFIX}`,
        ),
      ),
    ),
    siblingAttestationPaths: [...new Set(workspacePaths)].map(
      (candidate) => `${candidate}${LEGACY_WORKSPACE_ATTESTATION_SUFFIX}`,
    ),
  };
}

export function legacyWorkspaceSiblingAttestationMayExist(filePath: string): boolean {
  try {
    const before = fs.lstatSync(filePath);
    if (!before.isFile()) {
      return false;
    }
    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    let fd: number;
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    } catch {
      return true;
    }
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
        return true;
      }
      const expected = Buffer.from(`${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n`, "utf8");
      const bytes = Buffer.alloc(expected.length);
      const read = fs.readSync(fd, bytes, 0, bytes.length, 0);
      return read === expected.length && bytes.equals(expected);
    } catch {
      return true;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export async function isLegacyWorkspaceAttestationDirectory(stateDir: string): Promise<boolean> {
  const directory = path.join(stateDir, LEGACY_WORKSPACE_ATTESTATION_DIRNAME);
  const entries = await fs.promises
    .readdir(directory, { withFileTypes: true })
    .catch((error: unknown) => {
      // Without a readable inventory there is no positive authority to remove
      // this directory, which may itself be a user's workspace.
      if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
        return [];
      }
      throw error;
    });
  if (entries.length === 0) {
    return false;
  }
  for (const entry of entries) {
    const name = entry.name.endsWith(WORKSPACE_DOCTOR_CLAIM_SUFFIX)
      ? entry.name.slice(0, -WORKSPACE_DOCTOR_CLAIM_SUFFIX.length)
      : entry.name;
    if (!entry.isFile() || !/^[a-f0-9]{64}\.attested$/.test(name)) {
      return false;
    }
    const opened = await openRootFile({
      absolutePath: path.join(directory, entry.name),
      rootPath: stateDir,
      boundaryLabel: "state directory",
      maxBytes: LEGACY_WORKSPACE_ATTESTATION_MAX_BYTES,
      rejectHardlinks: true,
      rejectSymlinks: true,
    });
    // This directory can also be an agent workspace. Only positive marker
    // evidence authorizes removing it; unreadable or redirected files stay.
    if (!opened.ok) {
      return false;
    }
    try {
      const bytes = await readFileDescriptorBounded(
        opened.fd,
        LEGACY_WORKSPACE_ATTESTATION_MAX_BYTES,
      );
      const header = `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n`;
      if (bytes.subarray(0, header.length).toString("utf8") !== header) {
        return false;
      }
    } catch {
      return false;
    } finally {
      fs.closeSync(opened.fd);
    }
  }
  return true;
}

function findUnmigratedWorkspaceSource(
  sources: LegacyWorkspaceSourcePaths,
  stateDirOnly = false,
): string | undefined {
  const withClaims = (paths: string[]) =>
    paths.flatMap((filePath) => [filePath, `${filePath}${WORKSPACE_DOCTOR_CLAIM_SUFFIX}`]);
  if (stateDirOnly) {
    return withClaims(sources.stateDirAttestationPaths).find(pathMayExistSync);
  }
  return (
    withClaims([...sources.setupStatePaths, ...sources.stateDirAttestationPaths]).find(
      pathMayExistSync,
    ) ?? withClaims(sources.siblingAttestationPaths).find(legacyWorkspaceSiblingAttestationMayExist)
  );
}

function workspaceMigrationError(
  blockedPaths: string[],
  env?: NodeJS.ProcessEnv,
  operation?: "doctor",
  blockedByStepId?: string,
): Error {
  return new StartupMaintenanceRequiredError(
    "legacy-workspace",
    operation === "doctor"
      ? blockedByStepId
        ? `Legacy workspace setup at ${blockedPaths.join(", ")} was not imported because migration step "${blockedByStepId}" refused; resolve that refusal, then rerun ${formatCliCommand("openclaw doctor --fix", env)}.`
        : formatDoctorStateRepairFailure(
            `Legacy workspace setup state requires migration at ${blockedPaths.join(", ")}`,
            "Stop the Gateway, then restore the retained setup file or claim from a verified backup.",
          )
      : `Run ${formatCliCommand("openclaw doctor --fix", env)}. Legacy workspace setup state requires migration for ${blockedPaths.join(", ")}.`,
  );
}

export function assertWorkspaceStateMigrationReady(params: {
  workspaceDirs: readonly string[];
  sandboxWritableDirs?: ReadonlySet<string>;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  operation?: "doctor";
  blockedByStepId?: string;
}): void {
  const blocked = params.workspaceDirs.flatMap((workspaceDir) => {
    const sourcePath = findUnmigratedWorkspaceSource(
      resolveLegacyWorkspaceSourcePaths(workspaceDir, params),
      params.sandboxWritableDirs?.has(workspaceDir),
    );
    return sourcePath ? [params.operation === "doctor" ? sourcePath : workspaceDir] : [];
  });
  if (blocked.length > 0) {
    throw workspaceMigrationError(blocked, params.env, params.operation, params.blockedByStepId);
  }
}

export async function assertNoUnmigratedWorkspaceState(params: {
  workspaceDir: string;
  canonicalPath?: string;
}): Promise<void> {
  const canonical =
    params.canonicalPath ?? (await resolveCanonicalWorkspacePathAsync(params.workspaceDir));
  const sources = createLegacyWorkspaceSourcePaths(params.workspaceDir, canonical);
  const sourceSetKey = JSON.stringify(sources);
  if (checkedWorkspaceSourceSets.has(sourceSetKey)) {
    return;
  }
  for (const source of [...sources.setupStatePaths, ...sources.stateDirAttestationPaths]) {
    for (const candidate of [source, `${source}${WORKSPACE_DOCTOR_CLAIM_SUFFIX}`]) {
      const exists = await fs.promises.lstat(candidate).then(
        () => true,
        (error: unknown) => !isMissingPathError(error),
      );
      if (exists) {
        throw workspaceMigrationError([normalizeWorkspaceIdentityPath(canonical)]);
      }
    }
  }
  for (const source of sources.siblingAttestationPaths) {
    for (const candidate of [source, `${source}${WORKSPACE_DOCTOR_CLAIM_SUFFIX}`]) {
      if (await legacyWorkspaceSiblingAttestationMayExistAsync(candidate)) {
        throw workspaceMigrationError([normalizeWorkspaceIdentityPath(canonical)]);
      }
    }
  }
  checkedWorkspaceSourceSets.add(sourceSetKey);
}

async function legacyWorkspaceSiblingAttestationMayExistAsync(filePath: string): Promise<boolean> {
  try {
    const before = await fs.promises.lstat(filePath);
    if (!before.isFile()) {
      return false;
    }
    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    const file = await fs.promises
      .open(filePath, fs.constants.O_RDONLY | noFollow)
      .catch(() => undefined);
    if (!file) {
      return true;
    }
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
        return true;
      }
      const expected = Buffer.from(`${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n`, "utf8");
      const bytes = Buffer.alloc(expected.length);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      return bytesRead === expected.length && bytes.equals(expected);
    } catch {
      return true;
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

function resetLegacyWorkspaceStateCheckForTest(): void {
  checkedWorkspaceSourceSets.clear();
}

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.workspaceLegacyStateTestApi")] =
    { resetLegacyWorkspaceStateCheckForTest };
}

type SiblingAttestationEntry = {
  parent: string;
  entry: string;
  stat?: { dev: bigint; ino: bigint; mode: bigint };
};

function sameSiblingAttestationEntry(
  left: SiblingAttestationEntry,
  right: SiblingAttestationEntry,
) {
  return (
    left.parent === right.parent &&
    left.entry === right.entry &&
    left.stat?.dev === right.stat?.dev &&
    left.stat?.ino === right.stat?.ino &&
    left.stat?.mode === right.stat?.mode
  );
}

export async function prepareLegacyWorkspaceStateReset(
  workspaceDir: string,
  options?: {
    stateDir?: string;
    stateDirOnly?: boolean;
    env?: NodeJS.ProcessEnv;
    scope?: "workspace" | "alias" | "claims";
    retainedEntry?: {
      workspaceEntry: string;
      capture: (pathname: string) => Promise<SiblingAttestationEntry>;
    };
  },
): Promise<LegacyWorkspaceResetPlan> {
  // Unlinking an alias retires its lexical claims, not the surviving target's
  // setup state or canonical claims. It must also work for unresolved targets.
  const workspacePath = resolveUserPath(workspaceDir, options?.env);
  const scope = options?.scope ?? "workspace";
  const sources = createLegacyWorkspaceSourcePaths(
    workspacePath,
    scope !== "workspace"
      ? path.resolve(workspacePath)
      : await resolveCanonicalWorkspacePathAsync(workspacePath),
    options,
    scope === "claims" ? "alias" : scope,
  );
  if (options?.stateDirOnly || scope === "claims") {
    sources.setupStatePaths = [];
    sources.siblingAttestationPaths = [];
  }
  const siblingKeys = await Promise.all(
    sources.siblingAttestationPaths.map(async (candidate) => {
      const parent = await fs.promises
        .realpath(path.dirname(candidate))
        .catch(() => path.dirname(candidate));
      return [candidate, path.join(parent, path.basename(candidate))] as const;
    }),
  );
  sources.siblingAttestationPaths = dedupeByKey(siblingKeys, ([, key]) => key).map(
    ([candidate]) => candidate,
  );
  const groups = [
    [sources.setupStatePaths, "workspace"],
    [sources.stateDirAttestationPaths, "state-dir"],
    [sources.siblingAttestationPaths, "sibling"],
  ] as const;
  const candidates = groups
    .flatMap(([paths, kind]) =>
      paths.map((sourcePath) => ({
        rootDir:
          kind === "state-dir" ? path.dirname(path.dirname(sourcePath)) : path.dirname(sourcePath),
        sourcePath,
        requireAttestationHeader: kind === "sibling",
      })),
    )
    .flatMap((candidate) => [
      candidate,
      {
        ...candidate,
        sourcePath: `${candidate.sourcePath}${WORKSPACE_DOCTOR_CLAIM_SUFFIX}`,
        requireAttestationHeader: candidate.requireAttestationHeader,
      },
    ]);
  const retained = options?.scope === "alias" ? options.retainedEntry : undefined;
  const retainedSibling = retained
    ? `${retained.workspaceEntry}${LEGACY_WORKSPACE_ATTESTATION_SUFFIX}`
    : undefined;
  const retainedEntries =
    retained && retainedSibling
      ? await Promise.all(
          [retainedSibling, `${retainedSibling}${WORKSPACE_DOCTOR_CLAIM_SUFFIX}`].map(
            async (candidate) => {
              try {
                return { entry: await retained.capture(candidate) };
              } catch (error) {
                return { error: String(error) };
              }
            },
          ),
        )
      : [];
  const selected: ((typeof candidates)[number] & { observationError?: string })[] = [];
  for (const candidate of candidates) {
    // Claims beside a surviving workspace entry still belong to that entry,
    // including a terminal symlink. Observe claim entries without following them.
    if (candidate.requireAttestationHeader && retained) {
      try {
        const entry = await retained.capture(candidate.sourcePath);
        if (
          retainedEntries.some(
            (observed) => observed.entry && sameSiblingAttestationEntry(observed.entry, entry),
          )
        ) {
          continue;
        }
        const failure = retainedEntries.find((observed) => "error" in observed);
        if (failure && "error" in failure) {
          selected.push({ ...candidate, observationError: failure.error });
          continue;
        }
      } catch (error) {
        selected.push({ ...candidate, observationError: String(error) });
        continue;
      }
    }
    selected.push(candidate);
  }
  const roots = new Map(
    await Promise.all(
      [...new Set(selected.map(({ rootDir }) => rootDir))].map(
        async (rootDir) =>
          [
            rootDir,
            // Keep the declared boundary (including nested-link rejection), but
            // pin its real directory before callers remove configured aliases.
            await captureWorkspaceFilesystemEvidence(
              await resolveCanonicalWorkspacePathAsync(rootDir),
            ).catch((error: unknown) => ({
              workspaceDir: rootDir,
              error: String(error),
            })),
          ] as const,
      ),
    ),
  );
  return {
    candidates: selected.map(
      ({ rootDir, sourcePath, requireAttestationHeader, observationError }) => {
        const root = observationError
          ? { workspaceDir: rootDir, error: observationError }
          : roots.get(rootDir)!;
        return {
          sourcePath:
            "error" in root
              ? sourcePath
              : path.join(root.workspaceDir, path.relative(rootDir, sourcePath)),
          requireAttestationHeader,
          root,
        };
      },
    ),
  };
}

export async function applyLegacyWorkspaceReset(
  operation: WorkspaceLegacyResetOperation,
  grant: () => void,
): Promise<Extract<WorkspaceFilesystemReply, { type: "workspace-legacy-reset" }>> {
  const result: Extract<WorkspaceFilesystemReply, { type: "workspace-legacy-reset" }> = {
    type: "workspace-legacy-reset",
    removedPaths: [],
    warnings: [],
  };
  for (const candidate of operation.plan.candidates) {
    const { root: evidence, sourcePath } = candidate;
    try {
      fs.lstatSync(evidence.workspaceDir);
      if ("error" in evidence) {
        result.warnings.push({ sourcePath, action: "inspect", error: evidence.error });
        continue;
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        result.warnings.push({ sourcePath, action: "inspect", error: String(error) });
      }
      continue;
    }
    let authorityRefused = false;
    try {
      const relativePath = path.relative(evidence.workspaceDir, sourcePath);
      const sourceRoot = await fsRoot(evidence.canonical, {
        hardlinks: "reject",
        maxBytes: LEGACY_WORKSPACE_ATTESTATION_MAX_BYTES,
        symlinks: "reject",
      });
      if (!(await sourceRoot.exists(relativePath))) {
        continue;
      }
      if (candidate.requireAttestationHeader) {
        const snapshot = await sourceRoot.read(relativePath);
        if (
          snapshot.buffer
            .subarray(0, LEGACY_WORKSPACE_ATTESTATION_HEADER.length + 1)
            .toString("utf8") !== `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n`
        ) {
          continue;
        }
      }
      if (operation.dryRun) {
        assertWorkspaceFilesystemEvidence(evidence);
      } else {
        await sourceRoot.remove(relativePath, {
          assertBeforeMutation: () => {
            assertWorkspaceFilesystemEvidence(evidence);
            try {
              grant();
            } catch (error) {
              authorityRefused = true;
              throw error;
            }
          },
        });
      }
      result.removedPaths.push(sourcePath);
    } catch (error) {
      result.warnings.push({
        sourcePath,
        action: "remove",
        error: String(error),
        authorityRefused,
      });
    }
  }
  return result;
}

export async function removeLegacyWorkspaceStateForReset(
  plan: LegacyWorkspaceResetPlan,
  options?: { dryRun?: boolean; assertCurrent?: () => void },
): Promise<LegacyWorkspaceResetResult> {
  const nativeMode = getFsSafeNativeConfig().mode;
  const { runWorkspaceFilesystemOperation } = await import("./workspace-filesystem.js");
  return runWorkspaceFilesystemOperation(
    { kind: "legacy-reset", plan, dryRun: options?.dryRun },
    { assertHost: options?.assertCurrent },
    nativeMode,
  );
}
