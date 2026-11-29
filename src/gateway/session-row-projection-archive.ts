import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveSessionPinnedHarnessId } from "../sessions/agent-harness-session-key.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import * as records from "./session-row-projection-record.js";

// Exact reads retain a small cache; larger list pages need their whole backfill window.
const DEFAULT_ARCHIVED_MATERIALIZED_ROWS = 100;

export function isColdArchivedSessionRow(row: records.Row) {
  return row.entry?.archivedAt !== undefined && !row.materialized;
}

/** Archived metadata outlives its bounded, reader-populated materialization cache. */
export function createSessionRowProjectionArchive(params: {
  rows: ReadonlyMap<string, records.Row>;
  indexes: {
    byParent: ReadonlyMap<string, Set<string>>;
    byKey: ReadonlyMap<string, Set<string>>;
  };
  dirty: Set<string>;
  publishFacts: (row: records.Row) => void;
  invalidateTranscript: (id: string) => void;
  put: (row: records.Row) => void;
  release: (id: string) => void;
  invalidateFacts: (row: records.Row) => void;
  config: () => records.Inputs["cfg"];
  context: () => Parameters<typeof records.readSessionRowLineage>[3];
  referenced: NonNullable<Parameters<typeof records.readSessionRowLineage>[4]>;
}) {
  const materialized = new Map<string, number>();
  const readPins = new Map<symbol, ReadonlySet<string>>();
  const pinCounts = new Map<string, number>();
  let evictable = new Set<string>();
  let orderChanged = false;
  let recency = 0;
  let limit = DEFAULT_ARCHIVED_MATERIALIZED_ROWS;
  function forget(id: string) {
    materialized.delete(id);
    evictable.delete(id);
  }
  function demote(row: records.Row): records.Row {
    const id = records.identity(row);
    forget(id);
    params.release(id);
    const cold = records.dematerialize(row);
    params.put(cold);
    // Eviction releases display custody, not unresolved database-fact preparation.
    if (cold.unresolvedDatabaseFacts === "category") {
      params.dirty.add(id);
    }
    return cold;
  }
  function trim() {
    if (materialized.size <= limit || evictable.size === 0) {
      return;
    }
    if (orderChanged) {
      // Rows released by readers keep the recency of their last display touch.
      // oxlint-disable-next-line unicorn/no-array-sort -- The spread creates a private array.
      const ordered = [...evictable].sort((a, b) => materialized.get(a)! - materialized.get(b)!);
      evictable = new Set(ordered);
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
        }
      }
    }
    readPins.set(reader, next);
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
            // Full refresh restores the builder's wire field order after incremental patches.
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
      // A new literal parent must wake children still indexed under its absent-row alias.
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
        // Cold children retain metadata/indices; both parents must drop stale child links.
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
      for (const row of candidates) {
        if (change.factsInvalidated) {
          params.invalidateFacts(row);
        }
        if (change.runtimeOwnershipChanged && resolveSessionPinnedHarnessId(row.entry)) {
          // Completed policy changes expire native ownership; queued work keeps accepted facts.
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
          // Catalog policy can expire native ownership while retaining ACP and Board facts.
          if (
            current.preparedAcpMeta === undefined ||
            current.preparedRuntimeOwnership === undefined ||
            current.hasBoard === undefined
          ) {
            params.dirty.add(records.identity(current));
          }
          continue;
        }
        params.dirty.add(records.identity(row));
        if (
          typeof change.scope !== "string" ||
          change.factsInvalidated ||
          ((change.scope === "config" || change.scope === "catalog") && row.entry?.fallbackNotice)
        ) {
          params.invalidateTranscript(records.identity(row));
        }
      }
    },
    setPageSize: (size: number) => {
      limit = Math.max(DEFAULT_ARCHIVED_MATERIALIZED_ROWS, size);
      trim();
    },
    // Disjoint prepared pages retain their own rows across worker and placement yields.
    retainRows(this: void) {
      const reader = Symbol("archive read");
      return {
        update(ids: readonly string[]) {
          const pins = new Set(ids);
          setPins(reader, pins);
          limit = Math.max(limit, pins.size);
          trim();
        },
        release() {
          setPins(reader);
          limit = DEFAULT_ARCHIVED_MATERIALIZED_ROWS;
          for (const pins of readPins.values()) {
            limit = Math.max(limit, pins.size);
          }
          trim();
        },
      };
    },
    forget,
    clear() {
      materialized.clear();
      readPins.clear();
      pinCounts.clear();
      evictable.clear();
      orderChanged = false;
    },
    describe(row: records.Row | undefined) {
      if (row?.entry?.archivedAt === undefined) {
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
