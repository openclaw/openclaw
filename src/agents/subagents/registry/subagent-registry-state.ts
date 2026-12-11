import {
  emitSessionLifecycleEvent,
  type SessionLifecycleEvent,
} from "../../../sessions/session-lifecycle-events.js";
import { getAsyncWorkSignal } from "../../../shared/async-work-scope.js";
import { executeExistingOpenClawStateRead } from "../../../state/openclaw-state-db-readonly.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import {
  matchesSubagentChildSessionOwner,
  resolveRecordedRequester,
} from "./subagent-child-owner-match.js";
import {
  isDeliveryTerminalForRequesterSettle,
  projectSubagentRunForMaintenance,
  projectSubagentRunForSessionList,
  shouldPreserveSubagentForMaintenance,
} from "./subagent-delivery-state.js";
import {
  getSubagentChildSessionCandidates,
  restoreSubagentRunPayload,
  subagentRuns,
} from "./subagent-registry-memory.js";
import { publishSubagentRunChanges } from "./subagent-registry-publication.js";
import { resolveControllerSessionKey } from "./subagent-registry-read-topology.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import {
  assertSubagentReadContext,
  readFullSubagentRuns,
  shouldReadPersistedSubagentRuns,
} from "./subagent-registry.store.read.js";
import type { SubagentRunMaintenanceRecord, SubagentRunRecord } from "./subagent-registry.types.js";
import { latestSubagentRun, recordLatestSubagentRun } from "./subagent-run-generation.js";
import { hasSubagentRunEnded, isRetainedUnendedSubagentRun } from "./subagent-run-liveness.js";
import { isSubagentRunPayloadEvicted } from "./subagent-run-payload-facts.js";
import { collectSubagentSessionReadKeys } from "./subagent-session-read-scope.js";

// Notification facts advance only with acknowledged row publications.
const committedSwarmNotifications = new Map<
  string,
  { event: SessionLifecycleEvent; signature: string }
>();

function swarmNotification(
  entry: SubagentRunRecord | undefined,
): { event: SessionLifecycleEvent; signature: string } | undefined {
  if (
    !entry?.collect ||
    !entry.swarmRequesterSessionKey ||
    !entry.requesterAgentId ||
    !entry.groupId
  ) {
    return undefined;
  }
  return {
    event: {
      sessionKey: entry.swarmRequesterSessionKey,
      agentId: entry.requesterAgentId,
      reason: "swarm",
      scope: "runtime",
    },
    // Compare the summary's raw inputs, never child results, labels or error text.
    signature: JSON.stringify([
      entry.swarmRequesterSessionKey,
      entry.requesterAgentId,
      entry.groupId,
      entry.createdAt,
      entry.childSessionKey,
      entry.execution.status,
      entry.collectorCompletion?.status,
    ]),
  };
}

function updateCommittedSwarmNotifications(
  runs: Map<string, SubagentRunRecord>,
  changedRunIds: readonly string[] | undefined,
): SessionLifecycleEvent[] {
  const events = new Map<string, SessionLifecycleEvent>();
  const ids = changedRunIds ?? new Set([...committedSwarmNotifications.keys(), ...runs.keys()]);
  for (const runId of ids) {
    const previous = committedSwarmNotifications.get(runId);
    const next = swarmNotification(runs.get(runId));
    if (previous?.signature === next?.signature) {
      continue;
    }
    if (next) {
      committedSwarmNotifications.set(runId, next);
    } else {
      committedSwarmNotifications.delete(runId);
    }
    for (const notification of [previous, next]) {
      if (notification) {
        const event = notification.event;
        events.set(JSON.stringify([event.sessionKey, event.agentId]), event);
      }
    }
  }
  return [...events.values()];
}

/** Publishes registry rows already committed by a cross-owner shared-state transaction. */
export function publishSubagentRunsAfterAtomicStore(
  runs: Map<string, SubagentRunRecord>,
  changedRunIds: readonly string[] | undefined,
  previous?: ReadonlyMap<string, SubagentRunRecord | undefined>,
): () => void {
  subagentRuns.settleCompletionAuthorities(runs, changedRunIds);
  const keys = changedRunIds?.flatMap((runId) =>
    [previous?.get(runId), runs.get(runId)].flatMap((run) => [
      run?.childSessionKey,
      run?.requesterSessionKey,
      run?.controllerSessionKey,
      run?.swarmRequesterSessionKey,
    ]),
  );
  const events = updateCommittedSwarmNotifications(runs, changedRunIds);
  return () => {
    publishSubagentRunChanges(keys, changedRunIds, "persistence");
    events.forEach(emitSessionLifecycleEvent);
  };
}

/** Hydration establishes a notification baseline before synchronous ownership observers run. */
export function rememberRestoredSubagentRunNotification(entry: SubagentRunRecord): void {
  const notification = swarmNotification(entry);
  if (notification) {
    committedSwarmNotifications.set(entry.runId, notification);
  } else {
    committedSwarmNotifications.delete(entry.runId);
  }
}

let registry:
  | { restore: () => Promise<void>; restored: () => boolean; reset: () => void }
  | undefined;

export function clearSubagentRunsReadCacheForTest(): void {
  committedSwarmNotifications.clear();
  registry?.reset();
}

/** The registry owner installs its restore; readers outside the Gateway restore on demand. */
export function bindSubagentRegistryRestore(owner: NonNullable<typeof registry>): void {
  registry = owner;
}

/** Every committed row is resident once the registry has restored. */
export async function prepareSubagentSessionListReadCache(): Promise<void> {
  if (shouldReadPersistedSubagentRuns()) {
    if (!registry) {
      await import("./subagent-registry.js");
    }
    await registry?.restore();
  }
  getAsyncWorkSignal()?.throwIfAborted();
}

export async function prepareOptionalSubagentSessionListReadCache(): Promise<boolean> {
  try {
    await prepareSubagentSessionListReadCache();
    return true;
  } catch {
    return false;
  }
}

/** Registration selects among resident generations once every committed row is resident. */
export async function prepareSubagentRegistrationRows(
  childSessionKey: string,
  selectedRunIds: readonly string[],
): Promise<() => ReadonlyMap<string, SubagentRunRecord>> {
  await prepareSubagentSessionListReadCache();
  return () =>
    new Map(
      [
        ...getSubagentChildSessionCandidates(childSessionKey),
        ...selectedRunIds.flatMap((runId) => subagentRuns.get(runId) ?? []),
      ].map((entry) => [entry.runId, entry]),
    );
}

export function getSubagentSessionListReadSnapshotIdentity(): object | undefined {
  return !shouldReadPersistedSubagentRuns() || registry?.restored() ? subagentRuns : undefined;
}

export type SubagentSessionListReadView = {
  snapshotIdentity(this: void): object | undefined;
  runs(this: void, runIds?: ReadonlySet<string>): Map<string, SubagentRunReadRecord>;
  prepare(this: void): Promise<void>;
};

export function createSubagentSessionListReadView(): SubagentSessionListReadView {
  return {
    snapshotIdentity: getSubagentSessionListReadSnapshotIdentity,
    runs: (runIds) =>
      projectRuns(
        runIds
          ? [...runIds].flatMap((runId) => subagentRuns.get(runId) ?? [])
          : subagentRuns.values(),
      ),
    prepare: prepareSubagentSessionListReadCache,
  };
}

/** Maintenance protects resident unfinished work plus durable rows another process owns. */
export async function prepareSubagentMaintenanceRunsSnapshotForRead(
  inMemoryRuns: Map<string, SubagentRunRecord>,
  options?: { live?: true },
) {
  const context = shouldReadPersistedSubagentRuns()
    ? captureOpenClawStateWorkerContext()
    : undefined;
  const reply =
    context &&
    (await executeExistingOpenClawStateRead(
      { path: context.admission.databasePath, env: context.environment },
      { type: "subagents.runs", scope: { kind: "maintenance" } },
      { context, current: true, live: options?.live },
    ));
  if (reply && reply.projection !== "maintenance") {
    throw new Error("Unexpected subagent maintenance read result");
  }
  const persisted = reply?.runs ?? new Map<string, SubagentRunMaintenanceRecord>();
  return {
    *capture(): Iterable<SubagentRunMaintenanceRecord> {
      getAsyncWorkSignal()?.throwIfAborted();
      for (const entry of persisted.values()) {
        if (!inMemoryRuns.has(entry.runId) && shouldPreserveSubagentForMaintenance(entry)) {
          yield entry;
        }
      }
      for (const entry of inMemoryRuns.values()) {
        if (shouldPreserveSubagentForMaintenance(entry)) {
          yield projectSubagentRunForMaintenance(entry);
        }
      }
    },
  };
}

function projectRuns(rows: Iterable<SubagentRunRecord>): Map<string, SubagentRunReadRecord> {
  return new Map(Array.from(rows, (entry) => [entry.runId, projectSubagentRunForSessionList(entry)]));
}

function selectRows(
  runs: ReadonlyMap<string, SubagentRunRecord>,
  matches: (entry: SubagentRunRecord) => boolean,
): Map<string, SubagentRunRecord> {
  const selected = new Map<string, SubagentRunRecord>();
  for (const [runId, entry] of runs) {
    if (matches(entry)) {
      selected.set(runId, entry);
    }
  }
  return selected;
}

/** Owner sessions plus, when asked, every descendant reached through recorded child edges. */
function collectOwnedRows(
  runs: ReadonlyMap<string, SubagentRunRecord>,
  sessionKeys: readonly string[],
  descendants: boolean,
): Map<string, SubagentRunRecord> {
  const owners = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
  const children = new Set<string>(descendants ? owners : []);
  for (const owner of owners) {
    for (const entry of runs.values()) {
      const child = entry.childSessionKey.trim();
      if (
        child &&
        (entry.requesterSessionKey.trim() === owner ||
          entry.controllerSessionKey?.trim() === owner)
      ) {
        children.add(child);
        if (descendants) {
          owners.add(child);
        }
      }
    }
  }
  return selectRows(
    runs,
    (entry) =>
      owners.has(entry.requesterSessionKey.trim()) ||
      Boolean(entry.controllerSessionKey && owners.has(entry.controllerSessionKey.trim())) ||
      children.has(entry.childSessionKey.trim()),
  );
}

/** Hydrate retained payloads of the selected rows through one worker read. */
async function withPayloads(
  rows: Map<string, SubagentRunRecord>,
  context?: OpenClawStateWorkerContext,
): Promise<Map<string, SubagentRunRecord>> {
  const evicted = [...rows.values()].filter(isSubagentRunPayloadEvicted);
  if (!evicted.length) {
    return rows;
  }
  const payloads = await readFullSubagentRuns(
    context ?? captureOpenClawStateWorkerContext(),
    { kind: "ids", runIds: evicted.map((entry) => entry.runId) },
    { current: true },
  );
  if (context) {
    assertSubagentReadContext(context);
  } else {
    getAsyncWorkSignal()?.throwIfAborted();
  }
  for (const resident of evicted) {
    const current = subagentRuns.get(resident.runId);
    const payload = payloads.get(resident.runId);
    if (current === resident && payload) {
      rows.set(resident.runId, restoreSubagentRunPayload(resident, payload));
    } else if (current) {
      rows.set(resident.runId, current);
    } else {
      rows.delete(resident.runId);
    }
  }
  return rows;
}

export function getSubagentRunsSnapshotForRead(
  inMemoryRuns: Map<string, SubagentRunRecord>,
): Map<string, SubagentRunRecord> {
  return new Map(inMemoryRuns);
}

export function getSubagentSessionListRunsSnapshotForRead(
  inMemoryRuns: Map<string, SubagentRunRecord>,
  controllerSessionKeys?: readonly string[],
): Map<string, SubagentRunReadRecord> {
  if (!controllerSessionKeys) {
    return projectRuns(inMemoryRuns.values());
  }
  const keys = new Set(controllerSessionKeys.map((key) => key.trim()).filter(Boolean));
  return projectRuns(
    [...inMemoryRuns.values()].filter((entry) => keys.has(resolveControllerSessionKey(entry))),
  );
}

/** All generations of exact children. */
export function getSubagentSessionListRunsSnapshotForChildSessions(
  childSessionKeys: readonly string[],
): Map<string, SubagentRunReadRecord> {
  const keys = new Set(childSessionKeys.map((key) => key.trim()).filter(Boolean));
  return projectRuns(
    [...subagentRuns.values()].filter((entry) => keys.has(entry.childSessionKey.trim())),
  );
}

/** Rows owned by one controller or requester, without descendants. */
export function getSubagentControlRunsSnapshotForRead(
  sessionKey: string,
): Map<string, SubagentRunReadRecord> {
  return projectRuns(collectOwnedRows(subagentRuns, [sessionKey], false).values());
}

/** Exact sessions and their complete requester trees. */
export function getSubagentSessionListRunsSnapshotForSessions(
  inMemoryRuns: Map<string, SubagentRunRecord>,
  sessionKeys: readonly string[],
): Map<string, SubagentRunReadRecord> {
  const owners = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
  const children = new Set(owners);
  for (const requester of children) {
    for (const entry of inMemoryRuns.values()) {
      if (entry.requesterSessionKey === requester && entry.childSessionKey.trim()) {
        children.add(entry.childSessionKey.trim());
      }
    }
  }
  return projectRuns(
    [...inMemoryRuns.values()].filter((entry) => children.has(entry.childSessionKey.trim())),
  );
}

export type SubagentRunReadSelection = {
  runIds: readonly string[];
  sessionKeys: readonly string[];
};

export type SubagentRunReadScope =
  | { runIds: ReadonlySet<string> }
  | { childSessionKeys: readonly string[] }
  | { sessionKeys: readonly string[]; descendants: boolean }
  | "all";

function scopeRows(
  runs: ReadonlyMap<string, SubagentRunRecord>,
  scope: SubagentRunReadScope,
): Map<string, SubagentRunRecord> {
  if (scope === "all") {
    return new Map(runs);
  }
  if ("runIds" in scope) {
    return selectRows(
      runs,
      (entry) =>
        scope.runIds.has(entry.runId) ||
        Boolean(entry.swarmRunId && scope.runIds.has(entry.swarmRunId)),
    );
  }
  if ("childSessionKeys" in scope) {
    const keys = new Set(scope.childSessionKeys.map((key) => key.trim()).filter(Boolean));
    return selectRows(runs, (entry) => keys.has(entry.childSessionKey.trim()));
  }
  return collectOwnedRows(runs, scope.sessionKeys, scope.descendants);
}

function selectionRows(
  rows: ReadonlyMap<string, SubagentRunRecord>,
  selection: SubagentRunReadSelection,
): Map<string, SubagentRunRecord> {
  const runIds = new Set(selection.runIds);
  const sessionKeys = new Set(selection.sessionKeys);
  return selectRows(
    rows,
    (entry) =>
      runIds.has(entry.runId) ||
      sessionKeys.has(entry.requesterSessionKey.trim()) ||
      Boolean(entry.controllerSessionKey && sessionKeys.has(entry.controllerSessionKey.trim())),
  );
}

/** Restored history yields to durable rows another writer committed; live-owned rows stay resident. */
async function withDurableSessionRows(
  inMemoryRuns: Map<string, SubagentRunRecord>,
  sessionKeys: readonly string[],
  descendants: boolean,
  context = captureOpenClawStateWorkerContext(),
): Promise<Map<string, SubagentRunRecord>> {
  const keys = [...new Set(sessionKeys.map((key) => key.trim()).filter(Boolean))];
  if (!keys.length || !shouldReadPersistedSubagentRuns()) {
    return new Map(inMemoryRuns);
  }
  const before = new Map(inMemoryRuns);
  const durable = new Map<string, SubagentRunRecord>();
  const scopes = descendants
    ? [
        {
          kind: "descendants" as const,
          sessionKeys: keys,
          liveTopology: Array.from(inMemoryRuns.values(), (entry) => ({
            childSessionKey: entry.childSessionKey,
            requesterSessionKey: entry.requesterSessionKey,
          })),
        },
      ]
    : keys.map((sessionKey) => ({ kind: "session" as const, sessionKey }));
  for (const scope of scopes) {
    for (const [runId, entry] of await readFullSubagentRuns(context, scope, { current: true })) {
      durable.set(runId, entry);
    }
  }
  assertSubagentReadContext(context);
  const merged = new Map(inMemoryRuns);
  const history = (entry: SubagentRunRecord) =>
    inMemoryRuns !== subagentRuns || subagentRuns.isCompletionAuthorityRetired(entry);
  const selected = descendants
    ? collectSubagentSessionReadKeys(
        keys,
        durable.values(),
        [...inMemoryRuns.values()].filter((entry) => !history(entry)),
      )
    : undefined;
  for (const [runId, entry] of inMemoryRuns) {
    const inScope = selected
      ? selected.has(entry.childSessionKey.trim())
      : keys.includes(entry.requesterSessionKey) ||
        keys.includes(entry.controllerSessionKey?.trim() ?? "");
    if (inScope && !durable.has(runId) && history(entry) && before.get(runId) === entry) {
      merged.delete(runId);
    }
  }
  for (const [runId, entry] of durable) {
    const resident = inMemoryRuns.get(runId);
    const changedDuringRead = resident !== before.get(runId);
    if (!changedDuringRead && (!resident || history(resident))) {
      merged.set(runId, entry);
    }
  }
  return merged;
}

/** Select from resident rows, hydrate the selected payloads, then consume synchronously. */
export async function withSubagentRunReadSnapshot<S extends SubagentRunReadSelection, T>(
  inMemoryRuns: Map<string, SubagentRunRecord>,
  select: (snapshot: Map<string, SubagentRunReadRecord>) => S,
  consume: (selection: S, runs: ReadonlyMap<string, SubagentRunRecord>) => T,
  readScope: SubagentRunReadScope,
): Promise<T> {
  await prepareSubagentSessionListReadCache();
  const source =
    readScope !== "all" && "sessionKeys" in readScope
      ? await withDurableSessionRows(inMemoryRuns, readScope.sessionKeys, readScope.descendants)
      : inMemoryRuns;
  const selection = select(projectRuns(scopeRows(source, readScope).values()));
  const rows = await withPayloads(selectionRows(source, selection));
  return consume(selection, rows);
}

export type PreparedSubagentRunsRead = {
  consume<T>(
    consume: (runs: ReadonlyMap<string, SubagentRunRecord>) => T,
  ): { ready: true; value: T } | { ready: false };
};

function preparedRead(rows: Map<string, SubagentRunRecord>): PreparedSubagentRunsRead {
  return {
    consume(consume) {
      getAsyncWorkSignal()?.throwIfAborted();
      return { ready: true, value: consume(rows) };
    },
  };
}

/** Descendants of the given sessions, with retained payloads, for cron deletion. */
export async function prepareSubagentRunsSnapshotForSessions(
  inMemoryRuns: Map<string, SubagentRunRecord>,
  sessionKeys: readonly string[],
  context?: OpenClawStateWorkerContext,
): Promise<PreparedSubagentRunsRead> {
  await prepareSubagentSessionListReadCache();
  const source = await withDurableSessionRows(inMemoryRuns, sessionKeys, true, context);
  const owners = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
  for (const owner of owners) {
    for (const entry of source.values()) {
      if (entry.requesterSessionKey === owner && entry.childSessionKey.trim()) {
        owners.add(entry.childSessionKey.trim());
      }
    }
  }
  return preparedRead(
    await withPayloads(
      selectRows(source, (entry) => owners.has(entry.childSessionKey.trim())),
      context,
    ),
  );
}

export async function prepareSubagentRunsSnapshotForRunIds(
  inMemoryRuns: Map<string, SubagentRunRecord>,
  runIds: readonly string[],
): Promise<PreparedSubagentRunsRead> {
  return preparedRead(
    await withPayloads(
      scopeRows(inMemoryRuns, { runIds: new Set(runIds.map((runId) => runId.trim())) }),
    ),
  );
}

/** Admission counts current owners, including pending descendants of settled children. */
export function countActiveSubagentRunsForSession(
  inMemoryRuns: Map<string, SubagentRunRecord>,
  requesterSessionKey: string,
  options?: { collect?: boolean; requesterAgentId?: string },
): number {
  const key = requesterSessionKey.trim();
  if (!key) {
    return 0;
  }
  const now = Date.now();
  const latest = new Map<string, SubagentRunRecord>();
  for (const entry of inMemoryRuns.values()) {
    const owner = entry.collect
      ? entry.swarmRequesterSessionKey?.trim() || resolveControllerSessionKey(entry)
      : resolveControllerSessionKey(entry);
    if (
      owner !== key ||
      (options?.collect !== undefined && (entry.collect === true) !== options.collect) ||
      (options?.requesterAgentId && resolveRecordedRequester(entry) !== options.requesterAgentId)
    ) {
      continue;
    }
    recordLatestSubagentRun(latest, entry.childSessionKey, entry);
  }
  const hasPendingDescendant = (root: string): boolean => {
    const pending = new Set(root.trim() ? [root.trim()] : []);
    for (const requester of pending) {
      const children = new Set<string>();
      for (const entry of inMemoryRuns.values()) {
        if (entry.requesterSessionKey === requester && entry.childSessionKey.trim()) {
          children.add(entry.childSessionKey.trim());
        }
      }
      for (const child of children) {
        const entry = latestSubagentRun(
          inMemoryRuns.values(),
          (row) => row.childSessionKey.trim() === child,
        );
        // A newer generation can retire this requester's old edge.
        if (!entry || entry.requesterSessionKey !== requester) {
          continue;
        }
        if (
          hasSubagentRunEnded(entry)
            ? typeof entry.cleanupCompletedAt !== "number" &&
              !isDeliveryTerminalForRequesterSettle(entry)
            : isRetainedUnendedSubagentRun(entry, now)
        ) {
          return true;
        }
        pending.add(child);
      }
    }
    return false;
  };
  let count = 0;
  for (const entry of latest.values()) {
    if (isRetainedUnendedSubagentRun(entry) || hasPendingDescendant(entry.childSessionKey)) {
      count++;
    }
  }
  return count;
}

export async function getSubagentRunsSnapshotForChildSession(
  inMemoryRuns: Map<string, SubagentRunRecord>,
  childSessionKey: string,
  childAgentId?: string,
): Promise<Map<string, SubagentRunRecord>> {
  const key = childSessionKey.trim();
  if (!key) {
    return new Map();
  }
  await prepareSubagentSessionListReadCache();
  return withPayloads(
    selectRows(inMemoryRuns, (entry) =>
      matchesSubagentChildSessionOwner(entry, key, childAgentId),
    ),
  );
}

