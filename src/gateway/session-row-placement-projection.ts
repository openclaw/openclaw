import { AsyncLocalStorage } from "node:async_hooks";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import {
  getSessionActorStorageBinding,
  captureSessionActorStorageOwner,
} from "../config/sessions/session-actor-storage-binding.js";
import { captureSessionTranscriptStorageEnvironment } from "../config/sessions/transcript-target-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getMainThreadTaskName, runWithMainThreadTask } from "../infra/main-thread-stall.js";
import {
  DEFAULT_WORKER_PENDING_BYTES,
  DEFAULT_WORKER_PENDING_TASKS,
} from "../infra/worker-task-capacity.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { getSessionRepositoryWorkspaceStore } from "../state/session-repository-workspaces.js";
import type {
  SessionRowPlacementFacts,
  SessionDeviceFilter,
} from "./session-row-placement-projection.types.js";
import {
  privateSessionRowReadKey,
  readPreparedSessionRows,
  type PreparedPrivateSessionRepository,
  type SessionRowReadView,
} from "./session-row-prepared-read.js";
import { withBoundIncognitoSessionRows } from "./session-row-projection-read.js";
import {
  createIncognitoSessionRow,
  isCurrentGeneration,
  type Row,
  type Lookup,
} from "./session-row-projection-record.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./worker-environments/device-provider-identity.js";
import { readWorkerPlacementIdentity } from "./worker-environments/placement-projector.js";
import type { WorkerSessionPlacementProjection } from "./worker-environments/placement-read-projection.types.js";
import type { WorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import { isWorkerEnvironmentAttachedTo } from "./worker-environments/placement-target.js";

function matchesSessionDevice(
  environmentId: string,
  execNode: string | undefined,
  facts?: SessionRowPlacementFacts,
) {
  const placement = facts?.placement;
  if (!placement || placement.state === "local") {
    const node = execNode?.trim();
    return environmentId === (node ? `node:${node}` : "gateway");
  }
  if (!placement.environmentId) {
    return environmentId === "unassigned";
  }
  if (environmentId === placement.environmentId) {
    return true;
  }
  const environment = facts.environment;
  if (environment?.providerId !== DEVICE_WORKER_PROVIDER_ID || !environmentId.startsWith("node:")) {
    return false;
  }
  const device = environmentId.slice(5);
  return (
    (placement.state === "active" &&
      environment.nodeDeviceId === device &&
      isWorkerEnvironmentAttachedTo(environment, placement)) ||
    readWorkerPlacementIdentity(placement, undefined, environment)?.profileId === `device:${device}`
  );
}

const MAX_CONCURRENT_PLACEMENT_READS = 2;
const MAX_COALESCED_PLACEMENT_IDS = 256;
const MAX_COALESCED_PLACEMENT_BYTES = 64 * 1024;
type PlacementReadKind = "resident" | "exact";
type PlacementReadBatch = {
  kind: PlacementReadKind;
  ids: Map<string, SessionRowPlacementFacts | undefined>;
  inputBytes: number;
  started: boolean;
  settled: boolean;
  readers: number;
  snapshot?: WorkerSessionPlacementProjection;
  completion: Deferred<WorkerSessionPlacementProjection>;
};

export function createSessionRowPlacementProjection(
  reader:
    | (Pick<WorkerSessionPlacementStore, "readProjection"> &
        Partial<Pick<WorkerSessionPlacementStore, "readPublishedProjection">>)
    | undefined,
  prepareReadFacts: () => Promise<void> | undefined,
  inputEnv: NodeJS.ProcessEnv = process.env,
) {
  const env = captureSessionTranscriptStorageEnvironment(inputEnv);
  const inOwnerContext = AsyncLocalStorage.snapshot();
  const resident = new Map<string, SessionRowPlacementFacts>();
  const registered = new Set<string>();
  const dirty = new Set<string>();
  let exact: ReadonlyMap<string, SessionRowPlacementFacts> | undefined;
  let disposed = false;
  const activeReads = new Set<PlacementReadBatch>();
  const queuedReads: PlacementReadBatch[] = [];
  const reads = new Set<PlacementReadBatch>();
  let retainedInputBytes = 0;
  const releaseRead = (read: PlacementReadBatch) => {
    if (read.settled && read.readers === 0 && reads.delete(read)) {
      retainedInputBytes -= read.inputBytes;
    }
  };
  function dispatchQueuedReads() {
    while (queuedReads.length && activeReads.size < MAX_CONCURRENT_PLACEMENT_READS) {
      const batch = queuedReads.shift()!;
      batch.started = true;
      activeReads.add(batch);
      void runRead(batch);
    }
  }
  async function runRead(batch: PlacementReadBatch) {
    try {
      if (disposed || !reader) {
        throw new Error("Session row projection is no longer active");
      }
      batch.snapshot = await inOwnerContext(() => reader.readProjection([...batch.ids.keys()]));
      batch.completion.resolve(batch.snapshot);
    } catch (error) {
      batch.completion.reject(error);
    } finally {
      batch.settled = true;
      activeReads.delete(batch);
      releaseRead(batch);
      dispatchQueuedReads();
    }
  }
  const acquireRead = (ids: readonly string[], kind: PlacementReadKind) => {
    if (disposed) {
      throw new Error("Session row projection is no longer active");
    }
    const covers = (batch: PlacementReadBatch) =>
      batch.kind === kind && ids.every((id) => batch.ids.has(id));
    let read = [...activeReads].find(covers) ?? queuedReads.find(covers);
    let addedBytes = 0;
    if (!read) {
      const tail = queuedReads.at(-1);
      if (tail?.kind === kind && ids.length <= MAX_COALESCED_PLACEMENT_IDS) {
        let count = tail.ids.size;
        for (const id of ids) {
          if (!tail.ids.has(id)) {
            count++;
            addedBytes += 6 * id.length + 3;
          }
        }
        if (
          count <= MAX_COALESCED_PLACEMENT_IDS &&
          tail.inputBytes + addedBytes <= MAX_COALESCED_PLACEMENT_BYTES
        ) {
          read = tail;
        }
      }
    }
    if (!read) {
      if (reads.size >= DEFAULT_WORKER_PENDING_TASKS) {
        throw new WorkerTaskError("Placement read capacity reached", "overloaded");
      }
      addedBytes = 2;
      for (const id of ids) {
        addedBytes += 6 * id.length + 3;
        if (retainedInputBytes + addedBytes > DEFAULT_WORKER_PENDING_BYTES) {
          throw new WorkerTaskError("Placement read capacity reached", "overloaded");
        }
      }
    }
    if (retainedInputBytes + addedBytes > DEFAULT_WORKER_PENDING_BYTES) {
      throw new WorkerTaskError("Placement read capacity reached", "overloaded");
    }
    if (!read) {
      const batch: PlacementReadBatch = {
        kind,
        ids: new Map(),
        inputBytes: 0,
        started: false,
        settled: false,
        readers: 0,
        completion: createDeferredCore<WorkerSessionPlacementProjection>(),
      };
      read = batch;
      queuedReads.push(batch);
      reads.add(batch);
      queueMicrotask(dispatchQueuedReads);
    }
    if (!read.started) {
      for (const id of ids) {
        read.ids.set(id, undefined);
      }
      read.inputBytes += addedBytes;
      retainedInputBytes += addedBytes;
    }
    read.readers++;
    return {
      ids: read.ids,
      result: read.completion.promise,
      release() {
        read.readers--;
        releaseRead(read);
      },
    };
  };
  const select = (
    snapshot: WorkerSessionPlacementProjection,
    id: string,
  ): SessionRowPlacementFacts => {
    const placement = snapshot.placements.get(id);
    return {
      placement,
      move: snapshot.moves.get(id),
      environment: placement?.environmentId
        ? snapshot.environments.get(placement.environmentId)
        : undefined,
      workspaceResultReconciling: snapshot.workspaceResultReconcilingSessionIds.has(id),
      workspaceRecoveryPending: snapshot.workspaceRecoveryPendingSessionIds.has(id),
    };
  };
  const missing = (ids: readonly string[]) =>
    reader ? [...new Set(ids)].filter((id) => !resident.has(id)) : [];
  const invalidateResidentPlacements = () => {
    resident.clear();
    for (const id of registered) {
      dirty.add(id);
    }
  };
  const owner = {
    async withDeviceFilter<T>(
      environmentId: string,
      consume: (filter: SessionDeviceFilter) => Promise<T>,
    ): Promise<T> {
      const pending = new Set<string>();
      const held: ReturnType<typeof acquireRead>[] = [];
      const retry = new Error("Session device facts require preparation");
      const filter: SessionDeviceFilter = {
        matches({ sessionId, execNode }) {
          const facts =
            resident.get(sessionId) ??
            held.find((read) => read.ids.has(sessionId))?.ids.get(sessionId);
          if (reader && !facts) {
            pending.add(sessionId);
            return false;
          }
          return matchesSessionDevice(environmentId, execNode, facts);
        },
        assertReady() {
          if (pending.size) {
            throw retry;
          }
        },
      };
      try {
        for (;;) {
          try {
            return await consume(filter);
          } catch (error) {
            if (error !== retry) {
              throw error;
            }
            getAsyncWorkSignal()?.throwIfAborted();
            const read = acquireRead([...pending], "exact");
            held.push(read);
            const snapshot = await read.result;
            for (const id of pending) {
              if (read.ids.has(id) && !read.ids.get(id)) {
                read.ids.set(id, select(snapshot, id));
              }
            }
            pending.clear();
          }
        }
      } finally {
        for (const read of held) {
          read.release();
        }
      }
    },
    getProjectionFacts: (id: string) => resident.get(id) ?? exact?.get(id),
    isPrepared: (id: string) => !reader || exact?.has(id) === true || resident.has(id),
    get needsPreparation() {
      return (
        !disposed &&
        (dirty.size > 0 || [...reads].some((read) => read.kind === "resident" && !read.settled))
      );
    },
    register(id: string) {
      if (!reader || registered.has(id)) {
        return;
      }
      registered.add(id);
      let prepared = resident.get(id) ?? exact?.get(id);
      if (!prepared) {
        for (const read of reads) {
          if (read.snapshot && read.ids.has(id)) {
            prepared = read.ids.get(id) ?? select(read.snapshot, id);
            break;
          }
        }
      }
      if (prepared) {
        resident.set(id, prepared);
      } else {
        dirty.add(id);
      }
    },
    forget(id: string) {
      registered.delete(id);
      dirty.delete(id);
      resident.delete(id);
    },
    publish(id: string, change: SessionRowChange): boolean {
      const published = reader?.readPublishedProjection?.(change);
      if (!published) {
        return false;
      }
      const placementId = id.trim();
      if (!published.placements.has(placementId)) {
        return false;
      }
      const facts = select(published, placementId);
      for (const read of reads) {
        if (read.started && read.ids.has(id)) {
          read.ids.set(id, facts);
        }
      }
      if (!registered.has(id)) {
        return false;
      }
      resident.set(id, facts);
      dirty.delete(id);
      return true;
    },
    invalidate(id?: string) {
      for (const read of reads) {
        if (read.started) {
          if (id) {
            read.ids.delete(id);
          } else {
            read.ids.clear();
          }
        }
      }
      if (id) {
        resident.delete(id);
        if (registered.has(id)) {
          dirty.add(id);
        }
      } else {
        invalidateResidentPlacements();
      }
    },
    invalidateChange(change: SessionRowChange) {
      if (!("all" in change)) {
        return;
      }
      if (change.scope === "stores") {
        invalidateResidentPlacements();
      } else if (change.scope === "worker-placements" || change.scope === "worker-environments") {
        owner.invalidate();
      }
    },
    update(row: Row, previous: Row | undefined, related: (id: string) => Row[]) {
      if (row.entry && (row.entry.archivedAt === undefined || row.materialized)) {
        owner.register(row.entry.sessionId);
      } else if (
        row.entry &&
        registered.has(row.entry.sessionId) &&
        !related(row.entry.sessionId).some(
          (other) => other.entry && (other.entry.archivedAt === undefined || other.materialized),
        )
      ) {
        owner.forget(row.entry.sessionId);
      }
      if (
        previous?.entry &&
        previous.entry.sessionId !== row.entry?.sessionId &&
        related(previous.entry.sessionId).length === 0
      ) {
        owner.forget(previous.entry.sessionId);
      }
    },
    async withPreparedRows<T>(
      projection: SessionRowReadView & {
        isCurrent(row: Row): boolean;
        getPolicyConfig(): OpenClawConfig;
      },
      isActive: () => boolean,
      lookup: (query: Lookup) => Row | undefined,
      queries: (config: OpenClawConfig) => readonly Lookup[],
      prepareRows: (
        queries: readonly Lookup[],
        rows: readonly (Row | undefined)[],
      ) => Promise<void> | undefined,
      consume: (read: SessionRowReadView, queries: readonly Lookup[]) => T,
      prepareSelection?: () => Promise<void> | undefined,
      metadataOnly = false,
    ): Promise<T> {
      const task = getMainThreadTaskName() ?? "gateway";
      const signal = getAsyncWorkSignal();
      const memory = getSessionActorStorageBinding({});
      const assertActive = () => {
        signal?.throwIfAborted();
        if (disposed || !isActive()) {
          throw new Error("Session row projection is no longer active");
        }
      };
      const prepareFacts = () => prepareReadFacts() ?? prepareSelection?.();
      let preparedQueries: readonly Lookup[] = [];
      let selectedRows: (Row | undefined)[] = [];
      let hasPrivateQueries = false;
      let selectedIds: readonly string[] = [];
      const privateRepositories = new Map<string, PreparedPrivateSessionRepository>();
      let privateSelections: Array<{ key: string; row: Row; workspaceId: string }> = [];
      let selectedConfig: OpenClawConfig | undefined;
      const selectRows = () => {
        const cfg = projection.state.cfg;
        if (selectedConfig !== cfg) {
          privateRepositories.clear();
          selectedConfig = cfg;
        }
        privateSelections = [];
        preparedQueries = queries(cfg);
        selectedRows = [];
        hasPrivateQueries = false;
        const ids: string[] = [];
        for (const query of preparedQueries) {
          const key =
            prepareSelection || metadataOnly ? undefined : privateSessionRowReadKey(cfg, query);
          hasPrivateQueries ||= key !== undefined;
          const privateMemory = key
            ? captureSessionActorStorageOwner(
                { ...query, sessionKey: query.key, sessionActor: memory, env },
                { assertCurrent: assertActive, authorize: assertActive },
              )
            : undefined;
          const snapshot = privateMemory?.owner?.readSession(query.key, privateMemory.authority);
          const assertSessionCurrent = privateMemory?.owner?.captureSessionReadGuard(query.key);
          const row = privateMemory
            ? snapshot?.entry &&
              createIncognitoSessionRow({
                cfg,
                key: query.key,
                agentId: query.agentId,
                storePath: privateMemory.path,
                entry: snapshot.entry,
                membership: new Set(snapshot.members.map((member) => member.identityId)),
                source: {
                  identity: snapshot.version.epoch,
                  assertCurrent() {
                    assertActive();
                    assertSessionCurrent?.();
                    privateMemory.authority.assertCurrent();
                  },
                },
              })
            : inOwnerContext(lookup, query);
          selectedRows.push(row);
          if (key && row?.entry?.repositoryWorkspaceId) {
            privateSelections.push({ key, row, workspaceId: row.entry.repositoryWorkspaceId });
          }
          if (!metadataOnly && row?.entry) {
            ids.push(row.entry.sessionId);
          }
        }
        selectedIds = ids;
        if (privateRepositories.size) {
          const selectedPrivateKeys = new Set(privateSelections.map(({ key }) => key));
          for (const key of privateRepositories.keys()) {
            if (!selectedPrivateKeys.has(key)) {
              privateRepositories.delete(key);
            }
          }
        }
      };
      const prepareSelectedRows = () => {
        let pending = inOwnerContext(() => prepareRows(preparedQueries, selectedRows));
        if (pending) {
          return pending;
        }
        for (const { key, row, workspaceId } of privateSelections) {
          const existing = privateRepositories.get(key);
          if (existing?.workspaceId === workspaceId && isCurrentGeneration(existing.row, row)) {
            continue;
          }
          const cfg = selectedConfig;
          pending = inOwnerContext(async () => {
            const repository = await getSessionRepositoryWorkspaceStore().prepare(workspaceId);
            assertActive();
            if (projection.state.cfg === cfg) {
              privateRepositories.set(key, { row, workspaceId, repository });
            }
          });
          break;
        }
        return pending;
      };
      const stalePrivatePreparation = Symbol("stale-private-row-preparation");
      const consumeRows = (placement?: ReadonlyMap<string, SessionRowPlacementFacts>) => {
        const cfg = projection.state.cfg;
        const consumePrepared = (
          privateRows?: ReadonlyMap<string, Row | undefined>,
        ): ReturnType<typeof readPreparedSessionRows<T>> | typeof stalePrivatePreparation =>
          runWithMainThreadTask(
            task,
            () => {
              assertActive();
              const privateIds = privateRows
                ? [...privateRows.values()].flatMap((row) =>
                    row?.entry ? [row.entry.sessionId] : [],
                  )
                : [];
              if (
                projection.state.cfg !== cfg ||
                missing(privateIds).some((id) => !placement?.has(id))
              ) {
                return stalePrivatePreparation;
              }
              const previous = exact;
              if (placement) {
                exact = placement;
              }
              try {
                return readPreparedSessionRows(
                  projection,
                  isActive,
                  () => (hasPrivateQueries ? preparedQueries : []),
                  (read) => consume(read, preparedQueries),
                  privateRepositories,
                  privateRows,
                );
              } finally {
                exact = previous;
              }
            },
            "session-rows:consume",
          );
        return hasPrivateQueries
          ? withBoundIncognitoSessionRows(cfg, preparedQueries, consumePrepared, env)
          : consumePrepared();
      };
      const prepare = () => {
        const pending = prepareFacts();
        if (pending) {
          return pending;
        }
        runWithMainThreadTask(task, selectRows, "session-rows:select");
        return runWithMainThreadTask(task, prepareSelectedRows, "session-rows:prepare");
      };
      const assertPublicationCurrent = () => {
        if (!hasPrivateQueries) {
          return;
        }
        assertActive();
        if (projection.state.cfg !== selectedConfig) {
          throw new Error("Session row facts changed during cleanup");
        }
      };
      while (true) {
        assertActive();
        for (let pending = prepareFacts(); pending; pending = prepareFacts()) {
          await pending;
          assertActive();
        }
        runWithMainThreadTask(task, selectRows, "session-rows:select");
        const requested = missing(selectedIds);
        if (!reader || requested.length === 0) {
          const pending = runWithMainThreadTask(task, prepareSelectedRows, "session-rows:prepare");
          if (pending) {
            await pending;
            continue;
          }
          const result = await consumeRows();
          if (result === stalePrivatePreparation) {
            continue;
          }
          assertPublicationCurrent();
          return result;
        }
        const read = acquireRead(requested, "exact");
        try {
          const snapshot = prepareSelection
            ? (
                await Promise.all([
                  read.result,
                  (async () =>
                    runWithMainThreadTask(task, prepareSelectedRows, "session-rows:prepare"))(),
                ])
              )[0]
            : await read.result;
          assertActive();
          for (let pending = prepare(); pending; pending = prepare()) {
            await pending;
            assertActive();
          }
          const prepared = new Map(
            requested
              .filter((id) => read.ids.has(id))
              .map((id) => [id, resident.get(id) ?? read.ids.get(id) ?? select(snapshot, id)]),
          );
          if (selectedIds.some((id) => !resident.has(id) && !prepared.has(id))) {
            continue;
          }
          for (const [id, facts] of prepared) {
            if (registered.has(id)) {
              resident.set(id, facts);
              dirty.delete(id);
            }
          }
          const result = await consumeRows(prepared);
          if (result === stalePrivatePreparation) {
            continue;
          }
          assertPublicationCurrent();
          return result;
        } finally {
          read.release();
        }
      }
    },
    async prepare() {
      const requested = [...dirty];
      if (disposed || !reader || requested.length === 0) {
        return;
      }
      const read = acquireRead(requested, "resident");
      try {
        for (const id of requested) {
          dirty.delete(id);
        }
        const snapshot = await read.result;
        if (disposed) {
          return;
        }
        for (const id of requested) {
          if (read.ids.has(id) && registered.has(id) && !dirty.has(id)) {
            resident.set(id, resident.get(id) ?? read.ids.get(id) ?? select(snapshot, id));
          }
        }
      } catch (error) {
        for (const id of requested) {
          if (registered.has(id)) {
            dirty.add(id);
          }
        }
        throw error;
      } finally {
        read.release();
      }
    },
    dispose() {
      disposed = true;
      for (const read of queuedReads) {
        read.settled = true;
        read.completion.reject(new Error("Session row projection is no longer active"));
        releaseRead(read);
      }
      queuedReads.length = 0;
      resident.clear();
      registered.clear();
      dirty.clear();
    },
  };
  return owner;
}
