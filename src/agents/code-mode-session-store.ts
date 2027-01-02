import { sessionActorReplicaTargetKey } from "../config/sessions/session-actor-replica-index.js";
import { readCommittedTranscriptPrefix } from "../config/sessions/session-transcript-authority.js";
import type {
  SessionTranscriptMaintenanceFacts,
  SessionTranscriptMaintenanceCheckpoint,
} from "../config/sessions/session-transcript-hydration.types.js";
import { sameSessionTranscriptTargetBinding } from "../config/sessions/transcript-target-binding.js";
import {
  captureOwnedTranscriptWriteAssertion,
  getOwnedSessionTranscriptActor,
} from "../config/sessions/transcript-write-context.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { registerOpenClawAgentDatabaseSyncResource } from "../state/openclaw-agent-db-resources.js";
import { stringifyCodeModeJsonSafe } from "./code-mode-json.js";
import {
  CODE_MODE_STORE_CUSTOM_TYPE as CUSTOM_TYPE,
  collectCodeModeStoreWrites,
  readCodeModeStoreKey as readKey,
  type CodeModeStoreWrites,
} from "./code-mode-session-store-replay.js";
import type { PendingBridgeRequest } from "./code-mode-worker-types.js";
import type { SessionManager } from "./sessions/session-manager.js";
import type { ToolSearchCatalogRef, ToolSearchToolContext } from "./tool-search-types.js";

const MAX_VALUE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
const MAX_LISTED_KEYS = 10;
type StoredValue = { json: string; bytes: number; networkContent: boolean };
type Values = Map<string, StoredValue>;
type Projection = Map<string | null, Values>;
type StoreWrites = ReadonlyMap<string, StoredValue | null>;
type WithOwnedTranscriptWrite = <T>(operation: () => T | Promise<T>) => Promise<T>;
type SessionStore = {
  manager: SessionManager;
  withOwnedTranscriptWrite: WithOwnedTranscriptWrite;
  counterScope?: string;
  scope?: string;
  controller: AbortController;
  projection?: Promise<Projection>;
  commitTail: Promise<void>;
};

const stores = new WeakMap<ToolSearchCatalogRef, SessionStore>();

type ReplaySnapshot = {
  checkpoint: SessionTranscriptMaintenanceCheckpoint;
  source?: { sessionId: string; databaseIdentity: string };
  projection: Projection;
  sessionKey: string;
  bytes: number;
  retention: number;
  unregister: () => void;
};
const replaySnapshots = resolveGlobalSingleton<{
  entries: Map<string, ReplaySnapshot>;
  unsubscribe: (() => void) | undefined;
  evictedRetention: number;
}>(
  Symbol.for("openclaw.codeModeReplaySnapshots"),
  () => ({
    entries: new Map<string, ReplaySnapshot>(),
    unsubscribe: undefined,
    evictedRetention: 0,
  }),
  (cache) => {
    cache.unsubscribe?.();
    cache.unsubscribe = undefined;
    cache.evictedRetention = 0;
    for (const snapshot of cache.entries.values()) {
      snapshot.unregister();
    }
    cache.entries.clear();
  },
);

function discardReplaySnapshot(key: string) {
  replaySnapshots.entries.get(key)?.unregister();
  replaySnapshots.entries.delete(key);
}

function replayKey(target: Parameters<typeof getOwnedSessionTranscriptActor>[0]): string {
  const binding = getOwnedSessionTranscriptActor(target);
  return JSON.stringify([
    binding && sessionActorReplicaTargetKey(binding.actor.target),
    target.sessionId,
  ]);
}

function replayAdmitted(
  result: SessionTranscriptMaintenanceFacts,
  leafEntryId: string | null,
  target: Parameters<typeof getOwnedSessionTranscriptActor>[0],
  cached: ReplaySnapshot | undefined,
): Projection {
  const projection = applyReplayWrites(
    result.store!.writes,
    result.store!.incremental ? cached?.projection : undefined,
  );
  const binding = getOwnedSessionTranscriptActor(target);
  const version = result.version;
  if (!binding || !version?.generation || version.rawSeq === null) {
    return projection;
  }
  const key = replayKey(target);
  discardReplaySnapshot(key);
  let count = 0;
  let bytes = key.length * 2 + 256;
  for (const [namespace, values] of projection) {
    count += values.size;
    bytes += (namespace?.length ?? 0) * 2 + 128;
    for (const [name, value] of values) {
      bytes += (name.length + value.json.length) * 2 + 128;
    }
  }
  if (count > 1024) {
    return projection;
  }
  const maxBytes = 8 * 1024 * 1024;
  if (bytes > maxBytes) {
    return projection;
  }
  const retention = replaySnapshots.evictedRetention + version.rawSeq;
  let retainedBytes = bytes;
  let retainedCount = 1;
  for (const snapshot of replaySnapshots.entries.values()) {
    retainedBytes += snapshot.bytes;
    retainedCount++;
  }
  const evicted: [string, ReplaySnapshot][] = [];
  for (const entry of [...replaySnapshots.entries].toSorted(
    (left, right) => left[1].retention - right[1].retention,
  )) {
    if ((retainedCount <= 16 && retainedBytes <= maxBytes) || entry[1].retention > retention) {
      break;
    }
    evicted.push(entry);
    retainedCount--;
    retainedBytes -= entry[1].bytes;
  }
  if (retainedCount > 16 || retainedBytes > maxBytes) {
    replaySnapshots.evictedRetention = retention;
    return projection;
  }
  for (const [scope, snapshot] of evicted) {
    replaySnapshots.evictedRetention = Math.max(
      replaySnapshots.evictedRetention,
      snapshot.retention,
    );
    discardReplaySnapshot(scope);
  }
  replaySnapshots.unsubscribe ??= sessionChanges.subscribeFacts((change) => {
    if ("all" in change || change.facts?.kind === "removed") {
      for (const [scope, snapshot] of replaySnapshots.entries) {
        if ("all" in change || snapshot.sessionKey === change.sessionKey) {
          discardReplaySnapshot(scope);
        }
      }
      return;
    }
    if (change.scope !== "transcript") {
      return;
    }
    for (const snapshot of replaySnapshots.entries.values()) {
      const { sessionKey, source, checkpoint } = snapshot;
      if (!source || sessionKey !== change.sessionKey) {
        continue;
      }
      const prefix = readCommittedTranscriptPrefix(
        change,
        {
          sessionId: source.sessionId,
          generation: checkpoint.generation,
          rawSeq: checkpoint.rawSeq,
        },
        source.databaseIdentity,
      );
      if (prefix && prefix.rawSeq !== null && prefix.rawSeq >= checkpoint.rawSeq) {
        // Keep the old leaf and sequence so replay still verifies the entire suffix.
        snapshot.checkpoint = { ...checkpoint, generation: prefix.generation };
      }
    }
  });
  const unregister = registerOpenClawAgentDatabaseSyncResource({
    agentId: binding.database.agentId,
    path: binding.database.path,
    revoke: () => discardReplaySnapshot(key),
    close: () => discardReplaySnapshot(key),
  });
  const { database, sessionKey } = binding.actor.target;
  replaySnapshots.entries.set(key, {
    checkpoint: { generation: version.generation, rawSeq: version.rawSeq, leafEntryId },
    projection,
    sessionKey,
    source:
      database.kind === "file" && target.sessionId
        ? { sessionId: target.sessionId, databaseIdentity: database.physicalIdentity }
        : undefined,
    bytes,
    retention,
    unregister,
  });
  return projection;
}

export function disposeCodeModeSessionStore(owner: ToolSearchCatalogRef): void {
  const store = stores.get(owner);
  stores.delete(owner);
  store?.controller.abort();
  if (store && owner.current) {
    stores.set(owner, {
      manager: store.manager,
      withOwnedTranscriptWrite: store.withOwnedTranscriptWrite,
      scope: store.scope,
      counterScope: owner.current.counterScope,
      controller: new AbortController(),
      commitTail: store.commitTail,
    });
  }
}

export function bindCodeModeSessionStore(
  owner: ToolSearchCatalogRef,
  manager: SessionManager,
  withOwnedTranscriptWrite: WithOwnedTranscriptWrite = async (operation) => operation(),
): void {
  stores.get(owner)?.controller.abort();
  stores.set(owner, {
    manager,
    withOwnedTranscriptWrite,
    counterScope: owner.current?.counterScope,
    controller: new AbortController(),
    commitTail: Promise.resolve(),
  });
}

function encode(value: unknown, networkContent: boolean): StoredValue {
  const json = stringifyCodeModeJsonSafe(value);
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > MAX_VALUE_BYTES) {
    throw new RangeError(
      `Code Mode store value exceeds 256 KiB of serialized JSON (${bytes} bytes). Store unchanged; catch RangeError and save a summary or smaller value. Use results.save(value) for larger data needed only in this reply.`,
    );
  }
  return { json, bytes, networkContent };
}

function mergeWrites(values: Values, writes: StoreWrites) {
  if (writes.size === 0) {
    return values;
  }
  const next = new Map(values);
  for (const [key, value] of writes) {
    if (value === null) {
      next.delete(key);
    } else {
      next.set(key, value);
    }
  }
  return next;
}

function applyWrites(values: Values, writes: StoreWrites, priorWrites?: StoreWrites) {
  const next = mergeWrites(values, writes);
  if (next === values) {
    return values;
  }
  let bytes = 0;
  for (const value of next.values()) {
    bytes += value.bytes;
  }
  if (bytes > MAX_TOTAL_BYTES) {
    throw new CodeModeStoreCapacityError(
      priorWrites ? mergeWrites(values, priorWrites) : undefined,
    );
  }
  return next;
}

export class CodeModeStoreCapacityError extends RangeError {
  readonly networkContent: boolean;

  constructor(visible?: Values) {
    const hint = visible?.size ? describeStoredKeys(visible) : undefined;
    super(
      `Code Mode store exceeds 1 MiB of serialized JSON. Store unchanged; catch RangeError and delete unneeded keys with store(key, undefined) or save a summary before retrying the write.${hint?.text ?? ""}`,
    );
    this.networkContent = hint?.networkContent ?? false;
  }
}

function describeStoredKeys(values: Values) {
  const largest: [string, StoredValue][] = [];
  for (const entry of values) {
    const index = largest.findIndex(([, value]) => value.bytes < entry[1].bytes);
    if (index >= 0) {
      largest.splice(index, 0, entry);
      if (largest.length > MAX_LISTED_KEYS) {
        largest.pop();
      }
    } else if (largest.length < MAX_LISTED_KEYS) {
      largest.push(entry);
    }
  }
  const names = largest.map(
    ([key, value]) => `${JSON.stringify(key)} (${Math.ceil(value.bytes / 1024)} KiB)`,
  );
  const more = values.size - largest.length;
  return {
    text: ` Stored keys, largest first: ${names.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`,
    networkContent: largest.some(([, value]) => value.networkContent),
  };
}

function replay(entries: readonly unknown[]): Projection {
  return applyReplayWrites(collectCodeModeStoreWrites(entries));
}

function applyReplayWrites(writes: CodeModeStoreWrites, initial?: Projection): Projection {
  const next = new Map(initial);
  for (const [namespace, scoped] of writes) {
    next.set(
      namespace,
      applyWrites(
        next.get(namespace) ?? new Map(),
        new Map(
          [...scoped].map(([key, entry]) => [
            key,
            entry === null ? null : encode(entry.value, entry.networkContent),
          ]),
        ),
      ),
    );
  }
  return next;
}

export type CodeModeSessionStoreAccess = ReturnType<typeof createCodeModeSessionStoreAccess>;

export function isCodeModeSessionStoreRequest(request: PendingBridgeRequest): boolean {
  return (
    (request.method === "resultSave" ||
      request.method === "resultLoad" ||
      request.method === "resultDelete") &&
    request.args[1] === "session"
  );
}

export async function commitCodeModeSessionStore(
  access: CodeModeSessionStoreAccess | undefined,
): Promise<string | undefined> {
  try {
    await access?.commit();
    return undefined;
  } catch {
    return "Code Mode session store persistence could not be confirmed. The cell completed; verify the session transcript before relying on these values in a later cell or reply.";
  }
}

export function createCodeModeSessionStoreAccess(ctx: ToolSearchToolContext, signal: AbortSignal) {
  const owner = ctx.catalogRef;
  const store = owner ? stores.get(owner) : undefined;
  const scope = JSON.stringify([ctx.agentId, ctx.runId, ctx.sessionId, ctx.sessionKey]);
  const namespace = ctx.pluginExecutionAuthority?.participationCeiling?.profileId ?? null;
  const sessionId = store?.manager.getSessionId();
  const target = store?.manager.getSessionTarget();
  const writes = new Map<string, StoredValue | null>();
  let closed = false;
  let committing = false;
  const assertOwner = (): SessionStore => {
    ctx.abortSignal?.throwIfAborted();
    if (
      !owner?.current ||
      !store ||
      stores.get(owner) !== store ||
      store.controller.signal.aborted ||
      owner.current.counterScope !== store.counterScope
    ) {
      throw new Error(
        "Code Mode store/load requires an active session-bound run; start a new interactive reply with a session.",
      );
    }
    store.scope ??= scope;
    if (
      store.scope !== scope ||
      store.manager.getSessionId() !== sessionId ||
      !sameSessionTranscriptTargetBinding(target, store.manager.getSessionTarget())
    ) {
      throw new Error(
        "Code Mode store/load belongs to a different run or session; start a new interactive reply.",
      );
    }
    return store;
  };
  const assertCell = () => {
    signal.throwIfAborted();
    if (closed) {
      throw new Error("Code Mode store/load is unavailable after the cell closed.");
    }
    return assertOwner();
  };
  const projection = async () => {
    const active = assertCell();
    active.projection ??= (async () => {
      const manager = active.manager;
      if (target) {
        const { prepareSessionManagerHydration } =
          await import("./sessions/session-manager-incognito.js");
        assertOwner();
        const replaySignal = ctx.abortSignal
          ? AbortSignal.any([ctx.abortSignal, active.controller.signal])
          : active.controller.signal;
        return active.withOwnedTranscriptWrite(async () => {
          assertOwner();
          const leaf = manager.getLeafId();
          const reader = prepareSessionManagerHydration(target, { signal: replaySignal, manager });
          const assertOwned = captureOwnedTranscriptWriteAssertion(reader.target);
          assertOwned();
          const cached = replaySnapshots.entries.get(replayKey(reader.target));
          const result = await reader
            .readMaintenance({
              operation: "code-mode-store",
              leafEntryId: leaf,
              checkpoint: cached?.checkpoint,
            })
            .finally(assertOwned);
          reader.assertCurrent();
          assertOwner();
          if (manager.getLeafId() !== leaf || !result.store) {
            throw new Error(
              "Code Mode session store could not match the active transcript branch; retry in a new reply.",
            );
          }
          return runWithMainThreadTask("sessions.transcript-maintenance:apply", () =>
            replayAdmitted(result, leaf, reader.target, cached),
          );
        });
      }
      return replay(manager.getBranch());
    })().catch((error: unknown) => {
      if (error instanceof TypeError || error instanceof RangeError) {
        throw new Error(
          "Code Mode session store replay failed; repair the session before using store/load.",
          { cause: error },
        );
      }
      throw error;
    });
    const current = await active.projection;
    assertCell();
    return current;
  };
  const write = async (name: string, value: StoredValue | null) => {
    const current = await projection();
    if (committing) {
      throw new Error("Code Mode store/load is unavailable while the cell is committing.");
    }
    const proposed = new Map(writes).set(name, value);
    applyWrites(current.get(namespace) ?? new Map(), proposed, writes);
    writes.set(name, value);
  };
  return {
    async save(key: unknown, value: unknown, networkContent: boolean): Promise<void> {
      await write(readKey(key), value === undefined ? null : encode(value, networkContent));
    },
    async delete(key: unknown): Promise<void> {
      await write(readKey(key), null);
    },
    async load(key: unknown): Promise<{ value?: unknown; networkContent: boolean }> {
      const name = readKey(key);
      const current = await projection();
      const value = writes.has(name) ? writes.get(name) : current.get(namespace)?.get(name);
      return value
        ? { value: JSON.parse(value.json) as unknown, networkContent: value.networkContent }
        : { networkContent: false };
    },
    async commit(): Promise<void> {
      if (writes.size === 0) {
        return;
      }
      const active = assertCell();
      if (committing) {
        throw new Error("Code Mode session store is already committing this cell.");
      }
      committing = true;
      const pending = active.commitTail.then(async () => {
        const current = await projection();
        const next = new Map(current).set(
          namespace,
          applyWrites(current.get(namespace) ?? new Map(), writes),
        );
        const set = Object.fromEntries(
          [...writes].flatMap(([key, value]) =>
            value ? [[key, JSON.parse(value.json) as unknown]] : [],
          ),
        );
        const deleted = [...writes].filter(([, value]) => value === null).map(([key]) => key);
        const networkContent = Object.fromEntries(
          [...writes].flatMap(([key, value]) => (value ? [[key, value.networkContent]] : [])),
        );
        const { withSessionManagerWriteAssertion } =
          await import("./sessions/session-manager-write-admission.js");
        assertCell();
        await active.withOwnedTranscriptWrite(() =>
          withSessionManagerWriteAssertion(active.manager, assertCell, () =>
            active.manager.appendCustomEntryAsync(CUSTOM_TYPE, {
              set,
              delete: deleted,
              networkContent,
              ...(namespace === null ? {} : { participantProfileId: namespace }),
            }),
          ),
        );
        assertCell();
        active.projection = Promise.resolve(next);
        writes.clear();
      });
      active.commitTail = pending.catch(() => {});
      try {
        await pending;
      } finally {
        closed = true;
        writes.clear();
      }
    },
    close(): void {
      closed = true;
      writes.clear();
    },
  };
}
