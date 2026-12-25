import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { tableExists } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { annotationEvidence } from "./annotations.js";
import { EvidenceInspector } from "./evidence-files.js";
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
const OUTSIDE_ACTOR = "external observation";
const MAX_JOB_BYTES = 4 * 1024 * 1024;
const MAX_UNSEARCHED_JOBS = 200;

class ScanRequired extends Error {}

type HistoryRow = { sequence: number; id: string; at: string };
type Entry = { record: LoadedRecord; label: LoadedRecord };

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

function rowsBeforeCutoff(db: DatabaseSync, scope: string, at: string): HistoryRow[] {
  // SAFETY: the history columns are declared NOT NULL with these types.
  const rows = db
    .prepare(
      "SELECT sequence,id,at FROM history WHERE scope=? AND sequence<=? ORDER BY sequence DESC LIMIT ?",
    )
    .all(scope, sequenceAt(db, at), HISTORY_ROWS) as HistoryRow[];
  return rows.slice(rows.findLastIndex((row) => row.at > at) + 1);
}

function lastCheckedAt(db: DatabaseSync, scope: string, indexedAt: string): string {
  const jobs = db
    .prepare(
      `SELECT CASE WHEN octet_length(batch)<=? THEN json_extract(batch,'$.at','$.actor') END AS origin
       FROM git_jobs WHERE scope=? ORDER BY sequence DESC LIMIT ?`,
    )
    .iterate(MAX_JOB_BYTES, scope, MAX_UNSEARCHED_JOBS);
  let latest = indexedAt,
    checked = 0;
  for (const { origin } of jobs) {
    // SAFETY: json_extract with two paths returns a JSON array of the batch's two string fields.
    const job = origin === null ? undefined : (JSON.parse(String(origin)) as [string, string]);
    const at = job?.[0] ?? lastOutsideChange(db, scope);
    if (at < indexedAt) {
      break;
    }
    if (job && job[1] !== OUTSIDE_ACTOR && ++checked < MAX_UNSEARCHED_JOBS) {
      latest = at > latest ? at : latest;
      continue;
    }
    throw new ScanRequired();
  }
  return latest;
}

function lastOutsideChange(db: DatabaseSync, scope: string): string {
  const row = db
    .prepare(
      `SELECT at FROM history WHERE scope=? AND provenance IN ('observed','external-edit','external-unavailable')
       ORDER BY sequence DESC LIMIT 1`,
    )
    .get(scope);
  if (!row) {
    throw new ScanRequired();
  }
  return String(row.at);
}

function recordDirectories(db: DatabaseSync, scope: string): Set<string> {
  const nested = db.prepare(
    `SELECT path FROM git_files WHERE scope=? AND path>=? AND path<?
     AND instr(substr(path,?),'/')>0 ORDER BY path LIMIT 1`,
  );
  const directories = new Set([scope]);
  for (const directory of directories) {
    const prefix = `${directory}/`;
    for (let from = prefix; ;) {
      const row = nested.get(scope, from, `${directory}0`, prefix.length + 1);
      if (!row) {
        break;
      }
      const child = String(row.path).slice(0, String(row.path).indexOf("/", prefix.length));
      if (child !== `${scope}/artifacts` && child !== `${scope}/.knowledge-history`) {
        directories.add(child);
      }
      from = `${child}0`;
    }
  }
  return directories;
}

function assertNoUnseenFiles(
  db: DatabaseSync,
  files: PublicationFiles,
  scope: string,
  checkedAt: string,
) {
  const limit = Date.parse(checkedAt);
  const changed = (file: string) =>
    Math.floor(lstatSync(files.guard(file), { throwIfNoEntry: false })?.ctimeMs ?? 0) > limit;
  const top = readdirSync(files.guard(scope), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.name === "ontology.yaml" ||
        (entry.isDirectory() && entry.name !== "artifacts" && entry.name !== ".knowledge-history"),
    )
    .map(({ name }) => `${scope}/${name}`);
  if ([...recordDirectories(db, scope), ...top].some(changed)) {
    throw new ScanRequired();
  }
}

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
  private readonly unproven = new Set<LoadedRecord>();
  private readonly sizes = new Map<string, number>();
  private readonly evidence: EvidenceInspector;
  private readonly scopedRoot: string;
  private readonly current;
  private readonly published;
  private ontology?: ReturnType<typeof resolveOntology>;
  private evidenceBytes = 0;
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
    this.current = db.prepare(
      `SELECT path,raw,
         EXISTS (SELECT 1 FROM keyword_rows_v2_${digest(binding)} k WHERE k.id=o.id AND k.hash=o.hash)
         OR (SELECT h.at FROM history h WHERE h.scope=o.scope AND h.id=o.id ORDER BY h.sequence DESC LIMIT 1)>? AS proven
       FROM observations o WHERE scope=? AND id=? AND hash!=''
       AND NOT EXISTS (SELECT 1 FROM keyword_withdrawals_v1 w WHERE w.binding=? AND w.id=o.id)
       AND NOT EXISTS (SELECT 1 FROM lifecycle_guards_v1 g WHERE g.binding=? AND g.id=o.id)`,
    );
    this.published = db.prepare(
      "SELECT path,raw FROM history WHERE scope=? AND id=? AND sequence<=? AND at<=? ORDER BY sequence DESC LIMIT 1",
    );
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
  private load(id: string): LoadedRecord | undefined {
    if (this.loaded.has(id)) {
      return this.loaded.get(id);
    }
    if (this.loaded.size >= MAX_LOADED_RECORDS) {
      throw new ScanRequired();
    }
    this.loaded.set(id, undefined);
    const scope = scopeKey(this.scope);
    const row = this.current.get(this.indexedAt, scope, id, this.binding, this.binding);
    if (!row) {
      return undefined;
    }
    const file = String(row.path),
      raw = String(row.raw);
    if (this.files.read(`${scope}/${file}`) !== raw) {
      throw new ScanRequired();
    }
    const record = this.parse(file, raw);
    if (!record || !this.hasEvidence(record)) {
      return undefined;
    }
    if (!row.proven) {
      this.unproven.add(record);
    }
    this.loaded.set(id, record);
    return record;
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
    if ([...reachable].some((target) => this.unproven.has(target))) {
      throw new ScanRequired();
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
  assertNoUnseenFiles(db, files, key, lastCheckedAt(db, key, indexedAt));
  const rows = rowsBeforeCutoff(db, key, at);
  if (!rows.length) {
    throw new ScanRequired();
  }
  const pages = new Map<string, LoadedRecord>(),
    claims = new Map<string, LoadedRecord>();
  const records = new RecentRecords(db, files, scope, binding, indexedAt, rows[0]!.sequence, at);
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
  return renderRecentIndex([...pages.values()], [...claims.values()], at);
}
