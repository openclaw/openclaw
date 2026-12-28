import fs from "node:fs/promises";
import path from "node:path";
import type { LocalWorkspacePauseReason } from "../../agents/sandbox/local-workspace-quiescence.js";
import type { SandboxStateOwnerPath } from "../../agents/sandbox/state-owner-path.js";
import type { LocalWorkspacePausePhase, SandboxConfig } from "../../agents/sandbox/types.js";
import {
  startWorktreePreparationPhase,
  timeWorktreePreparationPhase,
} from "../../agents/worktrees/preparation-timing.js";
import {
  captureWorktreeRegistryReadGuard,
  prepareWorktreeRegistryGuard,
  readRegistryWorktree,
  readLiveRegistryWorktreeByPath,
} from "../../agents/worktrees/registry-read.js";
import { captureWorktreeRunEndContext } from "../../agents/worktrees/run-end-lifecycle.js";
import type {
  ManagedWorktreeRecord,
  WorktreeWorkerAuthority,
} from "../../agents/worktrees/types.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { resolveTranscriptAppendRefusal } from "../../config/sessions/session-accessor.sqlite-transcript-write-guard.js";
import type { SessionEntryCurrentSource } from "../../config/sessions/session-entry-current.types.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntryMetadataRead } from "../../config/sessions/session-entry-source-authority.js";
import { SessionTranscriptWriterClaimReboundError } from "../../config/sessions/session-transcript-writer-claim-error.js";
import { captureSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { readRegularFile } from "../../infra/fs-safe.js";
import { lstatIfExists } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import { OpenClawStateLeaseError } from "../../state/openclaw-state-lease-error.js";
import { createWorkerWorkspaceConflictTranscriptHandlers } from "../worker-workspace-conflict-transcript.js";
import { localWorkspaceProjectionPath } from "./local-workspace-checkout.js";
import {
  removeLocalWorkspaceCheckpointCapture,
  withLocalWorkspaceCheckpointStore,
} from "./local-workspace-checkpoint.js";
import { LocalWorkspaceConflictError } from "./local-workspace-conflict-error.js";
import { finishLocalWorkspaceHandoff } from "./local-workspace-handoff.js";
import { assertLocalWorkspaceProjectionOwner } from "./local-workspace-owner-identity.js";
import { runLocalWorkspaceProjection } from "./local-workspace-projection-operation.js";
import { projectionOperations } from "./local-workspace-state.js";
import {
  withLocalWorkspaceStore,
  type LocalWorkspaceProjection,
  type LocalWorkspaceStore,
} from "./local-workspace-store.js";
import type { LocalWorkspaceCustody, LocalWorkspaceOwner } from "./local-workspace-types.js";

type PendingWorkspaceOperation<T> = {
  result: Promise<T>;
  signal?: AbortSignal;
  assertCurrent: () => void;
};
const pendingCheckpoints = new Map<string, PendingWorkspaceOperation<void>>();
const pendingPreparations = new Map<string, PendingWorkspaceOperation<string>>();
const pendingDurableNotices = new Set<string>();

export function withLocalWorkspacePreparation(
  owner: LocalWorkspaceOwner,
  options: { sandbox: SandboxConfig; acceleration: boolean; signal?: AbortSignal },
  prepare: (beginCapture: () => void) => Promise<string>,
): Promise<string> {
  return joinLocalWorkspaceOperation(
    pendingPreparations,
    owner,
    [owner.agentId, owner.sessionKey, owner.sessionId, owner.lifecycleRevision],
    prepare,
    options,
  );
}

async function joinLocalWorkspaceOperation<T>(
  pendingOperations: Map<string, PendingWorkspaceOperation<T>>,
  params: {
    worktree: ManagedWorktreeRecord;
    env?: NodeJS.ProcessEnv;
    assertCurrent?: () => void;
    workerAuthority?: WorktreeWorkerAuthority;
  },
  session: readonly [string, string, string, string | null] | undefined,
  run: (beginCapture: () => void) => Promise<T>,
  options: {
    sandbox?: SandboxConfig;
    acceleration?: boolean;
    signal?: AbortSignal;
    knownMutation?: true;
  } = {},
): Promise<T> {
  const context = captureWorktreeRunEndContext(params.env ?? process.env);
  const assertCurrent = () => {
    context.admission.assertCurrent();
    options.signal?.throwIfAborted();
    params.assertCurrent?.();
    params.workerAuthority?.assertCurrent?.();
  };
  assertCurrent();
  const { worktree } = params;
  const key = JSON.stringify([
    context.admission.coordinationKey,
    worktree.id,
    worktree.path,
    worktree.repoRoot,
    worktree.ownerKind,
    worktree.ownerId,
    worktree.branch,
    worktree.snapshotRef,
    worktree.removedAt,
    session,
    options.sandbox,
    options.acceleration,
    options.knownMutation,
  ]);
  const pending = pendingOperations.get(key);
  let result: T;
  if (pending) {
    try {
      result = await timeWorktreePreparationPhase("workspaceWait", () =>
        racePromiseWithAbortSignal(pending.result, options.signal),
      );
    } catch (error) {
      assertCurrent();
      const ownerEnded = () => {
        try {
          pending.assertCurrent();
          return false;
        } catch {
          return true;
        }
      };
      if (
        ownerEnded() ||
        (pending.signal?.aborted &&
          (error === pending.signal.reason ||
            (error instanceof OpenClawStateLeaseError &&
              error.code === "OPENCLAW_STATE_LEASE_ABORTED" &&
              error.cause === pending.signal.reason)))
      ) {
        return joinLocalWorkspaceOperation(pendingOperations, params, session, run, options);
      }
      throw error;
    }
  } else {
    const forget = () => {
      if (pendingOperations.get(key)?.result === resultPromise) {
        pendingOperations.delete(key);
      }
    };
    const resultPromise = run(forget).finally(forget);
    pendingOperations.set(key, { result: resultPromise, signal: options.signal, assertCurrent });
    result = await resultPromise;
  }
  assertCurrent();
  return result;
}

export function checkpointLocalWorkspace(
  owner: LocalWorkspaceOwner,
  options: { knownMutation?: true } = {},
): Promise<void> {
  return joinLocalWorkspaceOperation(
    pendingCheckpoints,
    owner,
    [owner.agentId, owner.sessionKey, owner.sessionId, owner.lifecycleRevision],
    (beginCapture) =>
      withLocalWorkspaceCheckpointStore(owner, async (store) => {
        beginCapture();
        const live = await liveProjectionOperations(owner, store);
        const prepared = await live?.prehash();
        if (prepared === "unchanged" && !options.knownMutation) {
          await removeLocalWorkspaceCheckpointCapture(store.get()!.projection_path, {
            signal: store.signal,
            commitGuard: store.assertCurrent,
          });
          return;
        }
        await runLocalWorkspaceProjection(
          owner,
          store,
          (state, quiescence, capture) =>
            state.synchronize("canonical", {
              preparedEntries: prepared === "unchanged" ? undefined : prepared,
              captureRejected: true,
              capture,
              afterCapture:
                quiescence &&
                (() => timeWorktreePreparationPhase("runtimeResume", quiescence.resume)),
            }),
          { reason: "checkpoint" },
        );
      }),
    options,
  );
}

export async function withSettledLocalWorkspace<T>(
  params: {
    worktree: ManagedWorktreeRecord;
    env?: NodeJS.ProcessEnv;
    assertCurrent?: () => void;
    workerAuthority?: WorktreeWorkerAuthority;
    retireRuntime?: true | "archive";
    restoreSnapshot?: boolean;
    finishRestore?: boolean;
    allowFileConflict?: boolean;
    sessionOwner?: Pick<
      LocalWorkspaceOwner,
      "agentId" | "sessionKey" | "sessionId" | "lifecycleRevision"
    >;
  },
  operation: (custody?: LocalWorkspaceCustody) => Promise<T>,
): Promise<T> {
  const context = captureWorktreeRunEndContext(params.env ?? process.env);
  const env = { ...(params.env ?? process.env), ...context.environment };
  const persistentRetirements: Array<{ finish: () => Promise<void> }> = [];
  if (params.retireRuntime) {
    const reply = await executeExistingOpenClawStateRead(
      { path: context.admission.databasePath, env },
      { type: "localWorkspace.get", input: { id: params.worktree.id } },
      { context, current: true, live: true },
    );
    context.admission.assertCurrent();
    params.assertCurrent?.();
    if (reply && (!reply.ok || reply.type !== "localWorkspace.get")) {
      throw new Error("Unexpected local workspace retirement lookup");
    }
    if (reply?.row) {
      if (params.sessionOwner) {
        const expectedOwner: LocalWorkspaceOwner = {
          ...params.sessionOwner,
          lifecycleRevision: reply.row.lifecycle_revision,
          worktree: params.worktree,
          env,
          assertCurrent: params.assertCurrent ?? (() => {}),
          workerAuthority: params.workerAuthority,
        };
        const projectionPath = await localWorkspaceProjectionPath(expectedOwner);
        context.admission.assertCurrent();
        params.assertCurrent?.();
        params.workerAuthority?.assertCurrent?.();
        assertLocalWorkspaceProjectionOwner(reply.row, expectedOwner, projectionPath);
      }
      const { readRegistry } = await import("../../agents/sandbox/registry.js");
      const { prepareSandboxPersistentExecRetirement } =
        await import("../../agents/sandbox/persistent-exec-retirement.js");
      for (const runtime of (
        await readRegistry({
          path: context.admission.databasePath,
          env,
          workspaceDir: reply.row.projection_path,
        })
      ).entries) {
        persistentRetirements.push(
          await prepareSandboxPersistentExecRetirement({
            containerName: runtime.containerName,
            env,
            assertCurrent: () => {
              context.admission.assertCurrent();
              params.assertCurrent?.();
              params.workerAuthority?.assertCurrent?.();
            },
          }),
        );
      }
    }
  }
  return await withLocalWorkspaceStore(
    { ...params, env, worktreeId: params.worktree.id },
    async (store) => {
      store.assertCurrent();
      const row = store.get();
      if (!row) {
        return await operation({
          worktreeId: params.worktree.id,
          assertCurrent: store.assertCurrent,
          workerAuthority: store.workerAuthority,
        });
      }
      const worktree = params.worktree;
      const workerAuthority: WorktreeWorkerAuthority = {
        ...params.workerAuthority,
        assertCurrent: params.workerAuthority
          ? params.workerAuthority.assertCurrent
          : params.assertCurrent,
        predicates: [
          ...(params.workerAuthority?.predicates ?? []),
          {
            kind: "projection",
            id: worktree.id,
            ownerId: row.session_key,
            path: worktree.path,
            repoRoot: worktree.repoRoot,
          },
        ],
      };
      const assertWorktreeCurrent = await prepareWorktreeRegistryGuard(context, workerAuthority);
      const owner: LocalWorkspaceOwner = {
        worktree,
        env,
        agentId: params.sessionOwner?.agentId ?? row.agent_id,
        sessionKey: params.sessionOwner?.sessionKey ?? row.session_key,
        sessionId: params.sessionOwner?.sessionId ?? row.session_id,
        lifecycleRevision: params.sessionOwner
          ? params.sessionOwner.lifecycleRevision
          : row.lifecycle_revision,
        workerAuthority,
        assertCurrent: () => {
          if (params.assertCurrent !== workerAuthority.assertCurrent) {
            params.assertCurrent?.();
          }
          assertWorktreeCurrent();
        },
      };
      return await runLocalWorkspaceProjection(
        owner,
        store,
        async (state, quiescence) => {
          let fileConflict: LocalWorkspaceCustody["fileConflict"];
          if (params.finishRestore) {
            await state.finishRestore();
          } else if (params.restoreSnapshot) {
            await state.restoreSnapshot();
          } else if (state.current().baseline_ref) {
            // A retained Files edit must check its preview before synchronization.
            // Replaying a guest patch here could overwrite a newly restored base.
            let pending = params.allowFileConflict ? await state.pendingFileConflict() : undefined;
            if (!pending) {
              try {
                await state.synchronize("canonical");
              } catch (error) {
                if (!params.allowFileConflict || !(error instanceof LocalWorkspaceConflictError)) {
                  throw error;
                }
                pending = await state.pendingFileConflict();
                if (!pending) {
                  throw error;
                }
              }
            }
            if (pending) {
              const { ref } = pending;
              fileConflict = {
                ...pending,
                settle: async (file) => {
                  try {
                    await state.settle();
                  } catch (other) {
                    const remaining = await state.pendingFileConflict();
                    // A different file can still block the next turn after this save.
                    if (
                      !(other instanceof LocalWorkspaceConflictError) ||
                      remaining?.ref !== ref ||
                      remaining.paths.includes(file)
                    ) {
                      throw other;
                    }
                  }
                },
              };
            }
            if (params.retireRuntime) {
              await state.synchronize("projection");
            }
          }
          if (params.retireRuntime) {
            for (const retirement of persistentRetirements) {
              await retirement.finish();
            }
            await quiescence?.retire();
          }
          const current = state.current();
          quiescence?.markPhase("operation.callback");
          return await operation(
            current.baseline_ref
              ? {
                  worktreeId: worktree.id,
                  projectionPath: current.projection_path,
                  projectionRevision: current.revision,
                  fileConflict,
                  ...(params.retireRuntime === "archive" && {
                    archiveSnapshot: state.archiveSnapshot,
                  }),
                  canonicalPaths: state.canonicalPaths,
                  resume: quiescence?.resume,
                  synchronizeProjection: () => state.synchronize("projection"),
                  markPhase: quiescence?.markPhase,
                  assertCurrent: state.current,
                  workerAuthority: state.workerAuthority,
                }
              : {
                  worktreeId: worktree.id,
                  projectionRevision: current.revision,
                  markPhase: quiescence?.markPhase,
                  assertCurrent: store.assertCurrent,
                  workerAuthority: store.workerAuthority,
                },
          );
        },
        {
          archive: params.retireRuntime === "archive",
          reason: params.retireRuntime
            ? "retirement"
            : params.restoreSnapshot || params.finishRestore
              ? "restore"
              : "publication",
        },
      );
    },
  );
}

export async function withSettledLocalWorkspacePath<T>(
  params: { cwd: string; assertCurrent?: () => void; allowFileConflict?: boolean },
  operation: (custody?: LocalWorkspaceCustody) => Promise<T>,
): Promise<T> {
  const context = captureWorktreeRunEndContext(process.env);
  const env = { ...process.env, ...context.environment };
  const record = await readLiveRegistryWorktreeByPath(context, params.cwd);
  params.assertCurrent?.();
  return record
    ? await withSettledLocalWorkspace(
        {
          worktree: record,
          env,
          assertCurrent: params.assertCurrent,
          allowFileConflict: params.allowFileConflict,
        },
        operation,
      )
    : await operation();
}

const ownsProjectionRow = (row: LocalWorkspaceProjection, owner: LocalWorkspaceOwner) =>
  row.session_id === owner.sessionId && row.lifecycle_revision === owner.lifecycleRevision;

async function hasSameSetupInputs(sourceDir: string, copyDir: string, cwd: string) {
  const kind = async (directory: string, relative: string) => {
    let current = directory;
    let found: "file" | "directory" = "directory";
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      const stat = await lstatIfExists(current);
      if (!stat) {
        return undefined;
      }
      if (!stat.isFile() && !stat.isDirectory()) {
        throw new Error(`Workspace setup input is a link: ${relative}`);
      }
      found = stat.isFile() ? "file" : "directory";
    }
    return found;
  };
  const lockfile = async (directory: string) => {
    const filePath = path.join(directory, "pnpm-lock.yaml");
    return (await kind(directory, "pnpm-lock.yaml"))
      ? (await readRegularFile({ filePath, maxBytes: 16 * 1024 ** 2 })).buffer
      : undefined;
  };
  const createdBySetup = new Set(["skills", ".agents", path.join(".agents", "skills")]);
  const docs = path.join("docs", "docs.json");
  try {
    const same = await Promise.all([
      ...[...createdBySetup, docs, cwd, path.join(cwd, docs)].map(async (relative) => {
        const [source, copy] = await Promise.all([
          kind(sourceDir, relative),
          kind(copyDir, relative),
        ]);
        return (
          source === copy ||
          (source === undefined && copy === "directory" && createdBySetup.has(relative))
        );
      }),
      Promise.all([lockfile(sourceDir), lockfile(copyDir)]).then(([source, copy]) =>
        source && copy ? source.equals(copy) : source === copy,
      ),
    ]);
    return same.every(Boolean);
  } catch {
    return false;
  }
}

/** Returns the sandbox copy when only its unchanged check is left, without taking the workspace lease. */
export async function readSettledLocalWorkspaceProjection(
  owner: LocalWorkspaceOwner,
  cwd = "",
): Promise<string | undefined> {
  const context = captureWorktreeRunEndContext(owner.env ?? process.env);
  const reply = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "localWorkspace.get", input: { id: owner.worktree.id } },
    { context, current: true, live: true },
  );
  context.admission.assertCurrent();
  owner.assertCurrent();
  if (reply && (!reply.ok || reply.type !== "localWorkspace.get")) {
    throw new Error("Unexpected local workspace lookup");
  }
  const row = reply?.row;
  if (
    !row?.baseline_ref ||
    !row.tree_root_digest ||
    row.pending_ref ||
    row.journal_json ||
    row.paused_runtimes_json ||
    row.rejectedResult ||
    !ownsProjectionRow(row, owner)
  ) {
    return undefined;
  }
  const projectionPath = await localWorkspaceProjectionPath(owner);
  assertLocalWorkspaceProjectionOwner(row, owner, projectionPath);
  const directory = await fs.lstat(projectionPath).catch(() => undefined);
  const settled =
    directory?.isDirectory() === true &&
    (await hasSameSetupInputs(owner.worktree.path, projectionPath, cwd));
  owner.assertCurrent();
  return settled ? projectionPath : undefined;
}

export function reuseLocalWorkspaceProjection(
  owner: LocalWorkspaceOwner,
  signal?: AbortSignal,
  beginCapture?: () => void,
) {
  return withLocalWorkspaceCheckpointStore(
    owner,
    async (store) => {
      using phases = observeDiagnosticsTimelinePhases(
        "attempt.setup.sandbox.workspace_selection.reuse.reconcile",
      );
      let finishPhase = startWorktreePreparationPhase("reuse.operation");
      const markPhase = (
        phase:
          | LocalWorkspacePausePhase
          | "capturePreparation"
          | "probeCanonical"
          | "probeProjection",
      ) => {
        finishPhase();
        finishPhase = startWorktreePreparationPhase(`reuse.${phase}`);
      };
      try {
        if (store.get()?.baseline_ref) {
          beginCapture?.();
        }
        const live = await liveProjectionOperations(owner, store);
        return (
          (await live?.probeUnchanged(["canonical", "projection"], (target) =>
            markPhase(target === "canonical" ? "probeCanonical" : "probeProjection"),
          )) ??
          (await runLocalWorkspaceProjection(owner, store, (state) => state.reuse(), {
            reason: "preparation",
            onPhase: markPhase,
          }))
        );
      } finally {
        finishPhase();
        phases.mark("attempt.setup.sandbox.workspace_selection.reuse.release");
      }
    },
    signal,
  );
}

async function liveProjectionOperations(owner: LocalWorkspaceOwner, store: LocalWorkspaceStore) {
  const row = store.get();
  if (!row || !ownsProjectionRow(row, owner)) {
    return undefined;
  }
  return projectionOperations(owner, store, row, await localWorkspaceProjectionPath(owner));
}

export async function withLocalWorkspaceProjection<T>(
  owner: LocalWorkspaceOwner,
  run: Parameters<typeof runLocalWorkspaceProjection<T>>[2],
  options: { provision?: boolean; signal?: AbortSignal; reason?: LocalWorkspacePauseReason } = {},
) {
  return await withLocalWorkspaceStore(
    { ...owner, worktreeId: owner.worktree.id, signal: options.signal },
    (store) => runLocalWorkspaceProjection(owner, store, run, options),
  );
}

export async function expireLocalWorkspaceProjection(params: {
  worktree: ManagedWorktreeRecord;
  env: NodeJS.ProcessEnv;
  assertCurrent: () => void;
  retireSnapshot?: (assertCurrent: () => void) => Promise<void>;
  workerAuthority?: WorktreeWorkerAuthority;
}) {
  const context = captureWorktreeRunEndContext(params.env);
  const env = { ...params.env, ...context.environment };
  return await withLocalWorkspaceStore(
    { ...params, env, worktreeId: params.worktree.id },
    async (store) => {
      store.assertCurrent();
      const row = store.get();
      if (!row) {
        await params.retireSnapshot?.(store.assertCurrent);
        return;
      }
      if (params.worktree.removedAt === undefined) {
        throw new Error("Cannot expire a live sandbox workspace");
      }
      const accept = captureWorktreeRegistryReadGuard(context, "lifecycle", params.worktree);
      const record = await readRegistryWorktree(context, params.worktree.id);
      const assertWorktreeCurrent = accept(record);
      params.assertCurrent();
      if (record?.removedAt !== params.worktree.removedAt || record?.ownerId !== row.session_key) {
        throw new Error("Workspace retention owner changed");
      }
      const owner: LocalWorkspaceOwner = {
        worktree: params.worktree,
        env,
        agentId: row.agent_id,
        sessionKey: row.session_key,
        sessionId: row.session_id,
        lifecycleRevision: row.lifecycle_revision,
        workerAuthority: params.workerAuthority,
        assertCurrent: () => {
          if (params.workerAuthority?.assertCurrent !== params.assertCurrent) {
            params.workerAuthority?.assertCurrent?.();
          }
          params.assertCurrent();
          assertWorktreeCurrent();
        },
      };
      await runLocalWorkspaceProjection(owner, store, (state) =>
        state.expire(params.retireSnapshot),
      );
    },
  );
}

export async function resolveLocalWorkspaceOwner(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  workspaceDir?: string;
  storePath?: string;
  env?: NodeJS.ProcessEnv;
  assertCurrent?: () => void;
  stateOwnerPath?: SandboxStateOwnerPath;
}): Promise<(LocalWorkspaceOwner & Disposable) | undefined> {
  using phases = observeDiagnosticsTimelinePhases(
    "attempt.setup.sandbox.workspace_selection.owner.session",
  );
  const context = captureWorktreeRunEndContext(params.env ?? process.env);
  const env = { ...(params.env ?? process.env), ...context.environment };
  const scope = {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    storePath:
      params.storePath ??
      resolveSessionStorePathCore(params.cfg.session?.store, {
        agentId: params.agentId,
        env,
      }),
    env,
  };
  const lifetime = new DisposableStack();
  let retained: ReturnType<typeof retainPreparedSessionEntryPredicate> | undefined;
  let unregister = () => {};
  lifetime.defer(() => {
    retained?.release();
    unregister();
  });
  const release = () => lifetime.dispose();
  const assertActive = () => {
    params.assertCurrent?.();
    if (lifetime.disposed) {
      throw new Error("Local sandbox workspace was released. Start a new turn.");
    }
  };
  const metadata = captureSessionEntryMetadataRead(scope, assertActive);
  try {
    let databaseIdentity: string | undefined;
    let source: SessionEntryCurrentSource | undefined;
    const entry = metadata
      ? metadata.readCurrent()
      : await withSessionEntryReadOnlyInWorker(
          scope,
          assertActive,
          async (read, reader) => {
            if (!read.ok) {
              throw read.error;
            }
            const preparedEntry = read.value;
            if (databaseIdentity && preparedEntry) {
              if (reader.source) {
                source = {
                  ...reader.source,
                  sessionKey: scope.sessionKey,
                  readCustody: reader.readCustody,
                };
              }
              retained = retainPreparedSessionEntryPredicate({
                databaseIdentity,
                sessionKey: scope.sessionKey,
                entry: preparedEntry,
                matches: (before, after) =>
                  after !== undefined &&
                  before?.sessionId === after.sessionId &&
                  before?.lifecycleRevision === after.lifecycleRevision &&
                  after.archivedAt === undefined &&
                  before?.worktree?.id === after.worktree?.id,
              });
            }
            return preparedEntry;
          },
          (database, identity) => {
            databaseIdentity = identity.key;
            unregister = registerOpenClawAgentDatabaseAsyncResource({
              agentId: database.agentId,
              path: database.path,
              revoke: release,
              close: async () => release(),
            });
          },
        );
    if (!entry?.worktree?.id) {
      release();
      return undefined;
    }
    phases.mark("attempt.setup.sandbox.workspace_selection.owner.registry");
    const selection = { id: entry.worktree.id, ownerKind: "session" } as const;
    const accept = captureWorktreeRegistryReadGuard(context, "lifecycle", selection);
    const worktree = await readRegistryWorktree(context, entry.worktree.id);
    const assertWorktreeCurrent = accept(worktree);
    if (
      !worktree ||
      worktree.removedAt !== undefined ||
      worktree.ownerKind !== "session" ||
      worktree.ownerId !== params.sessionKey ||
      worktree.repoRoot !== entry.worktree.repoRoot ||
      worktree.branch !== entry.worktree.branch ||
      (params.workspaceDir && !isPathInside(worktree.path, params.workspaceDir))
    ) {
      throw new Error("Local sandbox managed workspace owner changed");
    }
    const assertSessionBinding = () => {
      if (!metadata) {
        assertActive();
        if (!retained?.isCurrent()) {
          throw new Error("Local sandbox workspace changed. Start a new turn.");
        }
        return;
      }
      const now = metadata.readCurrent();
      if (
        now?.sessionId !== entry.sessionId ||
        now?.lifecycleRevision !== entry.lifecycleRevision ||
        now?.archivedAt !== undefined ||
        now?.worktree?.id !== worktree.id
      ) {
        throw new Error("Local sandbox workspace changed. Start a new turn.");
      }
    };
    let workspaceReleased = false;
    let pendingReports = 0;
    const notices = source ? pendingDurableNotices : new Set<string>();
    const releaseIfIdle = () => {
      if (workspaceReleased && pendingReports === 0) {
        release();
      }
    };
    const assertSessionCurrent = () => {
      if (workspaceReleased) {
        throw new Error("Local sandbox workspace was released. Start a new turn.");
      }
      assertSessionBinding();
    };
    const assertCurrent = () => {
      assertSessionCurrent();
      assertWorktreeCurrent();
    };
    assertCurrent();
    const transcriptTarget = captureSessionTranscriptTargetBinding({
      ...scope,
      storePath: metadata?.storePath ?? source?.path ?? scope.storePath,
      sessionId: entry.sessionId,
      expectedOwner: {
        lifecycleRevision: entry.lifecycleRevision,
        activeWriterRunId: entry.activeWriterRunId,
      },
    });
    const assertReportCurrent = () => {
      assertSessionBinding();
      assertWorktreeCurrent();
      if (!metadata && !source) {
        throw new Error("The session store for the workspace notice is unavailable.");
      }
      const current = metadata ? metadata.readCurrent() : retained?.readRetainedEntry();
      const refusal = resolveTranscriptAppendRefusal(current, transcriptTarget, transcriptTarget);
      if (refusal) {
        throw new SessionTranscriptWriterClaimReboundError(refusal);
      }
    };
    const { reportNote } = createWorkerWorkspaceConflictTranscriptHandlers(
      transcriptTarget,
      assertReportCurrent,
      source && { source, assertCurrent: assertReportCurrent },
    );
    const owner: LocalWorkspaceOwner & Disposable = {
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      sessionId: entry.sessionId,
      lifecycleRevision: entry.lifecycleRevision ?? null,
      worktree,
      assertCurrent,
      workerAuthority: {
        stateOwnerPath: params.stateOwnerPath,
        assertCurrent: assertSessionCurrent,
        predicates: [{ kind: "live-binding", record: worktree }],
      },
      env,
      async reportNote(message, omissionId) {
        assertSessionCurrent();
        const key = source
          ? JSON.stringify([
              source.databaseIdentity,
              source.databaseBirthtime,
              worktree.id,
              transcriptTarget,
              omissionId,
            ])
          : omissionId;
        if (notices.has(key)) {
          assertReportCurrent();
          return;
        }
        notices.add(key);
        pendingReports++;
        try {
          const write = () => reportNote(message, omissionId);
          await (metadata ? metadata.withStorage(write) : write());
        } finally {
          notices.delete(key);
          pendingReports--;
          releaseIfIdle();
        }
      },
      [Symbol.dispose]() {
        workspaceReleased = true;
        releaseIfIdle();
      },
    };
    if (entry.localWorkspaceHandoff) {
      phases.mark("attempt.setup.sandbox.workspace_selection.owner.handoff");
      const handoff = entry.localWorkspaceHandoff;
      await finishLocalWorkspaceHandoff(owner, handoff);
      await patchSessionEntryCore(scope, (current) => {
        assertCurrent();
        if (
          current?.sessionId !== owner.sessionId ||
          current.lifecycleRevision !== entry.lifecycleRevision ||
          JSON.stringify(current.localWorkspaceHandoff) !== JSON.stringify(handoff)
        ) {
          throw new Error("Local workspace handoff changed before completion");
        }
        return { localWorkspaceHandoff: undefined };
      });
    }
    return owner;
  } catch (error) {
    release();
    throw error;
  }
}
