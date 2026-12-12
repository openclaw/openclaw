import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isPathInside } from "../../infra/path-guards.js";
import { withOpenClawStateLeaseAsync } from "../../state/openclaw-state-lease.js";
import { resolveSandboxHostPathViaExistingAncestorAsync } from "../sandbox/host-paths.js";
import { withWorktreeMutationLease, type WorktreeAllocationGuard } from "./allocation.js";
import { WorktreeRepositoryError } from "./errors.js";
import { readRegistryWorktrees } from "./registry-read.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import {
  readWorktreeSourceStorage,
  worktreeSourceAccessScope,
  worktreeSourcePathsOverlap,
} from "./source-paths.js";
import { WorktreeSourceCaptureRequiredError } from "./source-root.js";
import {
  findWorktreeSource,
  listWorktreeSources,
  readWorktreeSource,
  readWorktreeSourceAccesses,
  readWorktreeSourceExposures,
  recordWorktreeSourceExposure,
} from "./source-store.js";
import { readTrustedWorktreeTransport } from "./source-transport.js";
import type {
  ManagedWorktreeRecord,
  ManagedWorktreeSource,
  WorktreeSourceTransport,
  WorktreeWorkerAuthority,
} from "./types.js";

export { WorktreeSourceCaptureRequiredError } from "./source-root.js";

type SourceAccess = {
  source: ManagedWorktreeSource;
  guard: { signal: AbortSignal; commitGuard: () => void };
  databaseKey: string;
};
type SourceOperation = {
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  commitGuard?: () => void;
  workerAuthority?: WorktreeWorkerAuthority;
};
const activeSources = new AsyncLocalStorage<ReadonlyMap<string, SourceAccess>>();

function sourceKey(databaseKey: string, source: ManagedWorktreeSource): string {
  return JSON.stringify([databaseKey, source.id]);
}

export function admittedWorktreeSourcePath(source: ManagedWorktreeSource): string {
  const access = [...(activeSources.getStore()?.values() ?? [])].find(
    (entry) =>
      entry.source.id === source.id &&
      entry.source.storagePath === source.storagePath &&
      entry.source.commonDir === source.commonDir,
  );
  if (!access) {
    throw new WorktreeSourceCaptureRequiredError(
      "Managed Git storage requires its source owner. Retry from the owning session or project; existing files are preserved.",
    );
  }
  access.guard.commitGuard();
  return access.source.storagePath;
}

export function withWorktreeSourceTopology<T>(
  params: SourceOperation,
  run: (guard: WorktreeAllocationGuard) => Promise<T>,
): Promise<T> {
  return withWorktreeMutationLease({ ...params, id: "source-topology" }, run);
}

export async function assertWorktreeSourceUnexposed(
  env: NodeJS.ProcessEnv,
  paths: readonly string[],
): Promise<void> {
  const exposures = await readWorktreeSourceExposures(env);
  if (
    exposures.some((exposure) => paths.some((value) => worktreeSourcePathsOverlap(exposure, value)))
  ) {
    throw new WorktreeSourceCaptureRequiredError(
      "The repository was writable by a sandbox. Capture its source in the sandbox before using host Git; existing files are preserved.",
    );
  }
}

export async function withOwnedWorktreeSource<T>(
  params: SourceOperation & { source: ManagedWorktreeSource; newAdmission?: boolean },
  run: (access: SourceAccess) => Promise<T>,
): Promise<T> {
  const context = captureWorktreeRunEndContext(params.env);
  const databaseKey = context.admission.coordinationKey;
  const key = sourceKey(databaseKey, params.source);
  const inherited = params.newAdmission ? undefined : activeSources.getStore()?.get(key);
  if (inherited) {
    params.commitGuard?.();
    inherited.guard.commitGuard();
    return run(inherited);
  }
  return withOpenClawStateLeaseAsync(
    {
      scope: worktreeSourceAccessScope(params.source.id),
      key: randomUUID(),
      leaseMs: 60_000,
      waitMs: 0,
      heartbeat: "worker",
      signal: params.signal,
      operationLabel: "worktrees.source-access",
    },
    context,
    async (lease) => {
      const signal = params.signal ? AbortSignal.any([params.signal, lease.signal]) : lease.signal;
      const guard = {
        signal,
        commitGuard: () => {
          signal.throwIfAborted();
          lease.assertCurrent();
          context.admission.assertCurrent();
          params.commitGuard?.();
          params.workerAuthority?.assertCurrent?.();
        },
      };
      const source = await readWorktreeSource(params.env, params.source.id);
      guard.commitGuard();
      if (!source || source.exposedAt !== undefined) {
        throw new WorktreeSourceCaptureRequiredError(
          "The managed Git source needs sandbox capture. Retry from its owning session or project; existing files are preserved.",
        );
      }
      const storage = await readWorktreeSourceStorage(source.storagePath, guard.commitGuard);
      const exposures = await readWorktreeSourceExposures(params.env);
      guard.commitGuard();
      if (storage && !storage.configurationComplete) {
        throw new WorktreeRepositoryError(
          "Git configuration is unavailable. Restore valid Git configuration and retry; existing files are preserved.",
        );
      }
      if (
        !storage?.complete ||
        storage.commonDir !== source.commonDir ||
        exposures.some(
          (exposure) =>
            storage.dependencies.some((dependency) => isPathInside(exposure, dependency)) ||
            storage.objectRoots.some((root) => worktreeSourcePathsOverlap(exposure, root)),
        )
      ) {
        await recordWorktreeSourceExposure(
          params.env,
          [],
          [source.id],
          [{ id: source.id, transport: [] }],
          {
            ...params.workerAuthority,
            assertCurrent: guard.commitGuard,
          },
        );
        throw new WorktreeSourceCaptureRequiredError(
          "The managed Git source now depends on exposed or unavailable storage. Capture it through its owning session or project and retry; existing files are preserved.",
        );
      }
      const access = { source, guard, databaseKey };
      return activeSources.run(new Map([...(activeSources.getStore() ?? []), [key, access]]), () =>
        run(access),
      );
    },
  );
}

export async function withWorktreeSourceAtPath<T>(
  params: SourceOperation & { storagePath: string },
  run: (access: SourceAccess) => Promise<T>,
): Promise<T> {
  const source = await findWorktreeSource(params.env, params.storagePath);
  if (!source) {
    throw new WorktreeSourceCaptureRequiredError(
      "The Git source has no retained owner. Open its managed worktree or register its project and retry; existing files are preserved.",
    );
  }
  return withOwnedWorktreeSource({ ...params, source }, run);
}

export async function admitWritableWorktreeSourcePaths(
  params: SourceOperation & { paths: readonly string[] },
): Promise<void> {
  const paths = [
    ...new Set(await Promise.all(params.paths.map(resolveSandboxHostPathViaExistingAncestorAsync))),
  ];
  if (!paths.length) {
    return;
  }
  const affected = await withWorktreeSourceTopology(params, async (guard) => {
    const sources = await listWorktreeSources(params.env);
    const records = await readRegistryWorktrees(params.env);
    guard.commitGuard();
    const selectedSources: ManagedWorktreeSource[] = [];
    for (const source of sources) {
      if (
        paths.some(
          (value) =>
            worktreeSourcePathsOverlap(value, source.storagePath) ||
            worktreeSourcePathsOverlap(value, source.commonDir) ||
            records.some(
              (record) =>
                record.source?.id === source.id && worktreeSourcePathsOverlap(value, record.path),
            ),
        )
      ) {
        selectedSources.push(source);
        continue;
      }
      const storage = await readWorktreeSourceStorage(source.storagePath, guard.commitGuard);
      if (
        !storage?.complete ||
        paths.some(
          (exposure) =>
            storage.dependencies.some((dependency) => isPathInside(exposure, dependency)) ||
            storage.objectRoots.some((root) => worktreeSourcePathsOverlap(exposure, root)),
        )
      ) {
        selectedSources.push(source);
      }
    }
    const trustedTransports: Array<{ id: string; transport: WorktreeSourceTransport }> = [];
    for (const source of selectedSources) {
      if (source.exposedAt === undefined) {
        const transport = await withOwnedWorktreeSource(
          { ...params, source, commitGuard: guard.commitGuard, newAdmission: true },
          (access) =>
            readTrustedWorktreeTransport(access.source.storagePath, {
              signal: access.guard.signal,
              beforeRun: access.guard.commitGuard,
            }),
        ).catch(() => {
          guard.commitGuard();
          return [];
        });
        if (transport !== undefined) {
          trustedTransports.push({ id: source.id, transport });
        }
      }
    }
    await recordWorktreeSourceExposure(
      params.env,
      paths,
      selectedSources.map(({ id }) => id),
      trustedTransports,
      guard.workerAuthority,
    );
    return selectedSources;
  });
  if (
    [...(activeSources.getStore()?.values() ?? [])].some((access) =>
      affected.some((source) => source.id === access.source.id),
    )
  ) {
    throw new WorktreeSourceCaptureRequiredError(
      "The sandbox bind exposes Git storage used by this operation. Remove that writable bind or narrow it to the workspace, then retry; existing files are preserved.",
    );
  }
  await waitForWorktreeSourceAccesses({ ...params, sourceIds: affected.map(({ id }) => id) });
}

export async function withAvailableWorktreeSources<T>(
  params: SourceOperation & { records: readonly ManagedWorktreeRecord[] },
  run: (records: ManagedWorktreeRecord[]) => Promise<T>,
): Promise<T> {
  const sources = new Map(
    params.records.flatMap((record) =>
      record.source ? [[record.source.id, record.source] as const] : [],
    ),
  );
  const admitted = new Map<string, ManagedWorktreeSource>();
  const entries = [...sources.values()];
  const next = async (index: number): Promise<T> => {
    const source = entries[index];
    if (!source) {
      return run(
        params.records.flatMap((record) => {
          const current = record.source && admitted.get(record.source.id);
          return current ? [{ ...record, source: current }] : [];
        }),
      );
    }
    let entered = false;
    try {
      return await withOwnedWorktreeSource({ ...params, source }, async (access) => {
        entered = true;
        admitted.set(source.id, access.source);
        return next(index + 1);
      });
    } catch (error) {
      if (entered || !(error instanceof WorktreeSourceCaptureRequiredError)) {
        throw error;
      }
      return next(index + 1);
    }
  };
  return next(0);
}

export async function waitForWorktreeSourceAccesses(
  params: SourceOperation & { sourceIds: string[] },
): Promise<void> {
  const context = captureWorktreeRunEndContext(params.env);
  for (const access of await readWorktreeSourceAccesses(params.env, params.sourceIds)) {
    await withOpenClawStateLeaseAsync(
      {
        scope: access.scope,
        key: access.lease_key,
        leaseMs: 60_000,
        waitMs: 30 * 60_000,
        heartbeat: "worker",
        signal: params.signal,
        operationLabel: "worktrees.source-exposure-drain",
      },
      context,
      async (lease) => {
        lease.assertCurrent();
        params.commitGuard?.();
      },
    );
  }
}
