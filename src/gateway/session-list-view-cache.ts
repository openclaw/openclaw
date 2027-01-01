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

const MAX_VIEWS = 512;
const MAX_ESTIMATED_BYTES = 32 * 1024 * 1024;
const ROW_HISTORY_LIMIT = 32;
const ROW_MEMBERSHIP_BYTES = 96;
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
    (value.unreadAgentIds?.length ?? 0) +
    (value.agentActivity?.length ?? 0) +
    (value.ownerSessionCounts?.length ?? 0) +
    (value.ownerSessionProfiles?.size ?? 0) +
    (value.people?.length ?? 0) +
    ("peopleCandidates" in value ? (value.peopleCandidates?.size ?? 0) : 0)
  );
}

export type SessionListPartitionStore = {
  readonly sharedPageWindows?: boolean;
  get(key: object): SessionListFilteredEntries | undefined;
  set(key: object, value: SessionListFilteredEntries): unknown;
  delete(key: object): boolean;
  keys(): Iterable<object>;
};

type TrackedSelectionPartition = {
  ref: WeakRef<object>;
  refs: number;
  entryRefs: number;
};

class SelectionPartitions implements SessionListPartitionStore {
  private readonly entries = new WeakMap<object, SessionListFilteredEntries>();
  private readonly accounting = new WeakMap<object, TrackedSelectionPartition>();
  private readonly tracked = new Set<TrackedSelectionPartition>();
  refs = 0;
  entryRefs = 0;

  readonly sharedPageWindows: boolean;

  constructor(sharedPageWindows = false) {
    this.sharedPageWindows = sharedPageWindows;
  }

  get size() {
    return this.tracked.size;
  }

  private untrack(entry: TrackedSelectionPartition) {
    this.tracked.delete(entry);
    this.refs -= entry.refs;
    this.entryRefs -= entry.entryRefs;
  }

  prune() {
    for (const entry of this.tracked) {
      if (entry.ref.deref() === undefined) {
        this.untrack(entry);
      }
    }
  }

  has(key: object) {
    return this.entries.has(key);
  }

  get(key: object) {
    return this.entries.get(key);
  }

  set(key: object, value: SessionListFilteredEntries) {
    const refs = selectionRefs(value);
    const entryRefs = selectionEntryRefs(value);
    const previous = this.accounting.get(key);
    if (previous) {
      this.refs += refs - previous.refs;
      this.entryRefs += entryRefs - previous.entryRefs;
      previous.refs = refs;
      previous.entryRefs = entryRefs;
    } else {
      const entry: TrackedSelectionPartition = { ref: new WeakRef(key), refs, entryRefs };
      this.accounting.set(key, entry);
      this.tracked.add(entry);
      this.refs += refs;
      this.entryRefs += entryRefs;
    }
    this.entries.set(key, value);
    return this;
  }

  delete(key: object) {
    const previous = this.accounting.get(key);
    if (previous) {
      this.accounting.delete(key);
      this.untrack(previous);
    }
    return this.entries.delete(key);
  }

  *keys(): IterableIterator<object> {
    for (const entry of this.tracked) {
      const key = entry.ref.deref();
      if (key) {
        yield key;
      } else {
        this.untrack(entry);
      }
    }
  }

  *values(): IterableIterator<SessionListFilteredEntries> {
    for (const key of this.keys()) {
      const value = this.entries.get(key);
      if (value) {
        yield value;
      }
    }
  }
}

export function retainCurrentSessionListPartitions<T extends { entries: { size: number } }>(
  retained: SessionListPartitionStore,
  partitions: Iterable<T>,
  revisionFor: (partition: T) => object,
) {
  const current = new Set<object>();
  for (const partition of partitions) {
    if (partition.entries.size) {
      current.add(revisionFor(partition));
    }
  }
  for (const revision of retained.keys()) {
    if (!current.has(revision)) {
      retained.delete(revision);
    }
  }
}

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
  rowKeyCount?: number;
  sharedEncodingBytes?: number;
  rows?: GatewaySessionRow[];
  rowHistory?: SessionRowGeneration[];
  conditional?: boolean;
  selection?: SessionEntrySelection;
  activityFacetRevision?: object;
  rosterFactsRevision?: number;
  selectedAt?: number;
  activityExpiresAt?: number;
  invited?: boolean;
  partitions?: SelectionPartitions;
  partitionKey?: string;
  partitionsAt?: number;
};

function hasRowBaseline(view: SessionListView): boolean {
  return view.conditional === true && (view.rows !== undefined || Boolean(view.rowHistory?.length));
}

export class SessionListViewCache {
  private readonly lists = new Map<string, SessionListView>();
  private readonly selections = new Set<SessionListView>();
  private readonly partitionOwners = new Map<string, SessionListView>();
  private readonly rowViews = new Map<string, Set<SessionListView>>();
  private rowEncodings = new WeakMap<
    GatewaySessionRow,
    {
      key: string;
      views: Set<SessionListView>;
      refs: number;
      bytes: number;
      extraBytes: number;
      factBytes: number;
    }
  >();
  private bytes = 0;
  private refs = 0;

  values() {
    return this.lists.values();
  }

  accountsForRowEncoding(row: GatewaySessionRow) {
    return this.rowEncodings.has(row);
  }

  invalidateSelections(invitedOnly = false, residentRowsChanged = false) {
    for (const view of this.selections) {
      if ((invitedOnly && !view.invited) || (residentRowsChanged && view.activityFacetRevision)) {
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
    return (view.partitions ??= new SelectionPartitions(view.partitionKey !== undefined));
  }

  partitionOwner(view: SessionListView, key: string) {
    const owner = this.partitionOwners.get(key);
    if (owner) {
      return this.get(owner.key);
    }
    if (this.lists.get(view.key) === view) {
      view.partitions = undefined;
      view.partitionKey = key;
      this.partitionOwners.set(key, view);
    }
    return view;
  }

  retireRows(view: SessionListView) {
    if (view.rows && this.lists.get(view.key) === view) {
      this.releaseIndexedRows(view, view.rows);
    }
    if (view.conditional && view.rows) {
      this.retainRows(view, view.rows);
    }
    view.rows = undefined;
    view.encodedBytes = 0;
    view.sharedEncodingBytes = undefined;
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
    if (retained && view.rows) {
      this.releaseIndexedRows(view, view.rows);
    }
    view.conditional ||= conditional;
    if (view.conditional && view.rows && view.rows !== rows) {
      this.retainRows(view, view.rows);
    }
    view.rows = rows;
    view.sharedEncodingBytes = sharedBytes;
    view.encodedBytes =
      (retained ? this.retainIndexedRows(view, rows, extraRowEncodingBytes) : 0) +
      serializedJsonArrayBytes(rows) +
      sharedBytes;
    this.update(view);
  }

  accountSharedRows(
    view: SessionListView,
    rows: readonly GatewaySessionRow[],
    extraBytes: (row: GatewaySessionRow) => number,
    sharedBytes: number,
  ) {
    if (this.lists.get(view.key) !== view) {
      return;
    }
    for (const row of rows) {
      const encoding = this.rowEncodings.get(row);
      if (encoding) {
        this.updateRowEncoding(row, encoding, extraBytes);
      }
    }
    view.encodedBytes = (view.encodedBytes ?? 0) + sharedBytes - (view.sharedEncodingBytes ?? 0);
    view.sharedEncodingBytes = sharedBytes;
    this.update(view);
  }

  private retainIndexedRows(
    view: SessionListView,
    rows: GatewaySessionRow[],
    extraBytes?: (row: GatewaySessionRow) => number,
  ) {
    let bytes = 0;
    let keyCount = 0;
    let previousViews: Set<SessionListView> | undefined;
    for (const row of rows) {
      let encoding = this.rowEncodings.get(row);
      if (encoding) {
        encoding.refs++;
        this.bytes -= encoding.bytes;
        retainedBytes -= encoding.bytes;
      } else {
        const key = row.key;
        let views = this.rowViews.get(key);
        if (!views) {
          this.rowViews.set(key, (views = new Set()));
        }
        encoding = {
          key,
          views,
          refs: 1,
          bytes: sessionRowEncodingBytes(row),
          extraBytes: 0,
          factBytes: 0,
        };
        this.rowEncodings.set(row, encoding);
      }
      const views = encoding.views;
      if (views !== previousViews) {
        previousViews = views;
        const size = views.size;
        views.add(view);
        if (views.size !== size) {
          keyCount++;
        }
      }
      this.updateRowEncoding(row, encoding, extraBytes);
      bytes += encoding.bytes;
    }
    view.rowKeyCount = keyCount;
    return bytes;
  }

  private updateRowEncoding(
    row: GatewaySessionRow,
    encoding: { bytes: number; factBytes: number; extraBytes: number },
    extraBytes?: (row: GatewaySessionRow) => number,
  ) {
    encoding.factBytes = extraBytes?.(row) ?? encoding.factBytes;
    const extra = encoding.factBytes + sessionRowEncodingBytes(row) - encoding.bytes;
    const added = extra - encoding.extraBytes;
    this.bytes += added;
    retainedBytes += added;
    encoding.extraBytes = extra;
  }

  private releaseIndexedRows(view: SessionListView, rows: GatewaySessionRow[]) {
    view.rowKeyCount = 0;
    let previousViews: Set<SessionListView> | undefined;
    for (const row of rows) {
      const encoding = this.rowEncodings.get(row)!;
      const views = encoding.views;
      if (views !== previousViews) {
        previousViews = views;
        if (views.delete(view) && views.size === 0) {
          this.rowViews.delete(encoding.key);
        }
      }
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
    if (this.lists.get(view.key) !== view) {
      return;
    }
    if (view.selection) {
      this.selections.add(view);
    } else {
      this.selections.delete(view);
    }
    view.partitions?.prune();
    const rowRefs = (view.rows?.length ?? 0) + view.historyRefs;
    const entryRefs =
      (view.selection ? selectionRefs(view.selection) : 0) + (view.partitions?.refs ?? 0);
    const pairRefs =
      (view.selection ? selectionEntryRefs(view.selection) : 0) + (view.partitions?.entryRefs ?? 0);
    const refs = rowRefs + entryRefs;
    const bytes =
      1024 +
      (view.key.length + (view.partitionKey?.length ?? 0)) * 2 +
      rowRefs * 8 +
      (view.rowKeyCount ?? 0) * ROW_MEMBERSHIP_BYTES +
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
    if (view.rows) {
      this.releaseIndexedRows(view, view.rows);
    }
    if (hasRowBaseline(view)) {
      emitTrustedDiagnosticEvent({
        type: "sessions.list.baseline.retired",
        cause: "view-evicted",
      });
    }
    this.lists.delete(view.key);
    this.selections.delete(view);
    if (view.partitionKey !== undefined) {
      this.partitionOwners.delete(view.partitionKey);
    }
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
    this.partitionOwners.clear();
    this.rowViews.clear();
    this.rowEncodings = new WeakMap();
    scheduleRetentionReport();
  }
}

function createSessionRowFactSharing<T extends GatewaySessionRow>() {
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
    const previousRows = sessions.map((row, index) => {
      let retained = prepared.get(row);
      rows[index] = retained?.packed?.row ?? required(row);
      let facts = retained?.facts;
      if (!facts) {
        facts = [];
        let bytes = 0;
        for (const field in row) {
          const value = row[field];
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
    const groups = new Map<number | string, SharedFact>();
    for (const candidate of candidates.values()) {
      let recipients = candidate.rows;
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
