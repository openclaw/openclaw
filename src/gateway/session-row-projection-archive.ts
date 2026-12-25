import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveSessionPinnedHarnessId } from "../sessions/agent-harness-session-key.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import * as records from "./session-row-projection-record.js";

const DEFAULT_ARCHIVED_MATERIALIZED_ROWS = 100;

export function isColdArchivedSessionRow(row: records.Row) {
  return row.entry?.archivedAt !== undefined && !row.materialized;
}

export function createSessionRowProjectionArchive(params: {
  rows: Map<string, records.Row>;
  indexes: {
    byParent: ReadonlyMap<string, Set<string>>;
    byKey: ReadonlyMap<string, Set<string>>;
  };
  dirty: Set<string>;
  publishFacts: (row: records.Row) => void;
  put: (row: records.Row) => void;
  release: (id: string) => void;
  invalidateFacts: (row: records.Row) => void;
  config: () => records.Inputs["cfg"];
  context: () => Parameters<typeof records.readSessionRowLineage>[3];
  referenced: NonNullable<Parameters<typeof records.readSessionRowLineage>[4]>;
}) {
  const materialized = new Map<string, number>();
  const live = new Set<string>();
  const readPins = new Map<symbol, ReadonlySet<string>>();
  const pinCounts = new Map<string, number>();
  let evictable = new Set<string>();
  let orderChanged = false;
  let recency = 0;
  let limit = DEFAULT_ARCHIVED_MATERIALIZED_ROWS;
  function forget(id: string) {
    materialized.delete(id);
    evictable.delete(id);
    live.delete(id);
  }
  function touchLive(row: records.Row | undefined, id: string) {
    if (
      row?.entry &&
      row.entry.archivedAt === undefined &&
      row.materialized &&
      !pinCounts.has(id)
    ) {
      live.delete(id);
      live.add(id);
    }
  }
  function trimLive() {
    for (const id of live) {
      if (live.size <= MAX_SESSION_ROW_FACTS_KEYS) {
        break;
      }
      live.delete(id);
      const row = params.rows.get(id);
      if (row?.entry && row.entry.archivedAt === undefined) {
        params.rows.set(id, {
          ...row,
          materialized: undefined,
          materializedSequence: undefined,
          facts: undefined,
        });
      }
    }
  }
  function demote(row: records.Row): records.Row {
    const id = records.identity(row);
    forget(id);
    params.release(id);
    const cold = records.dematerialize(row);
    params.put(cold);
    if (!cold.storedEntry || records.hasPendingSessionRowMetadata(cold)) {
      params.dirty.add(id);
    }
    return cold;
  }
  function trim() {
    if (materialized.size <= limit || evictable.size === 0) {
      return;
    }
    if (orderChanged) {
      evictable = new Set(
        [...evictable].toSorted((a, b) => materialized.get(a)! - materialized.get(b)!),
      );
      orderChanged = false;
    }
    for (const id of evictable) {
      demote(params.rows.get(id)!);
      if (materialized.size <= limit) {
        break;
      }
    }
  }
  function setPins(reader: symbol, next?: ReadonlySet<string>) {
    const previous = readPins.get(reader);
    for (const id of previous ?? []) {
      if (next?.has(id)) {
        continue;
      }
      const count = pinCounts.get(id)! - 1;
      if (count > 0) {
        pinCounts.set(id, count);
      } else {
        pinCounts.delete(id);
        const order = materialized.get(id);
        if (order !== undefined) {
          evictable.add(id);
          orderChanged ||= order !== recency;
        } else {
          touchLive(params.rows.get(id), id);
        }
      }
    }
    if (!next) {
      readPins.delete(reader);
      return;
    }
    for (const id of next) {
      if (!previous?.has(id)) {
        const count = pinCounts.get(id) ?? 0;
        pinCounts.set(id, count + 1);
        if (count === 0) {
          evictable.delete(id);
          live.delete(id);
        }
      }
    }
    readPins.set(reader, next);
  }
  function countArchives(ids: ReadonlySet<string>) {
    let count = 0;
    for (const id of ids) {
      if (params.rows.get(id)?.entry?.archivedAt !== undefined) {
        count++;
      }
    }
    return count;
  }
  function markRelated(row: records.Row, relations: records.RelatedRows = "all") {
    const { byKey, byParent } = params.indexes;
    if (relations !== "children") {
      for (const parent of row.parents) {
        for (const id of byKey.get(parent) ?? []) {
          const current = params.rows.get(id);
          if (!records.ready(current)) {
            continue;
          }
          if (current.materialized.rowPatched) {
            params.dirty.add(id);
          } else if (current.subagentRevision !== undefined) {
            current.subagentRevision = undefined;
            params.publishFacts(current);
          }
        }
      }
    }
    if (relations === "parents") {
      return;
    }
    const related = new Set(records.dependents(row, byParent));
    if (parseAgentSessionKey(row.key)) {
      const alias = records.parentReference(params.config(), row.key, row.agentId);
      for (const id of byParent.get(alias) ?? []) {
        related.add(id);
      }
    }
    for (const id of related) {
      const current = params.rows.get(id);
      if (current && isColdArchivedSessionRow(current)) {
        if (!current.storedEntry) {
          continue;
        }
        const lineage = records.readSessionRowLineage(
          current,
          current.storedEntry,
          params.config(),
          params.context(),
          params.referenced,
        );
        if (current.parents === lineage.parents && current.entry === lineage.entry) {
          continue;
        }
        const next = {
          ...current,
          ...lineage,
          pendingDatabaseFacts: undefined,
          retainedDatabaseFacts: undefined,
          databaseFactsRevision: current.databaseFactsRevision + 1,
        };
        params.put(next);
        markRelated(current, "parents");
        markRelated(next, "parents");
      } else if (current) {
        params.dirty.add(id);
      }
    }
  }
  return {
    demote,
    markRelated,
    deferAcquisition(row: records.Row) {
      const id = records.identity(row);
      params.put(row);
      params.dirty.add(id);
      return undefined;
    },
    invalidateRows(
      change: Extract<SessionRowChange, { all: true }> & { runtimeOwnershipChanged?: true },
      candidates: Iterable<records.Row>,
    ) {
      const catalogOnly = change.scope === "catalog" && !change.factsInvalidated;
      function invalidate(row: records.Row) {
        if (!catalogOnly && row.entryAcquisitionPending === "config") {
          row.entryAcquisitionPending = true;
        }
        if (change.factsInvalidated) {
          params.invalidateFacts(row);
        }
        if (change.runtimeOwnershipChanged && resolveSessionPinnedHarnessId(row.entry)) {
          records.invalidateDatabaseFacts(
            row,
            row.retainedDatabaseFacts && {
              ...row.retainedDatabaseFacts,
              runtimeOwnership: undefined,
              runtimeOwnershipDependencies: undefined,
            },
          );
        }
        if (catalogOnly && row.entry?.archivedAt === undefined) {
          if (row.materialized && !params.dirty.has(records.identity(row))) {
            row.pendingDatabaseFacts = records.isPreparedSessionRowDatabaseFacts(
              row.retainedDatabaseFacts,
            )
              ? row.retainedDatabaseFacts
              : undefined;
          }
        } else {
          row.pendingDatabaseFacts = undefined;
          row.retainedDatabaseFacts = undefined;
        }
        if (row.entry?.archivedAt !== undefined) {
          const current = row.materialized ? demote(row) : row;
          if (!catalogOnly) {
            records.invalidateDatabaseFacts(current);
          }
          if (
            current.preparedAcpMeta === undefined ||
            current.preparedRuntimeOwnership === undefined ||
            current.hasBoard === undefined
          ) {
            params.dirty.add(records.identity(current));
          }
          return;
        }
        params.dirty.add(records.identity(row));
      }
      if (change.scope === "config" && !change.factsInvalidated) {
        params.rows.forEach((row, id) => {
          if (
            !row.configDependency ||
            row.configDependency === "pinned" ||
            row.unresolvedDatabaseFacts ||
            row.pendingDatabaseFacts ||
            row.sharingEntry !== row.storedEntry ||
            row.entryAcquisitionPending === true ||
            (row.entryAcquisitionPending !== "config" && params.dirty.has(id))
          ) {
            row.entryAcquisitionPending = true;
            invalidate(row);
            return;
          }
          const current =
            row.entry?.archivedAt !== undefined && row.materialized ? demote(row) : row;
          current.databaseFactsRevision++;
          if (
            current.configDependency === "stored-title" &&
            !current.entryAcquisitionPending &&
            current.entry === current.storedEntry &&
            current.parents.size === 0 &&
            records.hasCurrentUnmaterializedFacts(current)
          ) {
            return;
          }
          current.entryAcquisitionPending = "config";
          params.dirty.add(id);
        });
      } else {
        for (const row of candidates) {
          invalidate(row);
        }
      }
    },
    setPageSize: (size: number) => {
      limit = Math.max(DEFAULT_ARCHIVED_MATERIALIZED_ROWS, size);
      trim();
    },
    retainRows(this: void) {
      const reader = Symbol("row read");
      return {
        update(ids: readonly string[]) {
          const pins = new Set(ids);
          setPins(reader, pins);
          limit = Math.max(limit, countArchives(pins));
          trim();
          trimLive();
        },
        release() {
          setPins(reader);
          limit = DEFAULT_ARCHIVED_MATERIALIZED_ROWS;
          for (const pins of readPins.values()) {
            limit = Math.max(limit, countArchives(pins));
          }
          trim();
          trimLive();
        },
      };
    },
    forget,
    clear() {
      materialized.clear();
      live.clear();
      readPins.clear();
      pinCounts.clear();
      evictable.clear();
      orderChanged = false;
    },
    retainLive(row: records.Row) {
      if (row.entry?.archivedAt === undefined) {
        touchLive(row, records.identity(row));
        trimLive();
      }
    },
    describe(row: records.Row | undefined) {
      if (row?.entry?.archivedAt === undefined) {
        if (row && records.ready(row)) {
          touchLive(row, records.identity(row));
          trimLive();
        }
        return row;
      }
      if (records.ready(row)) {
        const id = records.identity(row);
        materialized.set(id, ++recency);
        if (!pinCounts.has(id)) {
          evictable.delete(id);
          evictable.add(id);
        }
        trim();
      }
      return row;
    },
  };
}
