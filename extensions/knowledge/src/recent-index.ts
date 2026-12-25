import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { tableExists } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { annotationEvidence, annotationProblems } from "./annotations.js";
import { EvidenceInspector } from "./evidence-files.js";
import { EXTERNAL_OBSERVATION, type GitBatch } from "./git-history.js";
import { EXCLUDED_PAGE_TYPES, renderRecentIndex } from "./memory-index.js";
import { MAX_MERGE_HOPS, referenceIds } from "./merge.js";
import type { LoadedRecord, Scope } from "./model.js";
import { inferType, parseOntology, resolveOntology } from "./ontology.js";
import { ontologyRoot } from "./plugin-files.js";
import type { PublicationFiles } from "./publication-files.js";
import { parseRecord } from "./record-parse.js";
import { digest } from "./scan-primitives.js";
import { readSourceDescriptor } from "./source-records.js";
import { scopeKey } from "./storage-types.js";
import { activeNow } from "./temporal.js";

const HISTORY_ROWS = 1_000;
const MAX_PAGES = 12;
const MAX_CLAIMS = 12;
const MAX_CHECKED_RECORDS = 160;
const MAX_LOADED_RECORDS = 400;
const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024;
const MAX_JOB_BYTES = 1024 * 1024;
const MAX_JOBS = 200;
const ONTOLOGY_FILE = /^private\/(?:ontology\.yaml$|ontologies\/)/;

class ScanRequired extends Error {}

type HistoryRow = { sequence: number; id: string; at: string };
type Entry = { record: LoadedRecord; label: LoadedRecord };

function loadOntology(files: PublicationFiles, scope: string) {
  const name = "knowledge-default.yaml";
  const sources = [
    parseOntology(`bundled:${name}`, readFileSync(path.join(ontologyRoot(), name), "utf8"), []),
  ];
  const add = (file: string) => {
    const raw = files.read(`${scope}/${file}`);
    if (raw !== null) {
      sources.push(parseOntology(file, raw, []));
    }
  };
  add("ontology.yaml");
  const directory = files.guard(`${scope}/ontologies`);
  const extra = lstatSync(directory, { throwIfNoEntry: false })
    ? readdirSync(directory, { withFileTypes: true })
    : [];
  for (const entry of extra) {
    if (!entry.isFile()) {
      throw new ScanRequired();
    }
    if (/\.ya?ml$/.test(entry.name)) {
      add(`ontologies/${entry.name}`);
    }
  }
  return resolveOntology(sources, []);
}

class RecentRecords {
  private readonly loaded = new Map<string, LoadedRecord | undefined>();
  private readonly present = new Map<string, LoadedRecord | undefined>();
  private readonly rejected = new Set<string>();
  private readonly sizes = new Map<string, number>();
  private readonly evidence: EvidenceInspector;
  private readonly scopedRoot: string;
  private readonly observed;
  private readonly admitted;
  private readonly published;
  private ontology?: ReturnType<typeof resolveOntology>;
  private evidenceBytes = 0;
  private changedOutside = false;
  constructor(
    db: DatabaseSync,
    private readonly files: PublicationFiles,
    private readonly scope: Scope,
    private readonly binding: string,
    private readonly indexedAt: string,
    private readonly upper: number,
    private readonly at: string,
  ) {
    this.scopedRoot = path.join(files.root, scopeKey(scope));
    this.evidence = new EvidenceInspector(this.scopedRoot);
    this.observed = db.prepare(
      "SELECT path,raw FROM observations WHERE scope=? AND id=? AND hash!=''",
    );
    this.admitted = db.prepare(
      `SELECT EXISTS (SELECT 1 FROM keyword_rows_v2_${digest(binding)} k WHERE k.id=o.id AND k.hash=o.hash)
         OR (SELECT h.at FROM history h WHERE h.scope=o.scope AND h.id=o.id ORDER BY h.sequence DESC LIMIT 1)>? AS proven
       FROM observations o WHERE scope=? AND id=?
       AND NOT EXISTS (SELECT 1 FROM keyword_withdrawals_v1 w WHERE w.binding=? AND w.id=o.id)
       AND NOT EXISTS (SELECT 1 FROM lifecycle_guards_v1 g WHERE g.binding=? AND g.id=o.id)`,
    );
    this.published = db.prepare(
      "SELECT path,raw FROM history WHERE scope=? AND id=? AND sequence<=? AND at<=? ORDER BY sequence DESC LIMIT 1",
    );
  }
  noteOutsideChanges(db: DatabaseSync, newestAt: string) {
    const scope = scopeKey(this.scope),
      seen = new Set<string>();
    const jobs = db
      .prepare(
        `SELECT CASE WHEN octet_length(batch)<=? THEN batch END AS batch
         FROM git_jobs WHERE scope=? ORDER BY sequence DESC LIMIT ?`,
      )
      .iterate(MAX_JOB_BYTES, scope, MAX_JOBS);
    let checked = 0;
    for (const { batch } of jobs) {
      const job: GitBatch | null = JSON.parse(String(batch));
      if ((job?.at ?? newestAt) < this.indexedAt) {
        return;
      }
      if (
        !job ||
        ++checked === MAX_JOBS ||
        job.changes.some((change) => ONTOLOGY_FILE.test(change.path))
      ) {
        throw new ScanRequired();
      }
      const outside = job.actor === EXTERNAL_OBSERVATION;
      this.changedOutside ||= outside;
      for (const change of job.changes) {
        if (outside && !seen.has(change.path) && change.path.endsWith(".md") && change.raw) {
          const file = change.path.slice(scope.length + 1);
          const id = this.parse(file, change.raw)?.id;
          if (id && this.observed.get(scope, id)?.path !== file) {
            this.rejected.add(id);
          }
        }
        seen.add(change.path);
      }
    }
  }
  get full() {
    return this.loaded.size >= MAX_CHECKED_RECORDS;
  }
  private parse(file: string, raw: string): LoadedRecord | undefined {
    try {
      const record = parseRecord(file, raw, this.scope, (descriptor) =>
        readSourceDescriptor(this.scopedRoot, descriptor),
      );
      if (record?.kind === "page" && !record.metadata.type) {
        this.ontology ??= loadOntology(this.files, scopeKey(this.scope));
        record.type = inferType(this.ontology, file) ?? "";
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
  private find(id: string): LoadedRecord | undefined {
    if (this.present.has(id)) {
      return this.present.get(id);
    }
    if (this.present.size >= MAX_LOADED_RECORDS) {
      throw new ScanRequired();
    }
    const scope = scopeKey(this.scope);
    const row = this.rejected.has(id) ? undefined : this.observed.get(scope, id);
    const record =
      row && this.isUnchanged(`${scope}/${String(row.path)}`, String(row.raw))
        ? this.parse(String(row.path), String(row.raw))
        : undefined;
    this.present.set(id, record);
    return record;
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
    if (row.proven || record.lifecycle === "merged") {
      return record;
    }
    if (this.changedOutside && usable(record)) {
      throw new ScanRequired();
    }
    return undefined;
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
      const problems = annotationProblems(metadata, (id) => {
        const target = this.find(id);
        return target ? [target] : [];
      });
      if (problems.length) {
        return false;
      }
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
  entry(id: string): Entry | undefined {
    const record = this.load(id);
    if (
      !record ||
      !listable(record) ||
      Date.parse(record.metadata.recorded_at) > Date.parse(this.at) ||
      !this.supported(record)
    ) {
      return undefined;
    }
    const row = this.published.get(scopeKey(this.scope), id, this.upper, this.at);
    if (!row || row.raw === record.raw) {
      return row && { record, label: record };
    }
    const label = this.parse(String(row.path), String(row.raw));
    return label &&
      label.kind === record.kind &&
      listable(label) &&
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

export function readRecentIndex(
  db: DatabaseSync,
  files: PublicationFiles,
  scope: Scope,
  binding: string,
  asOf: number,
): string {
  const key = scopeKey(scope),
    at = new Date(asOf).toISOString();
  const state = db.prepare("SELECT indexed_at FROM keyword_state_v1 WHERE binding=?").get(binding);
  if (!state || !tableExists(db, `keyword_rows_v2_${digest(binding)}`)) {
    throw new ScanRequired();
  }
  const indexedAt = String(state.indexed_at);
  // SAFETY: the history columns are declared NOT NULL with these types.
  const newest = db
    .prepare("SELECT sequence,id,at FROM history WHERE scope=? ORDER BY sequence DESC LIMIT ?")
    .all(key, HISTORY_ROWS) as HistoryRow[];
  const rows = newest.slice(newest.findLastIndex((row) => row.at > at) + 1);
  if (!rows.length) {
    throw new ScanRequired();
  }
  const pages = new Map<string, LoadedRecord>(),
    claims = new Map<string, LoadedRecord>();
  const records = new RecentRecords(db, files, scope, binding, indexedAt, rows[0]!.sequence, at);
  records.noteOutsideChanges(db, newest[0]!.at);
  const add = (id: string) => {
    const found = pages.has(id) || claims.has(id) ? undefined : records.entry(id);
    const [list, max] = found?.record.kind === "claim" ? [claims, MAX_CLAIMS] : [pages, MAX_PAGES];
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
    if ((pages.size >= MAX_PAGES && claims.size >= MAX_CLAIMS) || records.full) {
      break;
    }
    add(id);
  }
  if (!pages.size && !claims.size) {
    throw new ScanRequired();
  }
  return renderRecentIndex([...pages.values()], [...claims.values()], asOf);
}
