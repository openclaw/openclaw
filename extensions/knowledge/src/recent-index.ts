import { lstatSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { runSqliteReadSnapshotSync, tableExists } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { annotationEvidence } from "./annotations.js";
import { EvidenceInspector } from "./evidence-files.js";
import { SqliteIdentityStore } from "./identity-store.js";
import { EXCLUDED_PAGE_TYPES, renderRecentIndex } from "./memory-index.js";
import { MAX_MERGE_HOPS, referenceIds, type LoadedRecord } from "./model.js";
import { PublicationFiles } from "./publication-files.js";
import { parseRecord } from "./record-parse.js";
import { readSourceDescriptor } from "./source-records.js";
import { keywordTables } from "./storage-tables.js";
import { assertPublishedReadable, assertStoreIdentity } from "./store-admission.js";
import type { StoreRow } from "./store-registry.js";
import { activeNow } from "./temporal.js";

const HISTORY_ROWS = 1_000;
const MAX_PAGES = 12;
const MAX_CLAIMS = 12;
const MAX_CHECKED_RECORDS = 160;
const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;
const BUSY_TIMEOUT_MS = 500;
const SCOPE = { visibility: "private" } as const;
const SCOPE_KEY = "private";

type RecentStore = Pick<StoreRow, "vaultId" | "publicationId" | "root" | "statePath"> & {
  writesEnabled: boolean;
};
type HistoryRow = { sequence: number; id: string; at: string };

function sequenceAt(db: DatabaseSync, at: string): number {
  const nearest = db.prepare(
    "SELECT sequence,at FROM history WHERE sequence<=? ORDER BY sequence DESC LIMIT 1",
  );
  let low = 0,
    high = Number.MAX_SAFE_INTEGER,
    probe = high;
  while (low < high) {
    const row = nearest.get(probe);
    if (!row || String(row.at) <= at) {
      low = probe;
    } else {
      high = Number(row.sequence) - 1;
    }
    probe = Math.ceil((low + high) / 2);
  }
  return low;
}

function rowsBeforeCutoff(db: DatabaseSync, at: string): HistoryRow[] {
  // SAFETY: the history columns are declared NOT NULL with these types.
  const rows = db
    .prepare(
      "SELECT sequence,id,at FROM history WHERE scope=? AND sequence<=? ORDER BY sequence DESC LIMIT ?",
    )
    .all(SCOPE_KEY, sequenceAt(db, at), HISTORY_ROWS) as HistoryRow[];
  return rows.slice(rows.findLastIndex((row) => row.at > at) + 1);
}

class RecentRecords {
  private readonly checked = new Map<string, LoadedRecord | undefined>();
  private readonly evidence: EvidenceInspector;
  private readonly sizes = new Map<string, number>();
  private evidenceBytes = 0;
  private readonly scopedRoot: string;
  private readonly current;
  private readonly published;
  constructor(
    db: DatabaseSync,
    private readonly files: PublicationFiles,
    private readonly binding: string,
    private readonly upper: number,
    private readonly at: string,
  ) {
    this.scopedRoot = path.join(files.root, SCOPE_KEY);
    this.evidence = new EvidenceInspector(this.scopedRoot);
    this.current = db.prepare(
      `SELECT path,raw,
         EXISTS (SELECT 1 FROM ${keywordTables(binding).recordRows} k WHERE k.id=o.id AND k.hash=o.hash) AS confirmed
       FROM observations o WHERE scope=? AND id=? AND hash!=''
       AND NOT EXISTS (SELECT 1 FROM keyword_withdrawals_v1 w WHERE w.binding=? AND w.id=o.id)
       AND NOT EXISTS (SELECT 1 FROM lifecycle_guards_v1 g WHERE g.binding=? AND g.id=o.id)`,
    );
    this.published = db.prepare(
      "SELECT path,raw FROM history WHERE scope=? AND id=? AND sequence<=? AND at<=? ORDER BY sequence DESC LIMIT 1",
    );
  }
  get exhausted() {
    return this.checked.size >= MAX_CHECKED_RECORDS;
  }
  private parse(file: string, raw: string) {
    return parseRecord(file, raw, SCOPE, (descriptor) =>
      readSourceDescriptor(this.scopedRoot, descriptor),
    );
  }
  private hasEvidence(record: LoadedRecord): boolean {
    for (const evidence of [
      ...(record.metadata.evidence ?? []),
      ...annotationEvidence(record.metadata),
    ]) {
      if (!this.sizes.has(evidence.path)) {
        const size = lstatSync(path.join(this.scopedRoot, evidence.path)).size;
        if (this.evidenceBytes + size > MAX_EVIDENCE_BYTES) {
          return false;
        }
        this.evidenceBytes += size;
        this.sizes.set(evidence.path, size);
      }
      this.evidence.inspect(evidence);
    }
    return true;
  }
  private verify(id: string): LoadedRecord | undefined {
    const row = this.current.get(SCOPE_KEY, id, this.binding, this.binding);
    if (!row) {
      return undefined;
    }
    const file = String(row.path),
      raw = String(row.raw);
    try {
      const record = this.parse(file, raw);
      return record &&
        (row.confirmed || record.lifecycle === "merged") &&
        this.files.read(`${SCOPE_KEY}/${file}`) === raw &&
        this.hasEvidence(record)
        ? record
        : undefined;
    } catch {
      return undefined;
    }
  }
  private load(id: string): LoadedRecord | undefined {
    if (!this.checked.has(id)) {
      this.checked.set(id, this.exhausted ? undefined : this.verify(id));
    }
    return this.checked.get(id);
  }
  resolve(id: string): LoadedRecord | undefined {
    let record = this.load(id);
    for (let hops = 0; record?.lifecycle === "merged" && hops < MAX_MERGE_HOPS; hops++) {
      record = this.load(record.metadata.merged_into!);
    }
    return record && usable(record) ? record : undefined;
  }
  private supported(record: LoadedRecord): boolean {
    const reachable = new Set([record]);
    for (const { metadata } of reachable) {
      for (const reference of referenceIds(metadata)) {
        const target = this.resolve(reference);
        if (!target) {
          return false;
        }
        reachable.add(target);
      }
    }
    return true;
  }
  entry(id: string): { record: LoadedRecord; label: LoadedRecord } | undefined {
    const record = this.load(id);
    if (!record || !listable(record) || !this.supported(record)) {
      return undefined;
    }
    const row = this.published.get(SCOPE_KEY, id, this.upper, this.at);
    if (!row || row.raw === record.raw) {
      return row && { record, label: record };
    }
    try {
      const label = this.parse(String(row.path), String(row.raw));
      return label &&
        label.kind === record.kind &&
        listable(label) &&
        this.hasEvidence(label) &&
        this.supported(label)
        ? { record, label }
        : undefined;
    } catch {
      return undefined;
    }
  }
}

const usable = ({ metadata }: LoadedRecord) =>
  metadata.record_class !== "fixture" && activeNow(metadata);
const listable = (record: LoadedRecord) =>
  usable(record) &&
  (record.kind === "claim" ||
    (record.kind === "page" &&
      Boolean(record.metadata.type) &&
      !EXCLUDED_PAGE_TYPES.has(record.type)));

function collectRecent(db: DatabaseSync, files: PublicationFiles, vaultId: string, at: string) {
  const pages = new Map<string, LoadedRecord>(),
    claims = new Map<string, LoadedRecord>();
  const binding = `${vaultId}:${SCOPE_KEY}`;
  const rows = rowsBeforeCutoff(db, at);
  if (rows.length && tableExists(db, keywordTables(binding).recordRows)) {
    const records = new RecentRecords(db, files, binding, rows[0]!.sequence, at);
    const add = (id: string) => {
      const found = pages.has(id) || claims.has(id) ? undefined : records.entry(id);
      const [list, max] =
        found?.record.kind === "claim" ? [claims, MAX_CLAIMS] : [pages, MAX_PAGES];
      if (!found || list.size >= max) {
        return;
      }
      list.set(id, found.label);
      for (const entity of found.record.kind === "claim"
        ? (found.record.metadata.entities ?? [])
        : []) {
        const page = records.resolve(entity);
        if (page) {
          add(page.id);
        }
      }
    };
    for (const id of new Set(rows.map((row) => row.id))) {
      if ((pages.size >= MAX_PAGES && claims.size >= MAX_CLAIMS) || records.exhausted) {
        break;
      }
      add(id);
    }
  }
  return { pages: [...pages.values()], claims: [...claims.values()] };
}

export function readRecentIndex(store: RecentStore, asOf: number): string {
  const at = new Date(asOf).toISOString();
  const files = new PublicationFiles(store.root);
  const state = new SqliteIdentityStore(store.statePath, {
    readOnly: true,
    busyTimeoutMs: BUSY_TIMEOUT_MS,
  });
  return state.withDatabase((db) =>
    runSqliteReadSnapshotSync(db, () => {
      assertStoreIdentity(db, files, store);
      assertPublishedReadable(db, store);
      const { pages, claims } = collectRecent(db, files, store.vaultId, at);
      return renderRecentIndex(pages, claims, at);
    }),
  );
}
