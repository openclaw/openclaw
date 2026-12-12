import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createConfigIO } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { findGitRootAsync } from "../../infra/git-root.js";
import { isPathInside } from "../../infra/path-guards.js";
import {
  listStoredProjectRegistry,
  listWorkspaceProjects,
} from "../../projects/project-registry.js";
import { shellEscape } from "../../shared/shell-quote.js";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agent-scope.js";
import {
  captureWorkspaceFilesystemEvidence,
  assertWorkspaceFilesystemEvidence,
} from "../workspace-state-guard.js";
import { resolveCanonicalWorkspacePathAsync } from "../workspace-state-identity.js";
import { withWorktreeMutationLease } from "./allocation.js";
import { readRepositoryBranchInventory } from "./branches.runtime.js";
import { capturedWorktreeSourcePath, captureOwnedWorktreeSource } from "./captured-source.js";
import { WorktreeRepositoryError } from "./errors.js";
import { commandError, requireGit, runGit } from "./git.js";
import { readRegistryWorktrees, readRegistryWorktreeForMutation } from "./registry-read.js";
import { resolveRepository } from "./repository-paths.js";
import {
  assertWorktreeSourceUnexposed,
  admitWritableWorktreeSourcePaths,
  WorktreeSourceCaptureRequiredError,
  withOwnedWorktreeSource,
  withWorktreeSourceTopology,
} from "./source-access.js";
import { capturedSourceGitEnvironment, importWorktreeSource } from "./source-capture.js";
import { readWorktreeSourceStorage, worktreeSourcePathsOverlap } from "./source-paths.js";
import { withWorktreeSourceRuntime } from "./source-runtime.js";
import {
  findCapturedWorktreeSource,
  findWorktreeSource,
  listWorktreeSources,
  readWorktreeSource,
  readWorktreeSourceExposures,
  readWorktreeSourceMigration,
  writeWorktreeSource,
} from "./source-store.js";
import {
  readTrustedWorktreeTransport,
  resolveWorktreeTransportAuthority,
} from "./source-transport.js";
import type {
  ManagedWorktreeRecord,
  ManagedWorktreeSource,
  WorktreeWorkerAuthority,
} from "./types.js";

export async function readRawWorktreeSourceBranches(params: {
  env: NodeJS.ProcessEnv;
  cfg: OpenClawConfig;
  source: ManagedWorktreeSource;
  includeRepositoryStatus?: boolean;
  signal: AbortSignal;
  assertCurrent: () => void;
}) {
  const temporaryRoot = await fs.mkdtemp(
    path.join(
      path.dirname(path.dirname(await capturedWorktreeSourcePath(params.env, randomUUID()))),
      ".branches-",
    ),
  );
  const boundaries = await Promise.all(
    listWorkspaceProjects(params.cfg).map(async (project) => {
      const root = await fs.realpath(project.repoRoot).catch((error: unknown) => {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
        return undefined;
      });
      return root ? { project, root } : undefined;
    }),
  );
  const selected = boundaries
    .filter((entry): entry is NonNullable<typeof entry> =>
      Boolean(entry && isPathInside(entry.root, params.source.originPath)),
    )
    .toSorted(
      (left, right) =>
        Number(right.project.id === params.source.projectId) -
          Number(left.project.id === params.source.projectId) ||
        right.root.length - left.root.length,
    )[0];
  const admittedWorkspace = selected?.root;
  const agentId = selected?.project.agentId ?? resolveDefaultAgentId(params.cfg);
  try {
    return await withWorktreeSourceRuntime(
      {
        ...params,
        agentId,
        sessionKey: `agent:${agentId}:worktree-source`,
        source: params.source.originPath,
        admittedWorkspace,
        temporaryRoot,
      },
      (backend, source) =>
        readRepositoryBranchInventory(async (args, options) => {
          params.assertCurrent();
          const script = `import os, subprocess, sys
root, limit, *args = sys.argv[1:]
env = dict(os.environ, GIT_NO_REPLACE_OBJECTS="1", GIT_NO_LAZY_FETCH="1", GIT_OPTIONAL_LOCKS="0")
with subprocess.Popen(["git", "-C", root, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", *args], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
    output = process.stdout.read(int(limit) + 1)
    if len(output) > int(limit):
        process.kill()
        process.wait()
        raise RuntimeError("Git branch inventory exceeded its output limit")
    code = process.wait()
sys.stdout.buffer.write(output)
sys.exit(code)
`;
          const result = await backend.runShellCommand({
            script: `python3 -c ${shellEscape(script)} "$@"`,
            args: [source, String(options.maxOutputBytes ?? 256 * 1024), ...args],
            allowFailure: true,
            signal: AbortSignal.any([params.signal, AbortSignal.timeout(options.timeoutMs)]),
          });
          params.assertCurrent();
          return {
            code: result.code,
            stdout: result.stdout.toString("utf8"),
            termination: "exit" as const,
          };
        }, params),
    );
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
}

export async function isManagedWorktreeSourcePath(
  env: NodeJS.ProcessEnv,
  record: ManagedWorktreeRecord,
  pathname: string,
): Promise<boolean> {
  const requested = await resolveWorktreeSourceRequestRoot(env, pathname);
  const root = (await findGitRootAsync(requested)) ?? requested;
  if (
    [record.repoRoot, record.path, record.source?.originPath, record.source?.storagePath].includes(
      root,
    )
  ) {
    return true;
  }
  return (await readRegistryWorktrees(env)).some(
    (candidate) =>
      candidate.removedAt === undefined &&
      candidate.path === root &&
      candidate.repoRoot === record.repoRoot &&
      candidate.source?.id === record.source?.id,
  );
}

export async function resolveWorktreeSourceRequestRoot(
  env: NodeJS.ProcessEnv,
  requestedPath: string,
): Promise<string> {
  const requested = path.resolve(requestedPath);
  const canonical = await fs.realpath(requested);
  if (requested !== canonical) {
    const [projects, records, sources] = await Promise.all([
      listStoredProjectRegistry({ env }),
      readRegistryWorktrees(env),
      listWorktreeSources(env),
    ]);
    const roots = [
      ...projects.map((project) => project.repoRoot),
      ...records.flatMap((record) => [record.repoRoot, record.path]),
      ...sources.flatMap((source) => [source.originPath, source.storagePath]),
    ];
    if (roots.some((root) => isPathInside(root, requested))) {
      throw new WorktreeSourceCaptureRequiredError(
        "The registered source path was redirected. Restore its registered directory and retry; existing files are preserved.",
      );
    }
  }
  return canonical;
}

export async function resolveWorktreeSourceCheckoutRoot(
  env: NodeJS.ProcessEnv,
  requestedPath: string,
  fallbackRoot?: string,
) {
  const root = await resolveWorktreeSourceRequestRoot(env, requestedPath).catch(
    (error: unknown) => {
      if (fallbackRoot && hasErrnoCode(error, "ENOENT")) {
        return fallbackRoot;
      }
      throw error;
    },
  );
  return (await findGitRootAsync(root)) ?? root;
}

export async function registerAuthorizedHostWorktreeSource(params: {
  env: NodeJS.ProcessEnv;
  cfg?: OpenClawConfig;
  projectId?: string;
  repoRoot: string;
  signal?: AbortSignal;
  assertCurrent: () => void;
  workerAuthority?: WorktreeWorkerAuthority;
}): Promise<ManagedWorktreeSource> {
  return withWorktreeSourceTopology(
    { ...params, commitGuard: params.assertCurrent },
    async (guard) => {
      const root = await resolveWorktreeSourceRequestRoot(params.env, params.repoRoot);
      const existing = await findWorktreeSource(params.env, root);
      guard.commitGuard();
      if (existing) {
        if (existing.exposedAt !== undefined) {
          throw new WorktreeSourceCaptureRequiredError(
            "Registered project source needs sandbox capture",
          );
        }
        if (params.projectId && existing.projectId && existing.projectId !== params.projectId) {
          throw new Error("Registered project source has a different owner");
        }
        return existing;
      }
      const records = await readRegistryWorktrees(params.env);
      const projectRoots = [
        ...(await listStoredProjectRegistry({ env: params.env })).map(
          (project) => project.repoRoot,
        ),
        ...(await Promise.all(
          listWorkspaceProjects(
            params.cfg ?? (await createConfigIO({ env: params.env }).loadConfigAsync()),
          ).map((project) => resolveCanonicalWorkspacePathAsync(project.repoRoot)),
        )),
      ];
      const sources = await listWorktreeSources(params.env);
      const legacyRoots = [
        ...records
          .filter(
            (record) =>
              record.source?.ownership !== "host" || record.source.exposedAt !== undefined,
          )
          .map((record) => record.repoRoot),
        ...projectRoots.filter(
          (projectRoot) =>
            !sources.some(
              (source) =>
                source.ownership === "host" &&
                source.exposedAt === undefined &&
                source.storagePath === projectRoot,
            ),
        ),
      ];
      if (legacyRoots.some((legacyRoot) => worktreeSourcePathsOverlap(legacyRoot, root))) {
        throw new WorktreeSourceCaptureRequiredError(
          "This legacy managed source needs sandbox capture before host Git can use it; existing files are preserved.",
        );
      }
      await assertWorktreeSourceUnexposed(params.env, [root]);
      const metadata = await readWorktreeSourceStorage(
        (await findGitRootAsync(root)) ?? root,
        guard.commitGuard,
      );
      if (!metadata) {
        throw new WorktreeSourceCaptureRequiredError(
          "Git storage cannot be admitted. Restore its repository metadata or capture its source in the sandbox, then retry; existing files are preserved.",
        );
      }
      if (!metadata.configurationComplete) {
        throw new WorktreeRepositoryError(
          "Git configuration is unavailable. Restore valid Git configuration and retry; existing files are preserved.",
        );
      }
      await assertWorktreeSourceUnexposed(params.env, [
        metadata.physicalRoot,
        metadata.gitDir,
        metadata.commonDir,
      ]);
      const exposures = await readWorktreeSourceExposures(params.env);
      if (
        !metadata.complete ||
        exposures.some(
          (exposure) =>
            metadata.dependencies.some((value) => isPathInside(exposure, value)) ||
            metadata.objectRoots.some((objectRoot) =>
              worktreeSourcePathsOverlap(exposure, objectRoot),
            ),
        )
      ) {
        throw new WorktreeSourceCaptureRequiredError(
          "Git storage needs sandbox capture before host Git can use it; existing files are preserved.",
        );
      }
      if (
        legacyRoots.some((legacyRoot) => worktreeSourcePathsOverlap(legacyRoot, metadata.commonDir))
      ) {
        throw new WorktreeSourceCaptureRequiredError(
          "This legacy managed source needs sandbox capture before host Git can use it; existing files are preserved.",
        );
      }
      const repository = await resolveRepository(root);
      await assertWorktreeSourceUnexposed(params.env, [repository.commonDir]);
      const canonical = await findWorktreeSource(params.env, repository.repoRoot);
      if (canonical) {
        if (canonical.exposedAt !== undefined) {
          throw new WorktreeSourceCaptureRequiredError(
            "Registered project source needs sandbox capture",
          );
        }
        return canonical;
      }
      guard.commitGuard();
      const source: ManagedWorktreeSource = {
        id: randomUUID(),
        originKey: params.projectId ? `project:${params.projectId}` : `workspace:${root}`,
        originPath: root,
        repoRoot: repository.repoRoot,
        repoFingerprint: repository.fingerprint,
        storagePath: repository.repoRoot,
        commonDir: repository.commonDir,
        originUrl: repository.originUrl,
        trustedTransport: await readTrustedWorktreeTransport(repository.repoRoot, {
          signal: guard.signal,
          beforeRun: guard.commitGuard,
        }),
        ownership: "host",
        ...(params.projectId ? { projectId: params.projectId } : {}),
        createdAt: Date.now(),
      };
      await writeWorktreeSource(params.env, source, {
        ...params.workerAuthority,
        assertCurrent: guard.commitGuard,
      });
      return source;
    },
  );
}

export async function withProjectWorktreeSource<T>(
  params: {
    env: NodeJS.ProcessEnv;
    cfg: OpenClawConfig;
    project: { id: string; repoRoot: string };
    signal?: AbortSignal;
    assertCurrent: () => void;
  },
  run: (
    source: ManagedWorktreeSource,
    assertCurrent: () => void,
    signal?: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  const selected = await findWorktreeSource(params.env, params.project.repoRoot);
  const source = selected?.exposedAt === undefined ? selected : undefined;
  const available =
    source ?? (await findCapturedWorktreeSource(params.env, `project:${params.project.id}`));
  if (available) {
    return withOwnedWorktreeSource(
      { ...params, source: available, commitGuard: params.assertCurrent },
      (access) => run(access.source, access.guard.commitGuard, access.guard.signal),
    );
  }
  if ((await fs.realpath(params.project.repoRoot)) !== path.resolve(params.project.repoRoot)) {
    throw new WorktreeSourceCaptureRequiredError(
      "The registered project source path was redirected. Restore its registered directory and retry; existing files are preserved.",
    );
  }
  const agentId = resolveDefaultAgentId(params.cfg);
  return withSessionWorktreeSource(
    {
      ...params,
      agentId,
      sessionKey: `agent:${agentId}:worktree-source`,
      repoRoot: params.project.repoRoot,
      projectId: params.project.id,
      source: selected,
    },
    (current) => run(current.source, current.assertCurrent, params.signal),
  );
}

export async function withManagedWorktreeRecord<T>(
  params: {
    env: NodeJS.ProcessEnv;
    cfg: OpenClawConfig | (() => OpenClawConfig);
    id: string;
    signal?: AbortSignal;
    commitGuard?: () => void;
    workerAuthority?: WorktreeWorkerAuthority;
  },
  run: (
    record: ManagedWorktreeRecord | undefined,
    assertCurrent: () => void,
    signal?: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  const record = await readRegistryWorktreeForMutation(params);
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.commitGuard?.();
    params.workerAuthority?.assertCurrent?.();
  };
  if (!record) {
    return run(undefined, assertCurrent, params.signal);
  }
  return withManagedWorktreeSource({ ...params, record }, run);
}

export async function captureSessionWorktreeSource(params: {
  env: NodeJS.ProcessEnv;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  repoRoot: string;
  admittedWorkspace?: string;
  baseRef?: string;
  checkoutCommit?: string;
  identity?: Pick<ManagedWorktreeSource, "repoRoot" | "repoFingerprint">;
  projectId?: string;
  originKey?: string;
  originPath?: string;
  signal?: AbortSignal;
  assertCurrent: () => void;
}): Promise<{ source: ManagedWorktreeSource; baseRef: string; commit: string }> {
  const filesystem = await captureWorkspaceFilesystemEvidence(params.repoRoot);
  if (filesystem.canonical !== path.resolve(params.repoRoot)) {
    throw new WorktreeSourceCaptureRequiredError(
      "The captured source path was redirected. Restore its registered directory and retry; existing files are preserved.",
    );
  }
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent();
    assertWorkspaceFilesystemEvidence(filesystem);
  };
  await admitWritableWorktreeSourcePaths({
    env: params.env,
    paths: [filesystem.canonical],
    signal: params.signal,
    commitGuard: assertCurrent,
  });
  const id = randomUUID();
  const trustedTransport = await resolveWorktreeTransportAuthority({
    env: params.env,
    originPath: params.originPath ?? filesystem.canonical,
    projectId: params.projectId,
  });
  const captured = await captureOwnedWorktreeSource({
    ...params,
    id,
    trustedTransport,
    source: filesystem.canonical,
    signal: params.signal ?? new AbortController().signal,
    assertCurrent,
  });
  const source: ManagedWorktreeSource = {
    id,
    originKey:
      params.originKey ??
      (params.projectId ? `project:${params.projectId}` : `workspace:${filesystem.canonical}`),
    originPath: params.originPath ?? filesystem.canonical,
    repoRoot: params.identity?.repoRoot ?? filesystem.canonical,
    repoFingerprint:
      params.identity?.repoFingerprint ??
      createHash("sha256")
        .update(`${path.join(filesystem.canonical, ".git")}\n${captured.source.originUrl}`)
        .digest("hex")
        .slice(0, 16),
    storagePath: captured.root,
    commonDir: path.join(captured.root, ".git"),
    originUrl: captured.source.originUrl,
    trustedTransport,
    capturedStashes: captured.source.stashes,
    ownership: "captured",
    ...(params.projectId ? { projectId: params.projectId } : {}),
    createdAt: Date.now(),
  };
  const gitEnv = capturedSourceGitEnvironment(captured.root);
  await requireGit(
    captured.root,
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "read-tree",
      "--reset",
      "-u",
      "HEAD",
    ],
    { baseEnv: gitEnv, env: gitEnv, signal: params.signal, beforeRun: assertCurrent },
  );
  await fs.chmod(path.dirname(captured.root), 0o700);
  await writeWorktreeSource(params.env, source, { assertCurrent, workspaceEvidence: [filesystem] });
  return { source, baseRef: captured.source.baseRef, commit: captured.source.commit };
}

export async function withSessionWorktreeSource<T>(
  params: {
    env: NodeJS.ProcessEnv;
    cfg: OpenClawConfig;
    agentId: string;
    sessionKey: string;
    repoRoot: string;
    sourceBoundary?: string;
    admittedWorkspace?: string;
    projectId?: string;
    source?: ManagedWorktreeSource;
    baseRef?: string;
    checkoutCommit?: string;
    identity?: Pick<ManagedWorktreeSource, "repoRoot" | "repoFingerprint">;
    signal?: AbortSignal;
    assertCurrent: () => void;
  },
  run: (current: {
    source: ManagedWorktreeSource;
    baseRef?: string;
    commit: string;
    assertCurrent: () => void;
  }) => Promise<T>,
): Promise<T> {
  let requestedRoot =
    params.source?.originPath ??
    (await resolveWorktreeSourceRequestRoot(params.env, params.repoRoot));
  const configuredWorkspace = params.admittedWorkspace
    ? undefined
    : await fs
        .realpath(resolveAgentWorkspaceDir(params.cfg, params.agentId))
        .catch((error: unknown) => {
          if (!hasErrnoCode(error, "ENOENT")) {
            throw error;
          }
          return undefined;
        });
  const admittedWorkspace =
    params.admittedWorkspace ??
    (configuredWorkspace && isPathInside(configuredWorkspace, requestedRoot)
      ? configuredWorkspace
      : undefined);
  const sourceBoundary = params.sourceBoundary ?? admittedWorkspace;
  if (!params.source && sourceBoundary) {
    const boundary = await fs.realpath(sourceBoundary);
    if (!isPathInside(boundary, requestedRoot)) {
      throw new WorktreeSourceCaptureRequiredError(
        "The selected source is outside its admitted workspace.",
      );
    }
    let candidate = requestedRoot;
    while (true) {
      const metadata = await fs.lstat(path.join(candidate, ".git")).catch((error: unknown) => {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
        return undefined;
      });
      if (metadata) {
        requestedRoot = candidate;
        break;
      }
      if (candidate === boundary) {
        break;
      }
      candidate = path.dirname(candidate);
    }
  }
  const selected = params.source
    ? await readWorktreeSource(params.env, params.source.id)
    : await findWorktreeSource(params.env, requestedRoot);
  const originPath = selected?.originPath ?? requestedRoot;
  const originKey =
    selected?.originKey ??
    (params.projectId ? `project:${params.projectId}` : `workspace:${originPath}`);
  const prepared = await withWorktreeMutationLease(
    {
      env: params.env,
      id: `source-origin:${createHash("sha256").update(originKey).digest("hex")}`,
      signal: params.signal,
      commitGuard: params.assertCurrent,
    },
    async (origin) => {
      const recorded = selected && (await readWorktreeSource(params.env, selected.id));
      let source = recorded?.exposedAt === undefined ? recorded : undefined;
      source ??= await findCapturedWorktreeSource(params.env, originKey);
      if (
        source &&
        params.identity &&
        (source.repoRoot !== params.identity.repoRoot ||
          source.repoFingerprint !== params.identity.repoFingerprint)
      ) {
        source = undefined;
      }
      origin.commitGuard();
      if (!source) {
        const captured = await captureSessionWorktreeSource({
          ...params,
          admittedWorkspace,
          repoRoot: recorded?.storagePath ?? originPath,
          originPath,
          originKey,
          identity: params.identity ?? selected ?? params.source,
          signal: origin.signal,
          assertCurrent: origin.commitGuard,
        });
        return captured;
      }
      return withOwnedWorktreeSource(
        { env: params.env, source, signal: origin.signal, commitGuard: origin.commitGuard },
        async (access) => {
          const current = access.source;
          const assertCurrent = access.guard.commitGuard;
          const gitEnv = capturedSourceGitEnvironment(current.storagePath);
          const options = {
            baseEnv: gitEnv,
            env: gitEnv,
            signal: access.guard.signal,
            beforeRun: assertCurrent,
          };
          if (params.checkoutCommit) {
            const resolved = await runGit(
              current.storagePath,
              ["rev-parse", "--verify", "--end-of-options", `${params.checkoutCommit}^{commit}`],
              options,
            );
            if (resolved.code === 0 && resolved.termination === "exit" && !resolved.stderr.trim()) {
              return { source: current, baseRef: params.baseRef, commit: resolved.stdout.trim() };
            }
            if (current.ownership === "host") {
              throw commandError("git rev-parse pinned worktree source", resolved);
            }
          }
          const workspaceSelected = !params.source && current.ownership === "captured";
          if (!params.checkoutCommit && !workspaceSelected) {
            const { InvalidWorktreeBaseRefError, resolveWorktreeBase } =
              await import("./base-ref.js");
            try {
              const resolved = await resolveWorktreeBase(
                current.storagePath,
                params.baseRef,
                access.guard.signal,
                assertCurrent,
              );
              return {
                source: current,
                baseRef: params.baseRef ?? resolved.recordRef,
                commit: resolved.commit,
              };
            } catch (error) {
              if (
                current.ownership === "host" ||
                !params.baseRef ||
                !(error instanceof InvalidWorktreeBaseRefError)
              ) {
                throw error;
              }
            }
          }
          const captured = await captureOwnedWorktreeSource({
            ...params,
            admittedWorkspace,
            id: randomUUID(),
            refreshDefault: workspaceSelected && !params.checkoutCommit,
            source: originPath,
            signal: access.guard.signal ?? new AbortController().signal,
            assertCurrent,
            prepare: async (_root, incoming, _index, packPath) => {
              await importWorktreeSource({
                root: current.storagePath,
                packPath,
                source: incoming,
                signal: access.guard.signal,
                assertCurrent,
                merge: {
                  refs: incoming.refs
                    .filter(
                      ({ name, object }) =>
                        !params.checkoutCommit &&
                        object === incoming.commit &&
                        name.startsWith("refs/heads/") &&
                        (name === params.baseRef || name === `refs/heads/${params.baseRef}`),
                    )
                    .map(({ name }) => name),
                },
              });
            },
          });
          try {
            return {
              source: current,
              baseRef: params.baseRef ?? captured.source.baseRef,
              commit: captured.source.commit,
            };
          } finally {
            assertCurrent();
            await fs.rm(path.dirname(captured.root), { recursive: true });
          }
        },
      );
    },
  );
  return withOwnedWorktreeSource(
    {
      env: params.env,
      source: prepared.source,
      signal: params.signal,
      commitGuard: params.assertCurrent,
    },
    (access) =>
      run({ ...prepared, source: access.source, assertCurrent: access.guard.commitGuard }),
  );
}

export async function withManagedWorktreeSource<T>(
  params: {
    env: NodeJS.ProcessEnv;
    cfg: OpenClawConfig | (() => OpenClawConfig);
    record: ManagedWorktreeRecord;
    signal?: AbortSignal;
    commitGuard?: () => void;
    workerAuthority?: WorktreeWorkerAuthority;
  },
  run: (
    record: ManagedWorktreeRecord & { source: ManagedWorktreeSource },
    assertCurrent: () => void,
    signal?: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.commitGuard?.();
    params.workerAuthority?.assertCurrent?.();
  };
  let record = params.record;
  const current = record.source && (await readWorktreeSource(params.env, record.source.id));
  const migration = await readWorktreeSourceMigration(params.env, record.id);
  const unsettled =
    migration &&
    (await import("./source-migration.js")).worktreeSourceMigrationNeedsRecovery(
      migration.receipt_json,
    );
  assertCurrent();
  if (!current || current.exposedAt !== undefined || unsettled) {
    const { migrateManagedWorktreeSource } = await import("./source-migration.js");
    record = await migrateManagedWorktreeSource({
      ...params,
      cfg: typeof params.cfg === "function" ? params.cfg() : params.cfg,
      commitGuard: assertCurrent,
    });
  } else if (current) {
    record = { ...record, source: current };
  }
  if (!record.source) {
    throw new WorktreeSourceCaptureRequiredError(
      "Managed Git source migration did not publish an owner; existing files are preserved.",
    );
  }
  return withOwnedWorktreeSource(
    { ...params, source: record.source, commitGuard: assertCurrent },
    (access) =>
      run({ ...record, source: access.source }, access.guard.commitGuard, access.guard.signal),
  );
}
