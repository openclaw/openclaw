import { hash } from "node:crypto";
import { registerRuntimeConfigSnapshotPreparer } from "../../config/runtime-snapshot.js";
import {
  encodeLocalTexts,
  localEmbeddingsEnabled,
  similarity,
  type EmbeddingFailure,
} from "../../embeddings/local.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { onSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../../sessions/session-row-changes.js";
import { identity as rowId, type Row } from "../session-row-projection-record.js";
import type { SelectionRow } from "../session-row-selection-facts.js";
import { deriveSessionTitle } from "../session-utils-core.js";
import { resolveGatewaySessionDisplayName } from "../session-utils-display.js";

export function sessionSearchTitle({ key, entry }: SelectionRow) {
  return deriveSessionTitle(entry, undefined, resolveGatewaySessionDisplayName(key, entry));
}

export class RelatedSearchError extends Error {
  constructor(readonly reason: EmbeddingFailure) {
    super("Related chat search is unavailable");
  }
}

function eligible(row: SelectionRow) {
  return !row.entry.incognito && !isIncognitoSessionKey(row.key);
}

async function documents(rows: SelectionRow[], signal: AbortSignal, failed?: Set<string>) {
  const { readSearchTexts } = await import("./sessions-search-projected.js");
  const stores = new Map(
    rows.map((row) => [row.storeTarget.storePath, { target: row.storeTarget }]),
  );
  const parts = await readSearchTexts(stores, rows, true, signal, failed).catch(() => {
    signal.throwIfAborted();
    throw new RelatedSearchError("documents");
  });
  for (const [row, texts] of parts) {
    const title = sessionSearchTitle(row)?.slice(0, 256);
    if (title && texts) {
      texts[0] = title + "\n" + texts[0];
    }
  }
  return parts;
}

type Indexed = { digest: string; vectors: Float32Array[] };

export function createRelatedIndex(
  rows: ReadonlyMap<string, Row>,
  byKey: ReadonlyMap<string, ReadonlySet<string>>,
  enabled: () => boolean,
  waitForPostReadyWork?: () => Promise<void>,
) {
  const cache = new Map<string, Indexed>();
  const rebuilding = new Set<string>();
  const watchers = new Map<
    AbortSignal,
    { ids: Set<string>; notify: (row: SelectionRow) => void }
  >();
  function unwatch(this: AbortSignal) {
    watchers.delete(this);
    this.removeEventListener("abort", unwatch);
  }
  function finishRebuild(id: string, row?: SelectionRow) {
    if (!rebuilding.delete(id)) {
      return;
    }
    for (const [connection, watcher] of watchers) {
      if (watcher.ids.delete(id)) {
        if (!watcher.ids.size) {
          unwatch.call(connection);
        }
        if (row) {
          watcher.notify(row);
        }
      }
    }
  }
  const pending = new Set<string>();
  const changed = new Set<string>();
  let unreadable = new Set<string>();
  let full = true;
  let active: AbortController | undefined;
  let timer: NodeJS.Timeout | undefined;
  let failure: EmbeddingFailure | undefined;

  function clear() {
    clearTimeout(timer);
    timer = undefined;
    active?.abort();
    active = undefined;
    cache.clear();
    for (const id of rebuilding) {
      finishRebuild(id);
    }
    pending.clear();
    changed.clear();
    unreadable = new Set<string>();
    full = true;
    failure = undefined;
  }
  function schedule(delay = 200) {
    if (!timer && !active && failure !== "platform" && enabled()) {
      timer = setTimeout(() => {
        timer = undefined;
        void drain();
      }, delay);
      timer.unref();
    }
  }
  function select(ids: Iterable<string>) {
    const result: SelectionRow[] = [];
    for (const id of ids) {
      const row = rows.get(id);
      const entry = row?.entry ?? row?.storedEntry;
      if (row && entry?.sessionId) {
        const target = { ...row, entry };
        if (eligible(target)) {
          pending.add(id);
          result.push(target);
          continue;
        }
      }
      pending.delete(id);
      finishRebuild(id);
      cache.delete(id);
    }
    return result;
  }
  async function index(group: SelectionRow[], signal: AbortSignal, failed: Set<string>) {
    if (!group.length) {
      return;
    }
    const inputs = await documents(group, signal, failed);
    for (const row of group) {
      signal.throwIfAborted();
      const id = rowId(row);
      if (!failed.has(row.key)) {
        await indexRow(row, inputs.get(row), signal);
        signal.throwIfAborted();
      }
      pending.delete(id);
    }
  }
  async function indexRow(
    row: SelectionRow,
    parts: string[] | null | undefined,
    signal: AbortSignal,
  ) {
    const id = rowId(row);
    const current = () => !changed.has(row.key) && rows.has(id);
    if (!current()) {
      return;
    }
    if (parts === null) {
      rebuilding.add(id);
      cache.delete(id);
      return;
    }
    if (!parts?.length) {
      finishRebuild(id);
      cache.delete(id);
      return;
    }
    const digest = hash("sha256", JSON.stringify(parts));
    if (cache.get(id)?.digest === digest) {
      return;
    }
    cache.delete(id);
    const batch = await encodeLocalTexts(parts, {
      signal,
      background: true,
      onUnavailable: (reason) => {
        failure = reason;
      },
    });
    signal.throwIfAborted();
    if (!batch) {
      throw new RelatedSearchError(failure ?? "unavailable");
    }
    if (current()) {
      cache.set(id, { digest, vectors: batch.vectors });
      finishRebuild(id, row);
    }
  }
  async function drain() {
    if (!enabled() || !localEmbeddingsEnabled()) {
      clear();
      return;
    }
    active = new AbortController();
    const { signal } = active;
    failure = undefined;
    unreadable = new Set<string>();
    try {
      await waitForPostReadyWork?.();
      signal.throwIfAborted();
      if (full) {
        pending.clear();
        for (const id of rebuilding) {
          if (!rows.has(id)) {
            finishRebuild(id);
          }
        }
        for (const id of cache.keys()) {
          if (!rows.has(id)) {
            cache.delete(id);
          }
        }
        const updated = (id: string) => {
          const row = rows.get(id);
          return row?.entry?.updatedAt ?? row?.storedEntry?.updatedAt ?? 0;
        };
        for (const id of Array.from(rows.keys()).toSorted((a, b) => updated(b) - updated(a))) {
          pending.add(id);
        }
      }
      full = false;
      while (pending.size || changed.size) {
        const ids: string[] = [];
        if (changed.size) {
          for (const key of changed) {
            changed.delete(key);
            ids.push(...(byKey.get("key:" + key) ?? []));
            if (ids.length >= 16) {
              break;
            }
          }
        } else {
          for (const id of pending) {
            ids.push(id);
            if (ids.length === 16) {
              break;
            }
          }
        }
        await index(select(ids), signal, unreadable);
        signal.throwIfAborted();
      }
      for (const key of unreadable) {
        changed.add(key);
      }
    } catch (error) {
      if (!signal.aborted) {
        failure = error instanceof RelatedSearchError ? error.reason : "documents";
        full = true;
      }
    } finally {
      if (!signal.aborted) {
        active = undefined;
        if (full || changed.size) {
          schedule(failure || unreadable.size ? 30_000 : 0);
        }
      }
    }
  }
  const stopConfig = registerRuntimeConfigSnapshotPreparer((config) => {
    if (!localEmbeddingsEnabled(config)) {
      clear();
    } else if (full) {
      queueMicrotask(() => schedule(0));
    }
  });
  const stopRows = sessionChanges.subscribeProjection((change) => {
    if (!enabled()) {
      clear();
      return;
    }
    if ("sessionKey" in change) {
      if (!sessionChangeScopeAffectsStoredRows(change)) {
        return;
      }
      changed.add(change.sessionKey);
      if (change.facts?.kind === "removed") {
        forget(change.sessionKey);
      }
    } else if (change.scope === "config" || sessionChangeScopeAffectsStoredRows(change)) {
      full = true;
    } else {
      return;
    }
    schedule();
  });
  function forget(key: string) {
    for (const id of byKey.get("key:" + key) ?? []) {
      pending.delete(id);
      finishRebuild(id);
      cache.delete(id);
    }
  }
  const stopIdentity = onSessionIdentityMutation(({ kind, previous }) => {
    if (kind === "create" || !enabled()) {
      return;
    }
    for (const key of previous.sessionKeys) {
      forget(key);
      changed.add(key);
    }
    schedule();
  });
  schedule(0);
  return {
    watchRebuilds(
      connection: AbortSignal,
      candidates: SelectionRow[],
      notify: (row: SelectionRow) => void,
    ) {
      if (!rebuilding.size || connection.aborted) {
        return;
      }
      unwatch.call(connection);
      const ids = new Set<string>();
      for (const row of candidates) {
        const id = rowId(row);
        if (rebuilding.has(id) && eligible(row)) {
          ids.add(id);
        }
      }
      if (ids.size) {
        watchers.set(connection, { ids, notify });
        connection.addEventListener("abort", unwatch, { once: true });
      }
    },
    remove(id: string) {
      finishRebuild(id);
      pending.delete(id);
      cache.delete(id);
      const row = rows.get(id);
      if (row && enabled()) {
        changed.add(row.key);
        schedule();
      }
    },
    dispose() {
      stopConfig();
      stopRows();
      stopIdentity();
      clear();
    },
    async search(query: string, candidates: SelectionRow[], signal: AbortSignal) {
      const unfinished = () =>
        candidates.some(
          (row) =>
            eligible(row) &&
            (pending.has(rowId(row)) || (changed.has(row.key) && !unreadable.has(row.key))),
        );
      const indexing = () => !failure && (full || unfinished());
      if (!enabled() || !localEmbeddingsEnabled() || !candidates.some(eligible)) {
        return { rows: [], indexing: false };
      }
      const wasIndexing = indexing();
      const miss = () => {
        if (failure && unfinished()) {
          throw new RelatedSearchError(failure);
        }
        if (candidates.some(({ key }) => unreadable.has(key))) {
          throw new RelatedSearchError("documents");
        }
        return { rows: [], indexing: wasIndexing || indexing() };
      };
      if (!candidates.some((row) => eligible(row) && cache.has(rowId(row)))) {
        if (full) {
          schedule(0);
        }
        return miss();
      }
      let reason: EmbeddingFailure = "unavailable";
      const batch = await encodeLocalTexts([query], {
        signal,
        onUnavailable: (r) => {
          reason = r;
        },
      });
      signal.throwIfAborted();
      if (!batch) {
        throw new RelatedSearchError(reason);
      }
      let best = 0.566;
      let hit: SelectionRow | undefined;
      for (const row of candidates) {
        const entry = eligible(row) && cache.get(rowId(row));
        if (!entry) {
          continue;
        }
        for (const vector of entry.vectors) {
          const score = similarity(batch.vectors[0]!, vector);
          if (score > best || (!hit && score === best)) {
            best = score;
            hit = row;
          }
        }
      }
      if (hit) {
        const parts = (await documents([hit], signal)).get(hit);
        if (parts && cache.get(rowId(hit))?.digest === hash("sha256", JSON.stringify(parts))) {
          return { rows: [hit], indexing: wasIndexing || indexing() };
        }
        cache.delete(rowId(hit));
        changed.add(hit.key);
        schedule();
      }
      return miss();
    },
  };
}
