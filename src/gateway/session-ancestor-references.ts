import { createHash, randomUUID } from "node:crypto";
import type {
  SessionAncestorRef,
  SessionRow,
} from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import {
  SESSION_ROW_DELTA_MAX_ENTRIES,
  sessionRowIdentity,
  type SessionRowWire,
} from "../../packages/gateway-protocol/src/session-row-deltas.js";
import type { SessionEventRowsResetCause } from "../infra/diagnostic-rpc-types.js";
import {
  leastRecentlyUsedForAdmission,
  recordSessionEventRowReset,
  SESSION_EVENT_MAX_VECTOR_BYTES,
  type SessionEventRowBaseline,
  updateSessionEventRowRetention,
} from "./session-event-row-retention.js";
import {
  prepareSessionRowDeltaFields,
  type createSessionRowDeltaDiffer,
  type SessionRowDeltaFields,
} from "./session-row-delta-fields.js";
import { serializeSessionRow } from "./session-row-serialization.js";

const MAX_ROWS = 128;
const MAX_CONTENT_CHARS = 128 * 1024;
const EMPTY_HISTORY = {};

type PublicationFields = { identity: object; rows: WeakMap<SessionRow, SessionRowDeltaFields> };
const fixedFullRowBytes = new WeakMap<SessionRow, number>();

function fullRowByteLength(
  row: SessionRow,
  header: { key: string; agentId: string | undefined; version: number },
): number {
  let bytes = fixedFullRowBytes.get(row);
  if (bytes === undefined) {
    // Only version digits vary by history; remove the placeholder zero and null bytes.
    bytes =
      Buffer.byteLength(JSON.stringify({ ...header, version: 0, full: null })) -
      5 +
      Buffer.byteLength(serializeSessionRow(row));
    fixedFullRowBytes.set(row, bytes);
  }
  return bytes + String(header.version).length;
}

type DeliveredAncestor = { key: string; content: string; chars: number; revision: string };
type PreparedAncestor = {
  row: SessionRow;
  identity: string;
  content: string;
  chars: number;
  certified?: WeakRef<SessionRow>;
};
const preparedAncestors = new WeakMap<SessionRow, PreparedAncestor>();

/** Prepare immutable viewer content once, before consulting connection delivery history. */
export function prepareSessionAncestor(row: Readonly<SessionRow>) {
  const cached = preparedAncestors.get(row);
  if (cached) {
    return cached;
  }
  const serialized = JSON.stringify(row.snapshotAt === undefined ? row : { ...row, snapshotAt: 0 });
  const prepared: PreparedAncestor = {
    row,
    identity: JSON.stringify([row.agentId, row.key]),
    content: createHash("sha256").update(serialized).digest("base64url"),
    chars: serialized.length,
  };
  preparedAncestors.set(row, prepared);
  return prepared;
}

/** Connection-owned, bounded history of exactly the presented wire content. */
export class ConnectionSessionRows {
  readonly #rows = new Map<string, DeliveredAncestor>();
  #chars = 0;
  // Separate indexes preserve legacy ancestor admission order and wire-row LRU order.
  readonly #wireRows = new Map<string, SessionEventRowBaseline>();
  #wireVectors = 0;
  #wireBytes = 0;
  #version = 0;
  #lastMiss: { identity: string; version: number } | undefined;
  #history: object = EMPTY_HISTORY;

  get history(): object {
    return this.#history;
  }

  // One transition map belongs to one synchronous invalidation, never to retained state.
  #invalidateHistory(histories?: Map<object, object>): void {
    if (this.#version === 0 && this.#rows.size === 0) {
      this.#history = EMPTY_HISTORY;
      return;
    }
    let next = histories?.get(this.#history);
    if (!next) {
      next = {};
      histories?.set(this.#history, next);
    }
    this.#history = next;
  }

  clear(cause: SessionEventRowsResetCause = "close", histories?: Map<object, object>): void {
    recordSessionEventRowReset(cause, this.#wireVectors);
    updateSessionEventRowRetention(-this.#wireVectors, -this.#wireBytes);
    this.#wireRows.clear();
    this.#wireVectors = 0;
    this.#wireBytes = 0;
    this.#lastMiss = undefined;
    this.#rows.clear();
    this.#chars = 0;
    // Versions survive clearing, so even an empty socket may have a different history.
    this.#invalidateHistory(histories);
  }

  clearAncestors(histories?: Map<object, object>): void {
    if (this.#rows.size) {
      this.#rows.clear();
      this.#chars = 0;
      this.#invalidateHistory(histories);
    }
  }

  forget(key: string, histories?: Map<object, object>): void {
    if (this.#forget(key)) {
      this.#invalidateHistory(histories);
    }
  }

  retire(key: string, agentId: string | undefined, histories?: Map<object, object>): void {
    const identity = sessionRowIdentity(key, agentId);
    const previous = this.#wireRows.get(identity);
    const missed = this.#lastMiss?.identity === identity;
    if (previous?.fields) {
      const markerBytes =
        this.#wireRows.keys().next().value === identity ? 0 : 64 + 2 * identity.length;
      if (markerBytes) {
        this.#wireRows.set(identity, { version: previous.version, bytes: markerBytes });
      } else {
        this.#wireRows.delete(identity);
      }
      const delta = markerBytes - previous.bytes;
      this.#wireVectors--;
      this.#wireBytes += delta;
      updateSessionEventRowRetention(-1, delta);
    }
    if (missed) {
      this.#lastMiss = undefined;
    }
    if (this.#forget(key) || previous?.fields || missed) {
      this.#invalidateHistory(histories);
    }
  }

  #forget(key: string): boolean {
    let changed = false;
    for (const [identity, row] of this.#rows) {
      if (row.key === key) {
        this.#delete(identity);
        changed = true;
      }
    }
    return changed;
  }

  #delete(identity: string): void {
    const previous = this.#rows.get(identity);
    if (previous) {
      this.#chars -= previous.chars;
      this.#rows.delete(identity);
    }
  }

  #prepareRows(
    rows: SessionRow[],
    diff: ReturnType<typeof createSessionRowDeltaDiffer>,
    ancestors: ReturnType<typeof prepareSessionAncestor>[] | undefined,
    publication: PublicationFields | undefined,
  ) {
    const updates = new Map<string, SessionEventRowBaseline | undefined>();
    let count = this.#wireRows.size;
    let vectors = this.#wireVectors;
    let bytes = this.#wireBytes;
    let version = this.#version;
    let lastMiss = this.#lastMiss;
    let generations = 0;
    let evictions = 0;
    const encoded: Array<string | undefined> = [];
    const update = (identity: string, next: SessionEventRowBaseline | undefined) => {
      const previous = updates.has(identity) ? updates.get(identity) : this.#wireRows.get(identity);
      count += Number(Boolean(next)) - Number(Boolean(previous));
      vectors += Number(Boolean(next?.fields)) - Number(Boolean(previous?.fields));
      bytes += (next?.bytes ?? 0) - (previous?.bytes ?? 0);
      updates.delete(identity);
      updates.set(identity, next);
    };
    const wire = rows.map((row, index): SessionRowWire => {
      const identity = sessionRowIdentity(row.key, row.agentId);
      const previous = updates.has(identity) ? updates.get(identity) : this.#wireRows.get(identity);
      const previousFields = previous?.fields;
      const primary = index === 0;
      const header = { key: row.key, agentId: row.agentId, version: ++version };
      const missVersion = lastMiss?.identity === identity ? lastMiss.version : 0;
      const oldest =
        primary && !previous && (missVersion || count !== vectors)
          ? leastRecentlyUsedForAdmission(this.#wireRows, missVersion)
          : undefined;
      const victim =
        oldest && !ancestors?.some((ancestor) => ancestor.identity === oldest[0])
          ? oldest
          : undefined;
      if (!previous && !victim && count === SESSION_ROW_DELTA_MAX_ENTRIES) {
        if (primary) {
          lastMiss = { identity, version };
        }
        encoded.push(undefined);
        return { ...header, full: row, retain: false };
      }
      let fields = publication?.rows.get(row);
      if (!fields) {
        fields = prepareSessionRowDeltaFields(row, primary ? publication?.identity : undefined);
        publication?.rows.set(row, fields);
      }
      const sameGeneration =
        previousFields &&
        previousFields.fingerprints.get("sessionId") === fields.fingerprints.get("sessionId") &&
        previousFields.fingerprints.get("lifecycleRevision") ===
          fields.fingerprints.get("lifecycleRevision");
      const charge = 64 + 16 * fields.fieldCount + 2 * identity.length;
      const nextBytes = bytes - (previous?.bytes ?? 0) + charge;
      const needsRoom =
        (!previous && count === SESSION_ROW_DELTA_MAX_ENTRIES) ||
        nextBytes > SESSION_EVENT_MAX_VECTOR_BYTES;
      const eviction =
        needsRoom && victim && nextBytes - victim[1].bytes <= SESSION_EVENT_MAX_VECTOR_BYTES
          ? victim
          : undefined;
      const retain = !needsRoom || eviction !== undefined;
      let result: SessionRowWire | undefined;
      let encoding: string | undefined;
      if (retain && previous && sameGeneration) {
        const delta = diff(previousFields, fields, row);
        const patchHeader = { ...header, base: previous.version };
        const prefix = JSON.stringify(patchHeader).slice(0, -1);
        const prefixBytes = Buffer.byteLength(prefix);
        let serialized = delta.encoding;
        if (!serialized) {
          const json = JSON.stringify({ ...patchHeader, ...delta.patch });
          // Keep a view of the first encoding, not a second large body string.
          delta.encoding = serialized = {
            suffix: json.slice(prefix.length),
            utf8Bytes: Buffer.byteLength(json) - prefixBytes,
            headers: new Map([[prefix, json]]),
          };
        }
        const patchBytes = prefixBytes + serialized.utf8Bytes;
        // Each serialized member needs at least `"":0,` (five bytes), plus the outer braces.
        if (patchBytes < 5 * fields.fieldCount + 1 || patchBytes < fullRowByteLength(row, header)) {
          result = { ...patchHeader, ...delta.patch };
          encoding = serialized.headers.get(prefix);
          if (encoding === undefined) {
            encoding = `${prefix}${serialized.suffix}`;
            serialized.headers.set(prefix, encoding);
          }
        }
      }
      encoded.push(encoding);
      if (eviction) {
        update(eviction[0], undefined);
        evictions += Number(Boolean(eviction[1].fields));
      }
      if (previousFields && !sameGeneration) {
        generations++;
      } else if (previousFields && !retain) {
        evictions++;
      }
      if (retain || previous) {
        update(identity, retain ? { version, fields, bytes: charge } : undefined);
      }
      if (primary && !retain) {
        lastMiss = { identity, version };
      }
      return result ?? { ...header, full: row, ...(!retain ? { retain: false as const } : {}) };
    });
    return { wire, encoded, updates, vectors, bytes, version, lastMiss, generations, evictions };
  }

  #prepareAncestors(
    rows: ReturnType<typeof prepareSessionAncestor>[],
    revision = randomUUID(),
    requireWireBaseline = false,
  ) {
    const ancestorSessions: SessionRow[] = [];
    const ancestorSessionRefs: SessionAncestorRef[] = [];
    let updates: Map<string, DeliveredAncestor | undefined> | undefined;
    for (const prepared of rows) {
      const { row, identity, content, chars } = prepared;
      const snapshotAt = row.snapshotAt;
      const previous = this.#rows.get(identity);
      if (
        previous?.content === content &&
        snapshotAt !== undefined &&
        (!requireWireBaseline || this.#wireRows.get(identity)?.fields)
      ) {
        ancestorSessionRefs.push({
          key: row.key,
          sessionId: row.sessionId,
          agentId: row.agentId,
          revision: previous.revision,
          snapshotAt,
        });
        continue;
      }
      // Share within synchronous fanout without retaining idle rows' encoded bytes/field vectors.
      let certified = prepared.certified?.deref();
      if (certified?.ancestorRevision !== revision) {
        certified = { ...row, ancestorRevision: revision };
        prepared.certified = new WeakRef(certified);
      }
      if (requireWireBaseline) {
        prepareSessionRowDeltaFields(certified, undefined, row);
      }
      ancestorSessions.push(certified);
      (updates ??= new Map()).set(
        identity,
        snapshotAt !== undefined && chars <= MAX_CONTENT_CHARS
          ? { key: row.key, content, chars, revision }
          : undefined,
      );
    }
    return {
      ancestorSessions,
      ...(ancestorSessionRefs.length ? { ancestorSessionRefs } : {}),
      updates,
    };
  }

  /** Equal histories include both LRU orders, byte charges, certificates and wire versions. */
  prepareDelivery(
    row: SessionRow,
    ancestors: ReturnType<typeof prepareSessionAncestor>[] | undefined,
    revision = randomUUID(),
    diff?: ReturnType<typeof createSessionRowDeltaDiffer>,
    certifyAncestors = true,
    publication?: PublicationFields,
  ) {
    const ancestor = ancestors && this.#prepareAncestors(ancestors, revision, Boolean(diff));
    const rows =
      diff &&
      this.#prepareRows([row, ...(ancestor?.ancestorSessions ?? [])], diff, ancestors, publication);
    return {
      ancestor,
      rows,
      key: row.key,
      certifyAncestors,
      before: this.#history,
      // A socket retains only this token, never the publication's payload or plan.
      after: {},
    };
  }

  deliver(plan: ReturnType<ConnectionSessionRows["prepareDelivery"]>): void {
    const unchanged = this.#history === plan.before;
    const { rows, ancestor } = plan;
    if (rows) {
      const previousCount = this.#wireVectors;
      const previousBytes = this.#wireBytes;
      for (const [identity, next] of rows.updates) {
        this.#wireRows.delete(identity);
        if (next) {
          this.#wireRows.set(identity, next);
        }
      }
      this.#wireBytes = rows.bytes;
      this.#wireVectors = rows.vectors;
      this.#version = rows.version;
      this.#lastMiss = rows.lastMiss;
      if (rows.vectors !== previousCount || rows.bytes !== previousBytes) {
        updateSessionEventRowRetention(rows.vectors - previousCount, rows.bytes - previousBytes);
      }
      recordSessionEventRowReset("generation", rows.generations);
      recordSessionEventRowReset("evicted", rows.evictions);
    }
    this.#forget(plan.key);
    if (!plan.certifyAncestors) {
      for (const row of ancestor?.ancestorSessions ?? []) {
        this.#forget(row.key);
      }
    } else if (ancestor?.updates) {
      for (const [identity, row] of ancestor.updates) {
        this.#delete(identity);
        if (row) {
          this.#rows.set(identity, row);
          this.#chars += row.chars;
        }
      }
      while (this.#rows.size > MAX_ROWS || this.#chars > MAX_CONTENT_CHARS) {
        this.#delete(this.#rows.keys().next().value!);
      }
    }
    if (this.#version === 0 && this.#rows.size === 0) {
      this.#history = EMPTY_HISTORY;
    } else {
      // Serialization can reenter delivery; changed retained state must stay separate.
      this.#history = unchanged ? plan.after : {};
    }
  }
}
