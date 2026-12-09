import { AsyncLocalStorage } from "node:async_hooks";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionSharingIdentity } from "../../packages/gateway-protocol/src/index.js";
import {
  controlUiSessionSlug,
  SESSION_UUID_SUFFIX_RE,
} from "../../packages/session-url-contract/src/index.js";
import { isInternalSessionEffectsKey } from "../config/sessions/internal-session-key.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { captureSessionActorStorageOwner } from "../config/sessions/session-actor-storage-binding.js";
import { resolveSessionCreatorActor } from "../config/sessions/session-entry-provenance.js";
import {
  matchesPersistedClientRunId,
  samePersistedSessionRun,
} from "../config/sessions/terminal-status.js";
import type { SessionCatalogProvider } from "../plugins/session-catalog.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";
import {
  first,
  identity,
  logicalSessionRowIdentity,
  physical,
  type Lookup,
  type Query,
  type Row,
} from "./session-row-projection-record.js";
import { readSessionTranscriptBoundedMessageTailPageAsync } from "./session-transcript-readers.js";
import { resolveGatewaySessionDisplayName } from "./session-utils-display.js";

export function firstReferenced(
  ref: string,
  rows: ReadonlyMap<string, Row>,
  byKey: ReadonlyMap<string, ReadonlySet<string>>,
  storePaths: Iterable<string>,
) {
  const ids = byKey.get(ref);
  if (ids?.size === 1) {
    return rows.get(ids.values().next().value!);
  }
  return (
    ids &&
    first(
      [...ids].flatMap((id) => rows.get(id) ?? []),
      storePaths,
    )
  );
}

type Contribution = { key: string; storePath: string; actor: SessionSharingIdentity };
const isSentinel = (key: string) => key === "global" || key === "unknown";

/** Retain only creator facts, not superseded rows or their materialized graphs. */
export function createSessionRowCreatorIndex() {
  const inOwner = AsyncLocalStorage.snapshot();
  const byCreator = new Map<string, Map<string, Contribution>>();
  const resolved = new Map<string, SessionSharingIdentity>();
  const dirty = new Set<string>();
  let paths: ReadonlyMap<string, number> | undefined;
  let disposed = false;
  function invalidate() {
    for (const id of byCreator.keys()) {
      dirty.add(id);
    }
  }
  return {
    update(previous: Row | undefined, next?: Row) {
      const before = resolveSessionCreatorActor(previous?.entry?.createdActor);
      const after = resolveSessionCreatorActor(next?.entry?.createdActor);
      if (
        Boolean(previous?.entry) === Boolean(next?.entry) &&
        before?.id === after?.id &&
        before?.type === after?.type &&
        before?.label === after?.label
      ) {
        return;
      }
      // Even a creatorless sentinel can hide a later store's creator.
      if (isSentinel((next ?? previous)!.key)) {
        invalidate();
      }
      if (previous && before?.id) {
        const contributors = byCreator.get(before.id);
        contributors?.delete(identity(previous));
        if (!contributors?.size) {
          byCreator.delete(before.id);
          resolved.delete(before.id);
        }
        dirty.add(before.id);
      }
      if (next && after?.id) {
        let contributors = byCreator.get(after.id);
        if (!contributors) {
          contributors = new Map();
          byCreator.set(after.id, contributors);
        }
        contributors.set(identity(next), {
          key: next.key,
          storePath: next.storeTarget.storePath,
          actor: { type: after.type, id: after.id, label: after.label },
        });
        dirty.add(after.id);
      }
    },
    list(
      selectPaths: () => ReadonlyMap<string, number>,
      matching: (query: { key: string }) => Row[],
    ) {
      const memory = captureSessionActorStorageOwner({});
      return inOwner(() => {
        const selectedPaths = selectPaths();
        if (disposed) {
          return [];
        }
        if (paths !== selectedPaths) {
          paths = selectedPaths;
          invalidate();
        }
        const sentinels = new Set<string>();
        for (const key of ["global", "unknown"]) {
          const winner = first(
            matching({ key }).filter(
              (row) => row.entry && selectedPaths.has(row.storeTarget.storePath),
            ),
            selectedPaths.keys(),
          );
          if (winner) {
            sentinels.add(identity(winner));
          }
        }
        // Match combined-store precedence, then SQLite's binary session-key order.
        const later = (candidate: Contribution, previous: Contribution | undefined) =>
          !previous ||
          selectedPaths.get(candidate.storePath)! > selectedPaths.get(previous.storePath)! ||
          (candidate.storePath === previous.storePath &&
            Buffer.compare(Buffer.from(candidate.key), Buffer.from(previous.key)) > 0);
        for (const id of dirty) {
          let last: Contribution | undefined;
          let labeled: Contribution | undefined;
          for (const [rowId, candidate] of byCreator.get(id) ?? []) {
            if (
              !selectedPaths.has(candidate.storePath) ||
              (isSentinel(candidate.key) && !sentinels.has(rowId))
            ) {
              continue;
            }
            if (later(candidate, last)) {
              last = candidate;
            }
            if (candidate.actor.label !== undefined && later(candidate, labeled)) {
              labeled = candidate;
            }
          }
          if (last) {
            resolved.set(id, {
              type: last.actor.type,
              id,
              ...(labeled ? { label: labeled.actor.label } : {}),
            });
          } else {
            resolved.delete(id);
          }
        }
        dirty.clear();
        return [
          ...Array.from(resolved.values(), ({ type, id, label }) => ({ type, id, label })),
          ...(memory
            ? (memory.owner?.listSessions(memory.authority).flatMap(({ entry }) => {
                const actor = resolveSessionCreatorActor(entry?.createdActor);
                return entry?.incognito && actor?.id ? [actor] : [];
              }) ?? [])
            : memorySessionActorOwners.list().flatMap((owner) =>
                owner
                  .listSessions({
                    assertCurrent: owner.assertCurrent,
                    authorize: owner.assertCurrent,
                  })
                  .flatMap(({ entry }) => {
                    const actor = resolveSessionCreatorActor(entry?.createdActor);
                    return entry?.incognito && actor?.id ? [actor] : [];
                  }),
              )),
        ];
      });
    },
    dispose() {
      disposed = true;
      byCreator.clear();
      resolved.clear();
      dirty.clear();
      paths = undefined;
    },
  };
}

/** Capability policy consumes only the receipt-updated metadata projection. */
export function createSessionRowCapabilityReader(owner: {
  state: () => { disposed: boolean; topologyDirty: boolean };
  lookup: (query: Lookup) => Row | undefined;
  matching: (query: Query, kind?: string) => Row[];
}) {
  return (
    query: { agentId: string; storePath: string } & (
      | { key: string; sessionId?: never }
      | { sessionId: string; key?: never }
    ),
  ) => {
    const state = owner.state();
    if (state.disposed || state.topologyDirty) {
      return undefined;
    }
    let row: Row | undefined;
    if (query.key !== undefined) {
      const candidate = owner.lookup(query);
      row = candidate?.key === query.key ? candidate : undefined;
    } else {
      const sessionId = query.sessionId;
      const scope = { agentId: query.agentId, storePath: query.storePath };
      const exact = owner.matching({ ...scope, key: sessionId }, "id");
      const candidates = (exact.length ? exact : owner.matching(scope))
        .filter((candidate) => !isInternalSessionEffectsKey(candidate.key))
        .toSorted((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
      if (candidates.some((candidate) => !candidate.sharingEntry)) {
        return undefined;
      }
      row =
        candidates.find((candidate) => candidate.sharingEntry?.sessionId === sessionId) ??
        candidates.find((candidate) => candidate.sharingEntry?.sessionId.trim() === sessionId);
    }
    // Known absence is authoritative. A row awaiting metadata preparation is not absent.
    return row && (!row.storedEntry || row.sharingEntry !== row.storedEntry)
      ? undefined
      : { entry: row?.storedEntry };
  };
}

type CatalogScope = NonNullable<SessionCatalogProvider["sessionEntryScope"]>;
const noCatalogIndexes = new Set<string>();

function catalogIndexes(entry: Row["entry"]) {
  if (!entry?.pluginOwnerId && !entry?.cliSessionBindings && !entry?.pluginExtensions) {
    return noCatalogIndexes;
  }
  return new Set([
    ...(entry.pluginOwnerId ? [`catalog-owner:${entry.pluginOwnerId}`] : []),
    ...Object.keys(entry.cliSessionBindings ?? {}).map((key) => `catalog-cli:${key}`),
    ...Object.entries(entry.pluginExtensions ?? {}).flatMap(([pluginId, fields]) =>
      Object.keys(fields ?? {}).map((field) => `catalog-field:${pluginId}:${field}`),
    ),
  ]);
}

export function readSessionCatalogCandidateKeys(
  rows: ReadonlyMap<string, Row>,
  byKey: ReadonlyMap<string, ReadonlySet<string>>,
  scopes: readonly CatalogScope[],
) {
  const ids = new Set<string>();
  const add = (index: string) => {
    for (const id of byKey.get(index) ?? []) {
      ids.add(id);
    }
  };
  for (const { pluginOwnerId, pluginFields, cliBackend } of scopes) {
    if (pluginOwnerId) {
      add(`catalog-owner:${pluginOwnerId}`);
    }
    if (cliBackend) {
      add(`catalog-cli:${cliBackend}`);
    }
    if (pluginFields) {
      for (const field of pluginFields.fields) {
        add(`catalog-field:${pluginFields.pluginId}:${field}`);
      }
    }
  }
  const candidates = Array.from(ids, (id) => rows.get(id)!).toSorted(
    (left, right) => left.catalogOrder! - right.catalogOrder!,
  );
  const keysByAgent = new Map<string, Set<string>>();
  for (const { agentId, key } of candidates) {
    const keys = keysByAgent.get(agentId);
    if (keys) {
      keys.add(key);
    } else {
      keysByAgent.set(agentId, new Set([key]));
    }
  }
  return keysByAgent;
}

export function indexSessionRow(
  row: Row,
  indexes: {
    byStore: Map<string, Set<string>>;
    byAgent: Map<string, Set<string>>;
    byKey: Map<string, Set<string>>;
    byParent: Map<string, Set<string>>;
  },
  deleting = false,
  previous?: Row,
) {
  // Replacement keeps the same physical identity; unchanged memberships keep their position.
  if (previous === row) {
    return;
  }
  const { byStore, byAgent, byKey, byParent } = indexes;
  const id = identity(row);
  let singleton: Set<string> | undefined;
  function updateIndex(map: Map<string, Set<string>>, key: string | undefined, remove = deleting) {
    if (!key) {
      return;
    }
    const values = map.get(key);
    if (remove) {
      if (values?.size === 1) {
        if (values.has(id)) {
          map.delete(key);
        }
      } else {
        values?.delete(id);
      }
    } else if (!values) {
      map.set(key, (singleton ??= new Set([id])));
    } else if (values.size === 1) {
      // Singleton buckets share storage across aliases; only collisions need a mutable set.
      if (!values.has(id)) {
        map.set(key, new Set([...values, id]));
      }
    } else {
      values.add(id);
    }
  }
  function replaceIndex(map: Map<string, Set<string>>, key: string | undefined, oldKey?: string) {
    if (previous && key === oldKey) {
      return;
    }
    if (oldKey) {
      updateIndex(map, oldKey, true);
    }
    updateIndex(map, key);
  }
  if (!previous) {
    updateIndex(byStore, row.storeTarget.storePath);
    updateIndex(byAgent, row.agentId);
    updateIndex(byKey, `key:${row.key}`);
    updateIndex(byKey, logicalSessionRowIdentity(row.agentId, row.key));
    // Only raw sentinel parents resolve by physical store; ordinary parents resolve logically.
    if (row.key === "global" || row.key === "unknown") {
      updateIndex(byKey, physical(row.storeTarget.storePath, row.key));
    }
  }
  replaceIndex(
    byKey,
    row.entry && `id:${row.entry.sessionId}`,
    previous?.entry && `id:${previous.entry.sessionId}`,
  );
  const before = deleting ? row.entry : previous?.entry;
  const after = deleting ? undefined : row.entry;
  if (before !== after) {
    const oldKeys = catalogIndexes(before);
    const newKeys = catalogIndexes(after);
    for (const key of oldKeys) {
      if (!newKeys.has(key)) {
        updateIndex(byKey, key, true);
      }
    }
    for (const key of newKeys) {
      if (!oldKeys.has(key)) {
        updateIndex(byKey, key);
      }
    }
  }
  const uuid = parseAgentSessionKey(row.key)?.rest.match(SESSION_UUID_SUFFIX_RE)?.[1];
  if (uuid) {
    if (!previous) {
      // Eight characters is the shortest URL id; the resolver filters longer prefixes and ties.
      updateIndex(byKey, `url-id:${uuid.toLowerCase().replaceAll("-", "").slice(0, 8)}`);
    }
    const slug = (candidate: Row | undefined) => {
      const entry = candidate?.storedEntry ?? candidate?.entry;
      return (
        entry &&
        `url-slug:${controlUiSessionSlug(resolveGatewaySessionDisplayName(row.key, entry))}`
      );
    };
    replaceIndex(byKey, slug(row), slug(previous));
  }
  for (const parent of previous?.parents ?? []) {
    if (!row.parents.has(parent)) {
      updateIndex(byParent, parent, true);
    }
  }
  for (const parent of row.parents) {
    if (!previous?.parents.has(parent)) {
      updateIndex(byParent, parent);
    }
  }
}

/** A bare run ID can recover only an uncontested single-session startup snapshot. */
export function createRestoredCompletionIndex(isReady: () => boolean) {
  type Completion = Pick<NonNullable<Row["storedEntry"]>, "sessionId" | "startedAt" | "endedAt"> & {
    agentId: string;
    sessionKey: string;
    storePath: string;
    lastRunId: string;
    sourceKey?: Promise<string | undefined>;
  };
  let candidate: Completion | undefined;
  return {
    restore(rows: Iterable<Row>) {
      // Another session's latest row can already have overwritten a reuse of this ID.
      for (const row of rows) {
        const entry = row.storedEntry;
        if (
          candidate ||
          !entry?.lastRunId ||
          entry.status !== "done" ||
          entry.endedAt === undefined
        ) {
          candidate = undefined;
          break;
        }
        candidate = {
          lastRunId: entry.lastRunId,
          storePath: row.storeTarget.storePath,
          sessionKey: row.key,
          agentId: row.agentId,
          sessionId: entry.sessionId,
          startedAt: entry.startedAt,
          endedAt: entry.endedAt,
        };
      }
      return read;
    },
    update(before: Row["storedEntry"], after?: Row["storedEntry"]) {
      if (candidate && !samePersistedSessionRun(before, after)) {
        candidate = undefined;
      }
    },
  };
  function read(runId: string) {
    const completion = candidate;
    if (!completion || !matchesPersistedClientRunId(completion.lastRunId, runId) || !isReady()) {
      return undefined;
    }
    completion.sourceKey ??= readUserKey(completion).catch(() => {
      completion.sourceKey = undefined;
      return undefined;
    });
    const inputKey = buildRunUserTurnIdempotencyKey(runId);
    return completion.sourceKey.then((source) =>
      isReady() && candidate === completion && source === inputKey ? completion : undefined,
    );
  }
  async function readUserKey(completion: Completion) {
    const page = await readSessionTranscriptBoundedMessageTailPageAsync(completion, {
      offset: 0,
      maxMessages: 64,
      maxBytes: 256 * 1024,
      readOnly: true,
    });
    if (page.newestContiguousEventCount !== page.totalMessages) {
      return undefined;
    }
    // Only the initiating user input identifies the exact wire ID of a normalized row.
    let inputKey: string | undefined;
    for (const { event } of page.events) {
      const message = asOptionalRecord(asOptionalRecord(event)?.message);
      if (
        message?.role === "user" &&
        asOptionalRecord(message["__openclaw"])?.steerTargetRunId == null
      ) {
        if (inputKey !== undefined || typeof message.idempotencyKey !== "string") {
          return undefined;
        }
        inputKey = message.idempotencyKey;
      }
    }
    return inputKey;
  }
}
