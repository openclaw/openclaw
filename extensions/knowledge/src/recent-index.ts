import { lstatSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  openNodeSqliteDatabase,
  runSqliteReadSnapshotSync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Check } from "typebox/value";
import { annotationEvidence } from "./annotations.js";
import { EvidenceInspector } from "./evidence-files.js";
import { EXCLUDED_PAGE_TYPES, renderRecentIndex } from "./memory-index.js";
import { MAX_MERGE_HOPS, referenceIds, type LoadedRecord } from "./model.js";
import { PublicationFiles } from "./publication-files.js";
import { parseRecord } from "./record-parse.js";
import { readSourceDescriptor } from "./source-records.js";
import { Manifest } from "./store-manifest.js";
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

type RecentStore = Pick<StoreRow, "vaultId" | "publicationId" | "root" | "statePath">;

function assertStoreAvailable(files: PublicationFiles, db: DatabaseSync, store: RecentStore) {
  const manifest: unknown = JSON.parse(files.read("vault.json") ?? "null");
  if (
    !Check(Manifest, manifest) ||
    manifest.vaultId !== store.vaultId ||
    (manifest.generation === 0 && manifest.publicationId !== store.publicationId)
  ) {
    throw new Error("the store identity does not match its files");
  }
  const unsettled = db.prepare("SELECT state FROM mutations WHERE state!='published'").all();
  if (unsettled.some((row) => row.state === "conflict")) {
    throw new Error("a conflicted publication needs recovery review");
  }
}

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
  ) {
    this.scopedRoot = path.join(files.root, SCOPE_KEY);
    this.evidence = new EvidenceInspector(this.scopedRoot);
    this.current = db.prepare(
      `SELECT path,raw FROM observations o WHERE scope=? AND id=? AND hash!=''
       AND NOT EXISTS (SELECT 1 FROM keyword_withdrawals_v1 w WHERE w.binding=? AND w.id=o.id)
       AND NOT EXISTS (SELECT 1 FROM lifecycle_guards_v1 g WHERE g.binding=? AND g.id=o.id)`,
    );
    this.published = db.prepare(
      "SELECT path,raw FROM history WHERE scope=? AND id=? AND sequence<=? AND hash!='' ORDER BY sequence DESC LIMIT 1",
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
  private verify(id: string): LoadedRecord | undefined {
    const row = this.current.get(SCOPE_KEY, id, this.binding, this.binding);
    if (!row) {
      return undefined;
    }
    const file = String(row.path),
      raw = String(row.raw);
    try {
      if (this.files.read(`${SCOPE_KEY}/${file}`) !== raw) {
        return undefined;
      }
      const record = this.parse(file, raw);
      if (!record || record.metadata.record_class === "fixture") {
        return undefined;
      }
      for (const evidence of [
        ...(record.metadata.evidence ?? []),
        ...annotationEvidence(record.metadata),
      ]) {
        if (!this.sizes.has(evidence.path)) {
          const size = lstatSync(path.join(this.scopedRoot, evidence.path)).size;
          if (this.evidenceBytes + size > MAX_EVIDENCE_BYTES) {
            return undefined;
          }
          this.evidenceBytes += size;
          this.sizes.set(evidence.path, size);
        }
        this.evidence.inspect(evidence);
      }
      return record;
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
    return record && activeNow(record.metadata) ? record : undefined;
  }
  eligible(id: string): LoadedRecord | undefined {
    const record = this.load(id);
    if (!record || !activeNow(record.metadata)) {
      return undefined;
    }
    const reachable = new Set([record]);
    for (const { metadata } of reachable) {
      for (const reference of referenceIds(metadata)) {
        const target = this.resolve(reference);
        if (!target) {
          return undefined;
        }
        reachable.add(target);
      }
    }
    return record;
  }
  label(record: LoadedRecord): LoadedRecord | undefined {
    const row = this.published.get(SCOPE_KEY, record.id, this.upper);
    if (!row || row.raw === record.raw) {
      return row && record;
    }
    try {
      return this.parse(String(row.path), String(row.raw));
    } catch {
      return undefined;
    }
  }
}

function collectRecent(db: DatabaseSync, files: PublicationFiles, vaultId: string, at: string) {
  const upper = sequenceAt(db, at);
  const records = new RecentRecords(db, files, `${vaultId}:${SCOPE_KEY}`, upper);
  const pages = new Map<string, LoadedRecord>(),
    claims = new Map<string, LoadedRecord>();
  const addPage = (id: string) => {
    if (pages.size >= MAX_PAGES || pages.has(id)) {
      return;
    }
    const record = records.eligible(id);
    const label = record && records.label(record);
    if (record?.kind === "page" && label && !EXCLUDED_PAGE_TYPES.has(record.type)) {
      pages.set(id, label);
    }
  };
  const rows = db
    .prepare(
      "SELECT id,path,revision FROM history WHERE scope=? AND sequence<=? ORDER BY sequence DESC LIMIT ?",
    )
    .iterate(SCOPE_KEY, upper, HISTORY_ROWS);
  for (const row of rows) {
    if ((pages.size >= MAX_PAGES && claims.size >= MAX_CLAIMS) || records.exhausted) {
      break;
    }
    const id = String(row.id),
      file = String(row.path);
    if (file.startsWith("claims/")) {
      if (row.revision !== 1 || claims.size >= MAX_CLAIMS || claims.has(id)) {
        continue;
      }
      const claim = records.eligible(id);
      const label = claim && records.label(claim);
      if (claim?.kind !== "claim" || !label) {
        continue;
      }
      claims.set(id, label);
      for (const entity of claim.metadata.entities ?? []) {
        const page = records.resolve(entity);
        if (page) {
          addPage(page.id);
        }
      }
    } else if (!file.startsWith("relationships/") && !file.startsWith("sources/")) {
      addPage(id);
    }
  }
  return { pages: [...pages.values()], claims: [...claims.values()] };
}

export function readRecentIndex(store: RecentStore, asOf: number): string {
  const at = new Date(asOf).toISOString();
  const files = new PublicationFiles(store.root);
  const db = openNodeSqliteDatabase(store.statePath, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  try {
    return runSqliteReadSnapshotSync(db, () => {
      assertStoreAvailable(files, db, store);
      const { pages, claims } = collectRecent(db, files, store.vaultId, at);
      return renderRecentIndex(pages, claims, at);
    });
  } finally {
    db.close();
  }
}
