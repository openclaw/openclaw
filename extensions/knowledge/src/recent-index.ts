import { lstatSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { annotationEvidence, annotationProblems } from "./annotations.js";
import { EvidenceInspector } from "./evidence-files.js";
import { EXTERNAL_OBSERVATION, type GitBatch } from "./git-history.js";
import { EXCLUDED_PAGE_TYPES, isRecent, renderRecentIndex } from "./memory-index.js";
import { MAX_MERGE_HOPS, referenceIds } from "./merge.js";
import { scopeKey, type LoadedRecord, type Scope } from "./model.js";
import type { PublicationFiles } from "./publication-files.js";
import { parseRecord } from "./record-parse.js";
import { digest } from "./scan-primitives.js";
import { readSourceDescriptor } from "./source-records.js";
import type { StorageTables } from "./storage-tables.js";
import { activeNow } from "./temporal.js";

const HISTORY_ROWS = 1_000;
const MIN_STORE_ROWS = 10_000;
const MAX_PAGES = 12;
const MAX_CLAIMS = 12;
const MAX_CHECKED_RECORDS = 160;
const MAX_LOADED_RECORDS = 400;
const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024;
const MAX_RECORD_CHARS = 16 * 1024 * 1024;
const MAX_JOB_BYTES = 16 * 1024 * 1024;
const MAX_JOBS = 200;

class ScanRequired extends Error {}

type Entry = { record: LoadedRecord; label: LoadedRecord };

class RecentRecords {
  private readonly loaded = new Map<string, LoadedRecord | undefined>();
  private readonly leftOut = new Set<LoadedRecord>();
  private readonly stored = new Map<
    string,
    { path: string; raw: string; record?: LoadedRecord } | undefined
  >();
  private readonly present = new Map<string, LoadedRecord | undefined>();
  private readonly sizes = new Map<string, number>();
  private readonly evidence: EvidenceInspector;
  private readonly scopedRoot: string;
  private readonly admitted;
  private evidenceBytes = 0;
  private recordChars = 0;
  constructor(
    private readonly db: DatabaseSync,
    private readonly files: PublicationFiles,
    private readonly scope: Scope,
    private readonly binding: string,
    private readonly indexedAt: string,
    private readonly upper: number,
    private readonly at: string,
  ) {
    this.scopedRoot = path.join(files.root, scopeKey(scope));
    this.evidence = new EvidenceInspector(this.scopedRoot);
    this.admitted = db.prepare(
      `SELECT EXISTS (SELECT 1 FROM keyword_rows_v2_${digest(binding)} k WHERE k.id=o.id AND k.hash=o.hash)
         OR (SELECT h.at FROM history h WHERE h.scope=o.scope AND h.id=o.id ORDER BY h.sequence DESC LIMIT 1)>? AS proven
       FROM observations o WHERE scope=? AND id=?
       AND NOT EXISTS (SELECT 1 FROM keyword_withdrawals_v1 w WHERE w.binding=? AND w.id=o.id)
       AND NOT EXISTS (SELECT 1 FROM lifecycle_guards_v1 g WHERE g.binding=? AND g.id=o.id)`,
    );
  }
  get full() {
    return this.loaded.size >= MAX_CHECKED_RECORDS;
  }
  private parse(file: string, raw: string): LoadedRecord | undefined {
    this.recordChars += raw.length;
    if (this.recordChars > MAX_RECORD_CHARS) {
      throw new ScanRequired();
    }
    try {
      const record = parseRecord(file, raw, this.scope, (descriptor) =>
        readSourceDescriptor(this.scopedRoot, descriptor),
      );
      if (record?.kind === "page" && !record.metadata.type) {
        throw new ScanRequired();
      }
      return record;
    } catch (error) {
      if (error instanceof ScanRequired) {
        throw error;
      }
      return undefined;
    }
  }
  private hasEvidence({ metadata }: LoadedRecord): boolean {
    for (const evidence of [...(metadata.evidence ?? []), ...annotationEvidence(metadata)]) {
      if (!this.sizes.has(evidence.path)) {
        const size =
          lstatSync(path.join(this.scopedRoot, evidence.path), { throwIfNoEntry: false })?.size ??
          0;
        this.sizes.set(evidence.path, size);
        this.evidenceBytes += size;
        if (this.evidenceBytes > MAX_EVIDENCE_BYTES) {
          throw new ScanRequired();
        }
      }
      try {
        this.evidence.inspect(evidence);
      } catch {
        return false;
      }
    }
    return true;
  }
  private isUnchanged(file: string, raw: string): boolean {
    try {
      return this.files.read(file) === raw;
    } catch {
      return false;
    }
  }
  read(id: string) {
    if (!this.stored.has(id)) {
      const row = executeSqliteQueryTakeFirstSync(
        this.db,
        getNodeSqliteKysely<StorageTables>(this.db)
          .selectFrom("observations")
          .select(["path", "raw"])
          .where("scope", "=", scopeKey(this.scope))
          .where("id", "=", id)
          .where("hash", "!=", ""),
      );
      this.stored.set(id, row && { ...row, record: this.parse(row.path, row.raw) });
    }
    return this.stored.get(id);
  }
  private isInTime({ kind, metadata }: LoadedRecord): boolean {
    const at = Date.parse(this.at);
    return (
      Date.parse(metadata.recorded_at) <= at &&
      (kind !== "claim" || isRecent(metadata.recorded_at, at))
    );
  }
  private find(id: string): LoadedRecord | undefined {
    if (this.present.has(id)) {
      return this.present.get(id);
    }
    if (this.present.size >= MAX_LOADED_RECORDS) {
      throw new ScanRequired();
    }
    const row = this.read(id);
    if (row && !this.isUnchanged(`${scopeKey(this.scope)}/${row.path}`, row.raw)) {
      throw new ScanRequired();
    }
    this.present.set(id, row?.record);
    return row?.record;
  }
  private load(id: string): LoadedRecord | undefined {
    if (!this.loaded.has(id)) {
      this.loaded.set(id, this.admit(this.find(id)));
    }
    return this.loaded.get(id);
  }
  private admit(record: LoadedRecord | undefined): LoadedRecord | undefined {
    const row =
      record &&
      this.admitted.get(
        this.indexedAt,
        scopeKey(this.scope),
        record.id,
        this.binding,
        this.binding,
      );
    if (!row || !this.hasEvidence(record)) {
      return undefined;
    }
    if (!row.proven && record.lifecycle !== "merged") {
      this.leftOut.add(record);
    }
    return record;
  }
  resolve(id: string, onMissing?: (id: string) => void): LoadedRecord | undefined {
    let target = id;
    let record = this.load(target);
    for (let hops = 0; record?.lifecycle === "merged" && hops < MAX_MERGE_HOPS; hops++) {
      target = record.metadata.merged_into!;
      record = this.load(target);
    }
    if (!record) {
      onMissing?.(target);
    }
    return record && usable(record) ? record : undefined;
  }
  private hasReturned(id: string): boolean {
    const key = scopeKey(this.scope);
    const row = executeSqliteQueryTakeFirstSync(
      this.db,
      getNodeSqliteKysely<StorageTables>(this.db)
        .selectFrom("observations")
        .select("path")
        .where("scope", "=", key)
        .where("id", "=", id)
        .where("hash", "=", ""),
    );
    if (!row) {
      return false;
    }
    let raw: string | null;
    try {
      raw = this.files.read(`${key}/${row.path}`);
    } catch {
      return false;
    }
    return raw !== null && this.parse(row.path, raw)?.id === id;
  }
  private supported(record: LoadedRecord): boolean {
    const reachable = new Set([record]);
    const wasLeftOut = () => [...reachable].some((entry) => this.leftOut.has(entry));
    const scanIfReturned = (id: string) => {
      if (wasLeftOut() && this.hasReturned(id)) {
        throw new ScanRequired();
      }
    };
    for (const { metadata } of reachable) {
      const problems = annotationProblems(metadata, (id) => {
        const target = this.find(id);
        if (!target) {
          scanIfReturned(id);
        }
        return target ? [target] : [];
      });
      if (problems.length) {
        return false;
      }
      for (const reference of referenceIds(metadata)) {
        const target = this.resolve(reference, scanIfReturned);
        if (!target) {
          return false;
        }
        reachable.add(target);
      }
    }
    if (wasLeftOut()) {
      throw new ScanRequired();
    }
    return true;
  }
  entry(id: string): Entry | undefined {
    const record = this.load(id);
    if (!record || !listable(record) || !this.isInTime(record) || !this.supported(record)) {
      return undefined;
    }
    const row = executeSqliteQueryTakeFirstSync(
      this.db,
      getNodeSqliteKysely<StorageTables>(this.db)
        .selectFrom("history")
        .select(["path", "raw"])
        .where("scope", "=", scopeKey(this.scope))
        .where("id", "=", id)
        .where("sequence", "<=", this.upper)
        .where("at", "<=", this.at)
        .orderBy("sequence", "desc")
        .limit(1),
    );
    if (!row || row.raw === record.raw) {
      return row && { record, label: record };
    }
    const label = this.parse(row.path, row.raw);
    return label &&
      label.kind === record.kind &&
      listable(label) &&
      this.isInTime(label) &&
      this.hasEvidence(label) &&
      this.supported(label)
      ? { record, label }
      : undefined;
  }
}

const usable = ({ metadata }: LoadedRecord) =>
  metadata.record_class !== "fixture" && activeNow(metadata);
const listable = (record: LoadedRecord) =>
  usable(record) &&
  (record.kind === "claim" ||
    (record.kind === "page" && Boolean(record.type) && !EXCLUDED_PAGE_TYPES.has(record.type)));

function hasUnsearchedChanges(db: DatabaseSync, scope: string, indexedAt: string): boolean {
  let before = Number.MAX_SAFE_INTEGER;
  for (let checked = 0; checked < MAX_JOBS; checked++) {
    const row = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<StorageTables>(db)
        .selectFrom("git_jobs")
        .select("sequence")
        .select((eb) => [
          eb
            .case()
            .when(eb.fn<number>("octet_length", ["batch"]), "<=", MAX_JOB_BYTES)
            .then(eb.ref("batch"))
            .else(null)
            .end()
            .as("batch"),
          eb.fn<string>("json_extract", ["batch", eb.val("$.at")]).as("at"),
        ])
        .where("scope", "=", scope)
        .where("sequence", "<", before)
        .orderBy("sequence", "desc")
        .limit(1),
    );
    if (!row) {
      return false;
    }
    before = row.sequence;
    if (row.at < indexedAt) {
      return false;
    }
    const job: GitBatch | null = JSON.parse(row.batch ?? "null");
    if (
      !job ||
      job.actor === EXTERNAL_OBSERVATION ||
      job.changes.some(
        ({ path: file }) =>
          file === `${scope}/ontology.yaml` || file.startsWith(`${scope}/ontologies/`),
      )
    ) {
      return true;
    }
  }
  return true;
}

export function readRecentIndex(
  db: DatabaseSync,
  files: PublicationFiles,
  scope: Scope,
  binding: string,
  asOf: number,
  snapshots: string[],
): string {
  const key = scopeKey(scope),
    at = new Date(asOf).toISOString();
  const kysely = getNodeSqliteKysely<StorageTables>(db);
  const state = executeSqliteQueryTakeFirstSync(
    db,
    kysely.selectFrom("keyword_state_v1").select("indexed_at").where("binding", "=", binding),
  );
  const isLarge = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("history")
      .select("sequence")
      .where("scope", "=", key)
      .orderBy("sequence", "desc")
      .limit(1)
      .offset(MIN_STORE_ROWS - 1),
  );
  if (!isLarge || !state || hasUnsearchedChanges(db, key, state.indexed_at)) {
    throw new ScanRequired();
  }
  const newest = executeSqliteQuerySync(
    db,
    kysely
      .selectFrom("history")
      .select(["sequence", "id", "at"])
      .where("scope", "=", key)
      .orderBy("sequence", "desc")
      .limit(HISTORY_ROWS),
  ).rows;
  const rows = newest.slice(newest.findLastIndex((row) => row.at > at) + 1);
  if (!rows.length) {
    throw new ScanRequired();
  }
  const pages = new Map<string, LoadedRecord>(),
    claims = new Map<string, LoadedRecord>();
  const records = new RecentRecords(
    db,
    files,
    scope,
    binding,
    state.indexed_at,
    rows[0]!.sequence,
    at,
  );
  const linked = new Set<string>();
  const add = (id: string) => {
    const found = pages.has(id) || claims.has(id) ? undefined : records.entry(id);
    const [list, max] = found?.record.kind === "claim" ? [claims, MAX_CLAIMS] : [pages, MAX_PAGES];
    if (!found || list.size >= max) {
      return;
    }
    list.set(id, found.label);
    if (found.record.kind === "claim") {
      found.record.metadata.entities?.forEach((entity) => linked.add(entity));
    }
  };
  for (const id of new Set(rows.map((row) => row.id))) {
    const claimsDone = claims.size >= MAX_CLAIMS;
    const pagesDone = pages.size >= MAX_PAGES;
    if (records.full || (claimsDone && pagesDone)) {
      break;
    }
    const record = records.read(id)?.record;
    if (record?.kind === "claim") {
      if (claimsDone || !isRecent(record.metadata.recorded_at, asOf)) {
        continue;
      }
    } else if (record && (pagesDone || record.kind !== "page")) {
      continue;
    }
    add(id);
  }
  if (
    (claims.size < MAX_CLAIMS || pages.size < MAX_PAGES) &&
    (records.full || (newest.length === HISTORY_ROWS && isRecent(rows.at(-1)!.at, asOf)))
  ) {
    throw new ScanRequired();
  }
  for (const entity of linked) {
    const page = pages.size < MAX_PAGES && records.resolve(entity);
    if (page) {
      add(page.id);
    }
  }
  if (!pages.size && !claims.size) {
    throw new ScanRequired();
  }
  return renderRecentIndex([...pages.values()], [...claims.values()], asOf, snapshots);
}
