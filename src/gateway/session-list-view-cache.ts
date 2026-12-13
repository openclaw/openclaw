import { emitTrustedDiagnosticEvent } from "../infra/diagnostic-events.js";
import { serializedJsonArrayBytes } from "./serialized-json.js";
import type { SessionEntrySelection, SessionListFilteredEntries } from "./session-list-filters.js";
import { captureSessionRowGeneration, type SessionRowGeneration } from "./session-row-identity.js";
import {
  registerSerializedSessionRow,
  serializeSessionRow,
  sessionRowEncodingBytes,
} from "./session-row-serialization.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

// Selection and presentation have separate keys: 512 slots cover 256 complete queries.
const MAX_VIEWS = 512;
const MAX_ESTIMATED_BYTES = 32 * 1024 * 1024;
const ROW_HISTORY_LIMIT = 32;
let retainedViews = 0;
let retainedRefs = 0;
let retainedBytes = 0;
let retentionReportPending = false;

function scheduleRetentionReport() {
  if (retentionReportPending) {
    return;
  }
  retentionReportPending = true;
  setImmediate(() => {
    retentionReportPending = false;
    emitTrustedDiagnosticEvent({
      type: "sessions.list.retention",
      views: retainedViews,
      refs: retainedRefs,
      estimatedBytes: retainedBytes,
    });
  }).unref();
}

function selectionEntryRefs(value: SessionEntrySelection | SessionListFilteredEntries) {
  return value.entries.length + ("ownerEntries" in value ? value.ownerEntries.length : 0);
}

function selectionRefs(value: SessionEntrySelection | SessionListFilteredEntries) {
  return (
    selectionEntryRefs(value) +
    value.ownerFacet.length +
    (value.ownerSessionCounts?.length ?? 0) +
    (value.ownerSessionProfiles?.size ?? 0) +
    (value.people?.length ?? 0)
  );
}

class SelectionPartitions extends Map<object, SessionListFilteredEntries> {
  refs = 0;
  entryRefs = 0;

  override set(key: object, value: SessionListFilteredEntries) {
    const previous = this.get(key);
    this.refs += selectionRefs(value) - (previous ? selectionRefs(previous) : 0);
    this.entryRefs += selectionEntryRefs(value) - (previous ? selectionEntryRefs(previous) : 0);
    return super.set(key, value);
  }

  override delete(key: object) {
    const previous = this.get(key);
    if (previous) {
      this.refs -= selectionRefs(previous);
      this.entryRefs -= selectionEntryRefs(previous);
    }
    return super.delete(key);
  }
}

export function retainCurrentSessionListPartitions(
  retained: Map<object, SessionListFilteredEntries>,
  partitions: Iterable<{ revision: object; invitedRevision?: object; entries: { size: number } }>,
  invited?: boolean,
) {
  // Only current nonempty partitions can be reused. Retire obsolete values and
  // their charges together, without waiting for revision tokens to be collected.
  const revisions = new Set<object>();
  for (const partition of partitions) {
    if (partition.entries.size) {
      revisions.add((invited && partition.invitedRevision) || partition.revision);
    }
  }
  for (const revision of retained.keys()) {
    if (!revisions.has(revision)) {
      retained.delete(revision);
    }
  }
}

/** Aggregate count and runtime-membership facts from admitted partitions. */
export function mergeSessionListOwnerCounts(parts: SessionListFilteredEntries[]) {
  const counts = new Map<
    string,
    NonNullable<SessionEntrySelection["ownerSessionCounts"]>[number]
  >();
  const ownerSessionProfiles = new Map<string, string>();
  for (const part of parts) {
    for (const count of part.ownerSessionCounts ?? []) {
      const combined = counts.get(count.profileId);
      if (combined) {
        combined.open += count.open;
      } else {
        counts.set(count.profileId, { ...count });
      }
    }
    part.ownerSessionProfiles?.forEach((profileId, key) =>
      ownerSessionProfiles.set(key, profileId),
    );
  }
  return {
    ownerSessionProfiles,
    ownerSessionCounts: [...counts.values()].toSorted((a, b) =>
      a.profileId.localeCompare(b.profileId),
    ),
  };
}

export type SessionListView = {
  key: string;
  refs: number;
  bytes: number;
  historyRefs: number;
  encodedBytes?: number;
  rows?: GatewaySessionRow[];
  rowHistory?: SessionRowGeneration[];
  conditional?: boolean;
  selection?: SessionEntrySelection;
  rowKeys?: Set<string>;
  selectedAt?: number;
  activityExpiresAt?: number;
  invited?: boolean;
  partitions?: SelectionPartitions;
};

function hasRowBaseline(view: SessionListView): boolean {
  return view.conditional === true && (view.rows !== undefined || Boolean(view.rowHistory?.length));
}

/** The publication owns admission, recency, accounting and retirement of every list view. */
export class SessionListViewCache {
  private readonly lists = new Map<string, SessionListView>();
  private readonly selections = new Set<SessionListView>();
  private readonly rowViews = new Map<string, Set<SessionListView>>();
  private rowEncodings = new WeakMap<
    GatewaySessionRow,
    { refs: number; bytes: number; extraBytes: number; factBytes: number }
  >();
  private bytes = 0;
  private refs = 0;

  values() {
    return this.lists.values();
  }

  accountsForRowEncoding(row: GatewaySessionRow) {
    return this.rowEncodings.has(row);
  }

  invalidateSelections(invitedOnly = false) {
    // Release obsolete entries even without another read; each populated view retires once.
    for (const view of this.selections) {
      if (invitedOnly && !view.invited) {
        continue;
      }
      view.selection = undefined;
      this.update(view);
    }
  }

  invalidateRows(key?: string) {
    for (const view of key === undefined ? this.lists.values() : (this.rowViews.get(key) ?? [])) {
      this.retireRows(view);
    }
  }

  hasRowBaselines() {
    for (const view of this.lists.values()) {
      if (hasRowBaseline(view)) {
        return true;
      }
    }
    return false;
  }

  get(key: string): SessionListView {
    let view = this.lists.get(key);
    if (view) {
      this.lists.delete(key);
      this.lists.set(key, view);
      return view;
    }
    view = { key, refs: 0, bytes: 0, historyRefs: 0 };
    this.lists.set(key, view);
    retainedViews++;
    this.update(view);
    return view;
  }

  partitions(view: SessionListView) {
    return (view.partitions ??= new SelectionPartitions());
  }

  retireRows(view: SessionListView) {
    this.releaseRowKeys(view);
    if (view.rows && this.lists.get(view.key) === view) {
      this.releaseRowEncodings(view.rows);
    }
    if (view.conditional && view.rows) {
      this.retainRows(view, view.rows);
    }
    view.rows = undefined;
    view.encodedBytes = 0;
    this.update(view);
  }

  setRows(
    view: SessionListView,
    rows: GatewaySessionRow[],
    conditional: boolean,
    sharedBytes = 0,
    extraRowEncodingBytes?: (row: GatewaySessionRow) => number,
  ) {
    const retained = this.lists.get(view.key) === view;
    this.releaseRowKeys(view);
    if (retained && view.rows) {
      this.releaseRowEncodings(view.rows);
    }
    view.conditional ||= conditional;
    if (view.conditional && view.rows && view.rows !== rows) {
      this.retainRows(view, view.rows);
    }
    view.rows = rows;
    view.rowKeys = retained ? new Set() : undefined;
    view.encodedBytes =
      (retained ? this.retainRowEncodings(rows, view.rowKeys!, extraRowEncodingBytes) : 0) +
      serializedJsonArrayBytes(rows) +
      sharedBytes;
    for (const key of view.rowKeys ?? []) {
      let views = this.rowViews.get(key);
      if (!views) {
        this.rowViews.set(key, (views = new Set()));
      }
      views.add(view);
    }
    this.update(view);
  }

  private releaseRowKeys(view: SessionListView) {
    // Membership must retire with rows, including replacement and eviction;
    // otherwise the reverse index retains dead views and repeats invalidation.
    for (const key of view.rowKeys ?? []) {
      const views = this.rowViews.get(key);
      views?.delete(view);
      if (views?.size === 0) {
        this.rowViews.delete(key);
      }
    }
    view.rowKeys = undefined;
  }

  private retainRowEncodings(
    rows: GatewaySessionRow[],
    keys: Set<string>,
    extraBytes?: (row: GatewaySessionRow) => number,
  ) {
    let bytes = 0;
    for (const row of rows) {
      keys.add(row.key);
      let encoding = this.rowEncodings.get(row);
      if (encoding) {
        encoding.refs++;
        // Each view reports its full cost; the cache charges shared row strings once.
        this.bytes -= encoding.bytes;
        retainedBytes -= encoding.bytes;
      } else {
        encoding = { refs: 1, bytes: sessionRowEncodingBytes(row), extraBytes: 0, factBytes: 0 };
        this.rowEncodings.set(row, encoding);
      }
      // Keep the per-view charge fixed. Later row/fact encodings belong to the
      // shared lifetime, including after the view that prepared them retires.
      encoding.factBytes = extraBytes?.(row) ?? encoding.factBytes;
      const extra = encoding.factBytes + sessionRowEncodingBytes(row) - encoding.bytes;
      const added = extra - encoding.extraBytes;
      this.bytes += added;
      retainedBytes += added;
      encoding.extraBytes = extra;
      bytes += encoding.bytes;
    }
    return bytes;
  }

  private releaseRowEncodings(rows: GatewaySessionRow[]) {
    for (const row of rows) {
      const encoding = this.rowEncodings.get(row)!;
      if (--encoding.refs === 0) {
        this.rowEncodings.delete(row);
        this.bytes -= encoding.extraBytes;
        retainedBytes -= encoding.extraBytes;
      } else {
        this.bytes += encoding.bytes;
        retainedBytes += encoding.bytes;
      }
    }
  }

  private retainRows(view: SessionListView, rows: GatewaySessionRow[]) {
    const history = (view.rowHistory ??= []);
    history.push(captureSessionRowGeneration(rows));
    view.historyRefs += rows.length;
  }

  private retireOldestGeneration(view: SessionListView) {
    const refs = view.rowHistory!.shift()!.ids.length;
    const bytes = refs * 8 + 160;
    view.historyRefs -= refs;
    view.refs -= refs;
    this.refs -= refs;
    retainedRefs -= refs;
    view.bytes -= bytes;
    this.bytes -= bytes;
    retainedBytes -= bytes;
    emitTrustedDiagnosticEvent({
      type: "sessions.list.baseline.retired",
      cause: "history-evicted",
    });
  }

  update(view: SessionListView) {
    // A single oversized response is served but not retained, including later work
    // on its ephemeral view. This also covers admission evicting the view itself.
    if (this.lists.get(view.key) !== view) {
      return;
    }
    if (view.selection) {
      this.selections.add(view);
    } else {
      this.selections.delete(view);
    }
    const rowRefs = (view.rows?.length ?? 0) + view.historyRefs;
    const entryRefs =
      (view.selection ? selectionRefs(view.selection) : 0) + (view.partitions?.refs ?? 0);
    const pairRefs =
      (view.selection ? selectionEntryRefs(view.selection) : 0) + (view.partitions?.entryRefs ?? 0);
    const refs = rowRefs + entryRefs;
    // Selection vectors reference pairs owned by the selection index; charge their
    // slots, not another pair per view. Facet/map records retain the larger estimate.
    // Shared current row strings are discounted separately.
    const bytes =
      1024 +
      view.key.length * 2 +
      rowRefs * 8 +
      // Charge both membership directions, conservatively including shared key buckets.
      (view.rowKeys?.size ?? 0) * 96 +
      pairRefs * 8 +
      (entryRefs - pairRefs) * 48 +
      (view.partitions?.size ?? 0) * 64 +
      (view.rowHistory?.length ?? 0) * 160 +
      (view.encodedBytes ?? 0);
    retainedRefs += refs - view.refs;
    this.refs += refs - view.refs;
    retainedBytes += bytes - view.bytes;
    this.bytes += bytes - view.bytes;
    view.refs = refs;
    view.bytes = bytes;
    if (
      this.bytes > MAX_ESTIMATED_BYTES &&
      view.selection?.ownerSessionCounts &&
      view.partitions?.size
    ) {
      // Retire count acceleration before displacing conditional sidebar baselines.
      view.partitions = undefined;
      this.update(view);
      return;
    }
    if ((view.rowHistory?.length ?? 0) > ROW_HISTORY_LIMIT) {
      this.retireOldestGeneration(view);
    }
    if (
      view.bytes -
        (view.historyRefs - (view.rowHistory?.at(-1)?.ids.length ?? 0)) * 8 -
        Math.max(0, (view.rowHistory?.length ?? 0) - 1) * 160 >
      MAX_ESTIMATED_BYTES
    ) {
      this.remove(view);
    }
    while (this.lists.size > MAX_VIEWS || this.bytes > MAX_ESTIMATED_BYTES) {
      // Retire optional count partitions, then old comparison witnesses, before whole views.
      // Keep its newest generation even while current rows await reconstruction.
      let history: SessionListView | undefined;
      if (this.lists.size <= MAX_VIEWS) {
        for (const candidate of this.lists.values()) {
          if (candidate.selection?.ownerSessionCounts && candidate.partitions?.size) {
            candidate.partitions = undefined;
            this.update(candidate);
            return;
          }
          if (!history && (candidate.rowHistory?.length ?? 0) > 1) {
            history = candidate;
          }
        }
      }
      if (history) {
        this.retireOldestGeneration(history);
        continue;
      }
      const oldest = this.lists.values().next().value!;
      this.remove(oldest);
    }
    scheduleRetentionReport();
  }

  private remove(view: SessionListView) {
    this.releaseRowKeys(view);
    if (view.rows) {
      this.releaseRowEncodings(view.rows);
    }
    if (hasRowBaseline(view)) {
      emitTrustedDiagnosticEvent({
        type: "sessions.list.baseline.retired",
        cause: "view-evicted",
      });
    }
    this.lists.delete(view.key);
    this.selections.delete(view);
    this.bytes -= view.bytes;
    retainedBytes -= view.bytes;
    retainedRefs -= view.refs;
    this.refs -= view.refs;
    retainedViews--;
    scheduleRetentionReport();
  }

  clear() {
    retainedRefs -= this.refs;
    retainedViews -= this.lists.size;
    retainedBytes -= this.bytes;
    this.bytes = 0;
    this.refs = 0;
    this.lists.clear();
    this.selections.clear();
    this.rowViews.clear();
    this.rowEncodings = new WeakMap();
    scheduleRetentionReport();
  }
}

/** Immutable row identities own field preparation; fact indexes stay response-local. */
function createSessionRowFactSharing<T extends GatewaySessionRow>() {
  // Negative numbers encode a leading run [0, -rows); nonnegative numbers are singletons.
  type Fact = { encoded: string; fact: Partial<T>; rows: number | number[] };
  const prepared = new WeakMap<
    T,
    {
      facts: Fact[];
      bytes: number;
      rawBytes: number;
      packed?: {
        row: GatewaySessionRow;
        fields: Fact[];
        prefix?: { json: string; utf8Bytes: number; retainedBytes: number };
      };
    }
  >();
  const share = (sessions: T[]) => {
    // Empty and single-row deltas cannot share facts; keep their prepared wire rows.
    if (sessions.length < 2) {
      return { sessions, sharedFacts: [] };
    }
    type SharedFact = { fact: Partial<T>; rows: number | number[] };
    const candidates = new Map<string, Fact>();
    // oxlint-disable-next-line unicorn/no-new-array -- Fill one slot per input without growing the page vector.
    const rows = new Array<GatewaySessionRow>(sessions.length);
    const fieldCounts = new Uint32Array(sessions.length);
    const fields: Fact[][] = [];
    const referenceCounts = new Uint32Array(sessions.length);
    const required = (row: T): GatewaySessionRow => {
      const { key, kind, updatedAt, sessionId, rowMode } = row;
      return { key, kind, updatedAt, sessionId, rowMode };
    };
    // Capture aliases before any occurrence publishes a new packing layout.
    const previousRows = sessions.map((row, index) => {
      let retained = prepared.get(row);
      rows[index] = retained?.packed?.row ?? required(row);
      let facts = retained?.facts;
      if (!facts) {
        facts = [];
        let bytes = 0;
        for (const field in row) {
          const value = row[field];
          // Keep required fields and the projection marker readable without expanding the table.
          if (
            value === undefined ||
            ["key", "kind", "updatedAt", "sessionId", "rowMode"].includes(field)
          ) {
            continue;
          }
          const fact: Partial<T> = {};
          fact[field] = value;
          const encoded = JSON.stringify(fact);
          facts.push({ encoded, fact, rows: 0 });
          bytes += encoded.length * 2;
        }
        // Reserve a possible singleton delta without retaining its unused raw JSON.
        // Each optional one-field object contributes its property and one comma.
        const rawBytes = JSON.stringify(rows[index]).length * 2 + bytes - facts.length * 2;
        retained = { facts, bytes, rawBytes };
        prepared.set(row, retained);
      }
      // oxlint-disable-next-line typescript/prefer-for-of -- Avoid per-row iterator allocation while packing the page.
      for (let factIndex = 0; factIndex < facts.length; factIndex++) {
        const fact = facts[factIndex]!;
        const candidate = candidates.get(fact.encoded);
        if (candidate) {
          if (typeof candidate.rows === "number") {
            if (candidate.rows === -index) {
              candidate.rows--;
            } else {
              candidate.rows =
                candidate.rows < 0
                  ? Array.from({ length: -candidate.rows }, (_, i) => i)
                  : [candidate.rows];
              candidate.rows.push(index);
            }
          } else {
            candidate.rows.push(index);
          }
        } else {
          fact.rows = index === 0 ? -1 : index;
          candidates.set(fact.encoded, fact);
        }
      }
      return retained?.packed;
    });
    // Compare each response-local layout against the immutable source's last packed row.
    // Copy only the matching singleton prefix when that layout actually changes.
    const writable = (index: number, complete = false) => {
      const previous = previousRows[index];
      let row = rows[index]!;
      if (previous && row === previous.row) {
        row = required(sessions[index]!);
        const prefix =
          complete && previous.fields.length === fieldCounts[index]
            ? previous.fields
            : previous.fields.slice(0, fieldCounts[index]);
        for (const field of prefix) {
          Object.assign(row, field.fact);
        }
        fields[index] = prefix;
        rows[index] = row;
      }
      return row;
    };
    // Facts with the same recipients share one reference, including common scalar defaults.
    const groups = new Map<number | string, SharedFact>();
    for (const candidate of candidates.values()) {
      let recipients = candidate.rows;
      // Recipient scratch belongs to this response, never to the retained row facts.
      candidate.rows = 0;
      if (typeof recipients === "number" && recipients >= -1) {
        recipients = Math.max(0, recipients);
        const previous = previousRows[recipients];
        if (
          !previous ||
          rows[recipients] !== previous.row ||
          previous.fields[fieldCounts[recipients]!] !== candidate
        ) {
          Object.assign(writable(recipients), candidate.fact);
          (fields[recipients] ??= []).push(candidate);
        }
        fieldCounts[recipients]!++;
        continue;
      }
      // Sparse recipients cannot cover a leading run without a gap.
      const key = typeof recipients === "number" ? recipients : recipients.join(",");
      const group = groups.get(key);
      if (group) {
        Object.assign(group.fact, candidate.fact);
      } else {
        groups.set(key, { fact: { ...candidate.fact }, rows: recipients });
      }
    }
    const sharedFacts: Partial<T>[] = [];
    for (const group of groups.values()) {
      const reference = sharedFacts.push(group.fact) - 1;
      const count = typeof group.rows === "number" ? -group.rows : group.rows.length;
      for (let offset = 0; offset < count; offset++) {
        const index = typeof group.rows === "number" ? offset : group.rows[offset]!;
        const position = referenceCounts[index]!++;
        const previous = previousRows[index];
        if (
          previous &&
          rows[index] === previous.row &&
          previous.row.sharedFacts?.[position] === reference
        ) {
          continue;
        }
        const row = writable(index, true);
        (row.sharedFacts ??= previous?.row.sharedFacts?.slice(0, position) ?? []).push(reference);
      }
    }
    for (let index = 0; index < rows.length; index++) {
      const previous = previousRows[index];
      const references = referenceCounts[index]!;
      if (
        previous &&
        rows[index] === previous.row &&
        (previous.fields.length !== fieldCounts[index] ||
          (previous.row.sharedFacts?.length ?? 0) !== references)
      ) {
        const row = writable(index, true);
        if (references > 0) {
          row.sharedFacts = previous.row.sharedFacts!.slice(0, references);
        }
      }
      const row = rows[index]!;
      if (row !== previous?.row) {
        const currentFields = fields[index] ?? [];
        const sameKeys =
          previous &&
          currentFields.length === previous.fields.length &&
          currentFields.every((field, i) => field === previous.fields[i]) &&
          Boolean(row.sharedFacts) === Boolean(previous.row.sharedFacts);
        let prefix: NonNullable<typeof previous>["prefix"];
        if (sameKeys && row.sharedFacts) {
          // Packing appends numeric fact indexes last. All preceding fields and their
          // order still belong to the same immutable source; only replace that array.
          if (previous.prefix === undefined) {
            const encoded = serializeSessionRow(previous.row);
            const json = encoded.slice(0, encoded.lastIndexOf("["));
            previous.prefix = {
              json,
              utf8Bytes: Buffer.byteLength(json),
              retainedBytes: encoded.length * 2,
            };
          }
          prefix = previous.prefix;
          const suffix = JSON.stringify(row.sharedFacts) + "}";
          registerSerializedSessionRow(row, prefix.json + suffix, prefix.utf8Bytes + suffix.length);
        }
        prepared.get(sessions[index]!)!.packed = {
          row,
          fields: sameKeys ? previous.fields : currentFields,
          prefix,
        };
      }
    }
    return { sessions: rows, sharedFacts };
  };
  function encodingBytes(row: T, reserveRaw = true) {
    const retained = prepared.get(row);
    return retained
      ? retained.bytes +
          (reserveRaw ? Math.max(0, retained.rawBytes - sessionRowEncodingBytes(row)) : 0) +
          (retained.packed
            ? sessionRowEncodingBytes(retained.packed.row) +
              (retained.packed.prefix?.retainedBytes ?? 0)
            : 0)
      : 0;
  }
  return { share, encodingBytes };
}

export const { share: shareSessionRowFacts, encodingBytes: sessionRowFactEncodingBytes } =
  createSessionRowFactSharing<GatewaySessionRow>();
