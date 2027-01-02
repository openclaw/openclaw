import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
  runSqliteDeferredTransactionSync,
  runSqliteImmediateTransactionSync,
  tableExists,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Check } from "typebox/value";
import { parseKeywordQuery } from "./keyword-query.js";
import { observeLifecycleGuards } from "./lifecycle.js";
import {
  COMPACT_SNIPPET_CHARS,
  COMPACT_SNIPPET_LEAD_IN,
  SEARCH_HIGHLIGHT_MAX_BYTES,
} from "./limits.js";
import { effectiveRecord, mergeRedirects, referenceIds } from "./merge.js";
import type { LoadedRecord } from "./model.js";
import { expandTypes } from "./ontology.js";
import { queryFreshness } from "./query-freshness.js";
import { KEYWORD_STOPWORDS } from "./recall-keyword.js";
import {
  SearchInput,
  LookupInput,
  type SearchOutput,
  type LookupOutput,
  type WorkerSearchHit,
} from "./retrieval-contract.js";
import { digest } from "./scan-primitives.js";
import type { ScanResult } from "./scan-result.js";
import type { SemanticQuery, SemanticVector } from "./semantic-search.js";
import type { StorageTables } from "./storage-tables.js";
import { temporalPredicate } from "./temporal-query.js";
import { activeNow } from "./temporal.js";
import { snippetBounds } from "./text-window.js";

type Snapshot = ScanResult;
type Hit = SearchOutput["hits"][number];
const normalize = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

export function observeWithdrawals(db: DatabaseSync, records: LoadedRecord[], binding: string) {
  observeLifecycleGuards(db, records, binding);
  const insert = prepareSqliteQuerySync<{ id: string }>(db, (param) =>
    getNodeSqliteKysely<StorageTables>(db)
      .insertInto("keyword_withdrawals_v1")
      .values({ binding, id: param((r) => r.id) })
      .onConflict((oc) => oc.doNothing()),
  );
  for (const r of records) {
    if (r.lifecycle === "withdrawn") {
      insert(r);
    }
  }
}
export function withdrawnIds(db: DatabaseSync, binding: string): Set<string> {
  return new Set(
    db
      .prepare("SELECT id FROM keyword_withdrawals_v1 WHERE binding=?")
      .all(binding)
      .map((r) => String(r.id)),
  );
}

export function eligible(data: Snapshot, withdrawn = new Set<string>(), historical = true) {
  const counts = new Map<string, number>();
  for (const r of data.records) {
    counts.set(r.id, (counts.get(r.id) ?? 0) + 1);
  }
  const allowed = new Map(
    data.records
      .filter(
        (r) =>
          r.metadata.record_class !== "fixture" &&
          r.valid &&
          counts.get(r.id) === 1 &&
          r.lifecycle !== "withdrawn" &&
          !withdrawn.has(r.id) &&
          (historical || activeNow(r.metadata)),
      )
      .map((r) => [r.id, r]),
  );
  const redirects = mergeRedirects(data.records),
    target = (id: string) => (withdrawn.has(id) ? id : (redirects.get(id) ?? id));
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, r] of allowed) {
      if (referenceIds(r.metadata).some((ref) => !allowed.has(target(ref)))) {
        allowed.delete(id);
        changed = true;
      }
    }
  }
  const live = new Map([...redirects].filter(([from]) => !withdrawn.has(from)));
  return [...allowed.values()].map((r) => effectiveRecord(r, live));
}
function filtered(data: Snapshot, records: LoadedRecord[], input: LookupInput | SearchInput) {
  const types = input.type ? expandTypes(data.ontology, input.type) : null;
  // SAFETY: temporalPredicate reads only optional TimeFilter fields; a lookup without them matches all.
  const timeMatches = temporalPredicate(input as SearchInput);
  return records.filter(
    (r) =>
      timeMatches(r) &&
      (!input.kind || r.kind === input.kind) &&
      (!types || (r.kind === "page" ? types.has(r.type) : r.type === input.type)) &&
      (!input.tag || r.metadata.tags?.includes(input.tag)) &&
      (input.lifecycle === "all" || r.lifecycle === (input.lifecycle ?? "active")),
  );
}
const coverage = (data: Snapshot) => ({
  complete: data.issues.length === 0,
  message: data.issues.length
    ? "Some authorized source material has validation issues. Invalid, ambiguous, withdrawn and dependent records are excluded; inspect Activity & issues. Results do not establish a complete vault inventory."
    : "Current eligible scoped records only. Ranked search is not exhaustive vault listing.",
});
function passageMatchOffset(
  source: string,
  marked: string,
  marker: string,
  terms: ReadonlySet<string>,
) {
  const first = marked.indexOf(marker);
  let best = first;
  let bestCoverage = 1;
  let markupLength = 0;
  const lastMatch = new Map<string, number>();
  const openingWords = new Set<string>();
  const span = COMPACT_SNIPPET_CHARS - COMPACT_SNIPPET_LEAD_IN;
  const openingEnd = Math.max(first + span, snippetBounds(source, 0, COMPACT_SNIPPET_CHARS).end);
  for (let open = first; open !== -1;) {
    const textStart = open + marker.length;
    const close = marked.indexOf(marker, textStart);
    if (close === -1) {
      return first;
    }
    const start = open - markupLength;
    const end = start + close - textStart;
    const term = end - start <= span ? normalize(marked.slice(textStart, close)) : "";
    if (end <= openingEnd) {
      openingWords.add(term);
      bestCoverage = openingWords.size;
      if (bestCoverage === terms.size) {
        return first;
      }
    }
    if (terms.has(term)) {
      lastMatch.delete(term);
      lastMatch.set(term, start);
      let anchor = start;
      for (const [word, at] of lastMatch) {
        if (end - at <= span) {
          anchor = at;
          break;
        }
        lastMatch.delete(word);
      }
      if (lastMatch.size > bestCoverage) {
        bestCoverage = lastMatch.size;
        best = anchor;
        if (bestCoverage === terms.size) {
          break;
        }
      }
    }
    markupLength += 2 * marker.length;
    open = marked.indexOf(marker, close + marker.length);
  }
  return best;
}
function hit(
  r: LoadedRecord,
  field: Hit["snippet"]["field"],
  at: number,
  matches: string[],
  score: number | null,
): Hit {
  const value =
    field === "body" ? r.body : field === "title" ? r.title : (r.metadata.aliases ?? []).join("\n");
  const { start, end } = snippetBounds(value, Math.max(0, at - 100), 480);
  const bodyStart = r.raw.length - r.body.length;
  const line = (offset: number) => r.raw.slice(0, bodyStart + offset).split("\n").length;
  const { metadata, body: _body, raw: _raw, hash, ...record } = r;
  return {
    record,
    citation: { id: r.id, path: r.path, revision: r.revision, hash },
    snippet: {
      field,
      text: value.slice(start, end),
      start,
      end,
      startLine: field === "body" ? line(start) : null,
      endLine: field === "body" ? line(Math.max(start, end - 1)) : null,
      truncated: start > 0 || end < value.length,
    },
    matches,
    score,
    attribution: metadata.attribution ?? "",
    assertionOrigin: metadata.assertion_origin ?? "",
    evidence: (metadata.evidence ?? [])
      .slice(0, 3)
      .map(({ path, sha256, start_line, end_line }) =>
        Object.assign(
          { path, sha256 },
          start_line !== undefined ? { start_line } : {},
          end_line !== undefined ? { end_line } : {},
        ),
      ),
    evidenceTruncated: (metadata.evidence?.length ?? 0) > 3,
  };
}
export function exactLookup(
  data: Snapshot,
  input: LookupInput,
  withdrawn = new Set<string>(),
): LookupOutput {
  if (!Check(LookupInput, input) || !input.query.trim()) {
    throw new Error("Lookup requires a nonempty exact ID, name or alias and valid filters.");
  }
  const query = normalize(input.query),
    historical = input.lifecycle !== undefined && input.lifecycle !== "active";
  const redirects = mergeRedirects(data.records),
    asked = input.query.trim();
  const redirectedFrom =
    !historical && redirects.has(asked) && !withdrawn.has(asked) ? asked : undefined;
  const exactId = redirectedFrom ? redirects.get(asked)! : asked;
  const matches = filtered(data, eligible(data, withdrawn, historical), input)
    .flatMap((r) => {
      const fields = [
        ...(r.id === exactId ? ["id"] : []),
        ...(normalize(r.title) === query ? ["title"] : []),
        ...((r.metadata.aliases ?? []).some((alias) => normalize(alias) === query)
          ? ["aliases"]
          : []),
      ];
      const field = fields.includes("title")
        ? "title"
        : fields.includes("aliases")
          ? "aliases"
          : "body";
      const at =
        field === "aliases"
          ? (r.metadata.aliases ?? [])
              .join("\n")
              .indexOf((r.metadata.aliases ?? []).find((alias) => normalize(alias) === query)!)
          : 0;
      return fields.length ? [hit(r, field, at, fields, null)] : [];
    })
    .toSorted((a, b) => a.record.id.localeCompare(b.record.id));
  const offset = input.offset ?? 0,
    limit = input.limit ?? 20;
  const hits = matches.slice(offset, offset + limit);
  const result: LookupOutput = {
    hits,
    resultCount: hits.length,
    total: matches.length,
    outcome: matches.length === 0 ? "missing" : matches.length === 1 ? "found" : "ambiguous",
    offset,
    nextOffset: offset + limit < matches.length ? offset + limit : null,
    freshness: queryFreshness(data.checkedAt),
    coverage: coverage(data),
    ...(redirectedFrom ? { redirectedFrom } : {}),
  };
  const pages = matches.filter((h) => h.record.kind === "page");
  if (
    result.outcome === "ambiguous" &&
    pages.length === matches.length &&
    new Set(pages.map((h) => h.record.type)).size === 1
  ) {
    result.coverage = {
      ...result.coverage,
      message:
        `${result.coverage.message} These ${pages.length} pages share this name; if they are one entity, merge them with knowledge_merge instead of choosing one.`.slice(
          0,
          500,
        ),
    };
  }
  return result;
}

export function keywordExpression(input: SearchInput, mode = input.mode): string {
  if (!Check(SearchInput, input)) {
    throw new Error("Invalid keyword search input.");
  }
  let tokens = parseKeywordQuery(input.query);
  if (!tokens) {
    throw new Error("Keyword search requires 1–64 word tokens. Use exact lookup for a name or ID.");
  }
  if (input.mode === undefined) {
    const content = tokens.filter((word) => !KEYWORD_STOPWORDS.has(word.toLowerCase()));
    if (!content.length) {
      return '""';
    }
    if (mode === "any" || mode === "all") {
      tokens = content;
    }
  }
  const spellingsOf = (t: string) => [...new Set([t, t.normalize("NFC"), t.normalize("NFD")])];
  if (mode === "phrase") {
    const alternatives = [
      ...new Set(
        [tokens, tokens.map((t) => t.normalize("NFC")), tokens.map((t) => t.normalize("NFD"))].map(
          (words) => `"${words.join(" ")}"`,
        ),
      ),
    ];
    return alternatives.length === 1 ? alternatives[0]! : `(${alternatives.join(") OR (")})`;
  }
  return tokens
    .map((t) => {
      const forms = spellingsOf(t);
      return forms.length === 1 ? `"${forms[0]!}"` : `(${forms.map((f) => `"${f}"`).join(" OR ")})`;
    })
    .join(mode === "any" ? " OR " : " AND ");
}

const FTS_COLUMNS =
  "id UNINDEXED, title, aliases, body, tokenize='porter unicode61 remove_diacritics 2'";
const LEGACY_TABLES = [
  "keyword_fts_v1_",
  "keyword_rows_v1_",
  "keyword_history_fts_v1_",
  "keyword_history_rows_v1_",
];

function keywordCorpora(data: Snapshot, withdrawn: Set<string>) {
  const active = eligible(data, withdrawn, false),
    historical = eligible(data, withdrawn, true);
  const byId = new Map(historical.map((r) => [r.id, r])),
    now = new Map(active.map((r) => [r.id, r])),
    targets = new Map<string, LoadedRecord>();
  for (const r of historical) {
    const visited = new Set<string>();
    let next = r.lifecycle === "superseded" ? r.metadata.superseded_by : undefined;
    while (next !== undefined && !visited.has(next)) {
      visited.add(next);
      const target = now.get(next);
      if (target) {
        targets.set(r.id, target);
        break;
      }
      const step = byId.get(next);
      next = step?.lifecycle === "superseded" ? step.metadata.superseded_by : undefined;
    }
  }
  return { active, historical, targets, history: historical.filter((r) => targets.has(r.id)) };
}

function syncFts(db: DatabaseSync, table: string, rows: string, records: LoadedRecord[]) {
  const wanted = new Map(records.map((r) => [r.id, r]));
  const remove = db.prepare(`DELETE FROM ${table} WHERE rowid=?`),
    untrack = db.prepare(`DELETE FROM ${rows} WHERE id=?`);
  for (const row of db.prepare(`SELECT id,hash,fts_rowid FROM ${rows}`).all()) {
    const r = wanted.get(String(row.id));
    if (r && r.hash === row.hash) {
      wanted.delete(r.id);
      continue;
    }
    remove.run(row.fts_rowid!);
    untrack.run(row.id!);
  }
  const insert = db.prepare(`INSERT INTO ${table}(id,title,aliases,body) VALUES (?,?,?,?)`),
    track = db.prepare(`INSERT INTO ${rows} VALUES (?,?,?)`);
  for (const r of wanted.values()) {
    track.run(
      r.id,
      r.hash,
      insert.run(r.id, r.title, (r.metadata.aliases ?? []).join("\n"), r.body).lastInsertRowid,
    );
  }
}

function reconcileKeywordIndex(
  db: DatabaseSync,
  data: Snapshot,
  records: LoadedRecord[],
  history: LoadedRecord[],
  binding: string,
  generation: string,
) {
  const suffix = digest(binding);
  const tables = [
    { table: `keyword_fts_v2_${suffix}`, rows: `keyword_rows_v2_${suffix}`, records },
    {
      table: `keyword_history_fts_v2_${suffix}`,
      rows: `keyword_history_rows_v2_${suffix}`,
      records: history,
    },
  ] as const;
  const snapshot = digest(
    JSON.stringify([
      FTS_COLUMNS,
      generation,
      data.ontology?.fingerprint,
      records.map((r) => [r.id, r.path, r.hash, r.revision]),
      history.map((r) => [r.id, r.path, r.hash, r.revision]),
    ]),
  );
  const untracked = tables.filter(
    ({ table, rows }) => !tableExists(db, rows) || !tableExists(db, table),
  );
  const state = db.prepare("SELECT * FROM keyword_state_v1 WHERE binding=?").get(binding);
  let indexedAt = String(state?.indexed_at ?? "");
  if (untracked.length || state?.snapshot !== snapshot) {
    indexedAt = runSqliteImmediateTransactionSync(
      db,
      () => {
        for (const prefix of LEGACY_TABLES) {
          db.exec(`DROP TABLE IF EXISTS ${prefix}${suffix}`);
        }
        for (const entry of tables) {
          const { table, rows, records: wanted } = entry;
          db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(${FTS_COLUMNS})`);
          db.exec(
            `CREATE TABLE IF NOT EXISTS ${rows} (id TEXT PRIMARY KEY, hash TEXT NOT NULL, fts_rowid INTEGER NOT NULL) STRICT`,
          );
          if (untracked.includes(entry)) {
            db.exec(`DELETE FROM ${table}`);
            db.exec(`DELETE FROM ${rows}`);
          }
          syncFts(db, table, rows, wanted);
        }
        const updatedAt = new Date().toISOString();
        const updated = { snapshot, indexed_at: updatedAt };
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<StorageTables>(db)
            .insertInto("keyword_state_v1")
            .values({ binding, ...updated })
            .onConflict((oc) => oc.column("binding").doUpdateSet(updated)),
        );
        return updatedAt;
      },
      { operationLabel: "knowledge.keyword.reconcile" },
    );
  }
  return { table: tables[0].table, historyTable: tables[1].table, snapshot, indexedAt };
}

function completeMatchOrder(corpus: string, allTerms?: string): string {
  return allTerms ? `rowid IN (SELECT rowid FROM ${corpus} WHERE ${corpus} MATCH ?) DESC,` : "";
}

function followReplacements(
  db: DatabaseSync,
  corpus: string,
  expression: string,
  history: Map<string, LoadedRecord>,
  targets: Map<string, LoadedRecord>,
  direct: () => Set<string>,
  allTerms?: string,
) {
  const matched = db
    .prepare(
      `SELECT id FROM ${corpus} WHERE ${corpus} MATCH ? ORDER BY ${completeMatchOrder(corpus, allTerms)}bm25(${corpus},0,8,6,1),id`,
    )
    .all(expression, ...(allTerms ? [allTerms] : []))
    .map((row) => String(row.id));
  if (!matched.length) {
    return [];
  }
  const seen = direct(),
    out: { record: LoadedRecord; via: LoadedRecord }[] = [];
  for (const id of matched) {
    const record = targets.get(id)!;
    if (!seen.has(record.id)) {
      seen.add(record.id);
      out.push({ record, via: history.get(id)! });
    }
  }
  return out;
}

export function verifyKeywordIndex(
  db: DatabaseSync,
  data: Snapshot,
  binding: string,
  generation: string,
  withdrawn = new Set<string>(),
): Set<string> | null {
  try {
    const { active, history } = keywordCorpora(data, withdrawn);
    const { table } = reconcileKeywordIndex(db, data, active, history, binding, generation);
    return new Set(
      db
        .prepare(`SELECT id FROM ${table}`)
        .all()
        .map((r) => String(r.id)),
    );
  } catch {
    return null;
  }
}

const TEMP_CORPUS_CACHE_MAX = 4;
const tempCorpusCaches = new WeakMap<DatabaseSync, Map<string, string>>();

function tempTableExists(db: DatabaseSync, name: string): boolean {
  try {
    db.prepare(`SELECT 1 FROM temp.${name} LIMIT 0`).get();
    return true;
  } catch {
    return false;
  }
}

function cachedTemporaryCorpus(
  db: DatabaseSync,
  cache: Map<string, string>,
  kind: "records" | "history",
  binding: string,
  snapshot: string,
  records: LoadedRecord[],
): string {
  const key = digest(
    JSON.stringify([kind, binding, snapshot, records.map((r) => [r.id, r.revision, r.hash])]),
  );
  const cached = cache.get(key);
  if (cached) {
    if (tempTableExists(db, cached)) {
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    cache.delete(key);
  }
  const prefix = kind === "records" ? "keyword_query_v2_" : "keyword_history_query_v2_";
  const name = `${prefix}${key.slice(0, 24)}`;
  db.exec(`DROP TABLE IF EXISTS temp.${name}`);
  db.exec(`CREATE VIRTUAL TABLE temp.${name} USING fts5(${FTS_COLUMNS})`);
  const insert = db.prepare(`INSERT INTO temp.${name}(id,title,aliases,body) VALUES (?,?,?,?)`);
  for (const r of records) {
    insert.run(r.id, r.title, (r.metadata.aliases ?? []).join("\n"), r.body);
  }
  cache.set(key, name);
  while (cache.size > TEMP_CORPUS_CACHE_MAX) {
    const oldest = cache.entries().next().value;
    if (!oldest) {
      break;
    }
    const [oldestKey, oldestName] = oldest;
    cache.delete(oldestKey);
    if (oldestName !== name) {
      db.exec(`DROP TABLE IF EXISTS temp.${oldestName}`);
    }
  }
  return name;
}

function semanticPage(
  lexical: string[],
  complete: Set<string>,
  related: Map<string, number>,
  offset: number,
  limit: number,
) {
  const scores = new Map<string, number>();
  for (const [rank, id] of lexical.entries()) {
    scores.set(id, 1 / (61 + rank));
  }
  const lexicalIds = new Set(lexical);
  const isComplete = (id: string) => lexicalIds.has(id) && complete.has(id);
  for (const [id, similarity] of related) {
    scores.set(id, (scores.get(id) ?? 0) + similarity);
  }
  const ids = [...scores.keys()].toSorted(
    (a, b) =>
      Number(isComplete(b)) - Number(isComplete(a)) ||
      scores.get(b)! - scores.get(a)! ||
      (related.get(b) ?? 0) - (related.get(a) ?? 0),
  );
  return {
    total: ids.length,
    ids: ids.slice(offset, offset + limit),
    lexicalIds,
  };
}

export function keywordSearch(
  db: DatabaseSync,
  data: Snapshot,
  input: SearchInput,
  binding: string,
  generation: string,
  withdrawn = new Set<string>(),
  minScore?: number,
  semantic?: SemanticQuery & { entries: ReadonlyMap<string, SemanticVector> },
  includeMatchOffset = false,
): SearchOutput {
  const strictExpression = keywordExpression(input),
    offset = input.offset ?? 0,
    limit = input.limit ?? 20;
  const base = {
    mode: "keyword" as const,
    queryMode: input.mode ?? "all",
    offset,
    freshness: queryFreshness(data.checkedAt),
    coverage: coverage(data),
  };
  const current = (input.lifecycle ?? "active") === "active",
    { active, historical, targets, history } = keywordCorpora(data, withdrawn),
    records = current ? active : historical,
    selected = filtered(data, records, input);
  const selectedIds = new Set(selected.map((r) => r.id)),
    ranked = current ? history.filter((r) => selectedIds.has(targets.get(r.id)!.id)) : [];
  try {
    const { table, historyTable, snapshot, indexedAt } = reconcileKeywordIndex(
      db,
      data,
      records,
      history,
      binding,
      generation,
    );
    const existingCache = tempCorpusCaches.get(db);
    let stagedCache: Map<string, string> | undefined;
    const tempCache = () => (stagedCache ??= new Map(existingCache));
    const output = runSqliteDeferredTransactionSync(
      db,
      (): SearchOutput => {
        const corpus =
            selected.length === records.length
              ? table
              : cachedTemporaryCorpus(db, tempCache(), "records", binding, snapshot, selected),
          historyCorpus =
            !current || ranked.length === 0 || ranked.length === history.length
              ? historyTable
              : cachedTemporaryCorpus(db, tempCache(), "history", binding, snapshot, ranked);
        let marker = "\u001f";
        while (
          selected.some((r) =>
            [r.title, r.body, ...(r.metadata.aliases ?? [])].some((v) => v.includes(marker)),
          )
        ) {
          marker = marker === "\u001f" ? "\u001e" : randomUUID();
        }
        const passageTerms = new Set(
          marker.length === 1 && input.mode !== "phrase"
            ? (parseKeywordQuery(input.query) ?? []).map(normalize)
            : [],
        );
        const fieldExpression = keywordExpression(
          input,
          input.mode === "phrase" ? "phrase" : "any",
        );
        const matched = `FROM ${corpus} WHERE ${corpus} MATCH ?`;
        const count = db.prepare(`SELECT count(*) AS n ${matched}`);
        let expression = strictExpression;
        let total = Number(count.get(expression)!.n);
        let preferAllTerms: string | undefined;
        if (
          input.mode === undefined &&
          total === 0 &&
          fieldExpression !== expression &&
          !(
            ranked.length &&
            db
              .prepare(`SELECT 1 FROM ${historyCorpus} WHERE ${historyCorpus} MATCH ? LIMIT 1`)
              .get(expression)
          )
        ) {
          expression = fieldExpression;
          base.queryMode = "any";
          total = Number(count.get(expression)!.n);
          const allTerms = keywordExpression(input, "all");
          if (allTerms !== strictExpression && allTerms !== expression) {
            preferAllTerms = allTerms;
          }
        }
        // Public scores negate SQLite's BM25. Filter before slicing so a lower-scoring
        // complete match cannot hide an eligible partial match on the next page.
        const score = `bm25(${corpus},0,8,6,1)`;
        const eligibleRows = minScore === undefined ? matched : `${matched} AND ${score} <= ?`;
        const bindings = minScore === undefined ? [expression] : [expression, -minScore];
        if (minScore !== undefined) {
          total = Number(db.prepare(`SELECT count(*) AS n ${eligibleRows}`).get(...bindings)!.n);
        }
        let building = false;
        const related = new Map<string, number>();
        if (semantic && current && (input.mode === undefined || input.mode === "any")) {
          const floor = Math.max(semantic.minimum, minScore ?? 0);
          const queryNormSquared = semantic.vector.reduce((sum, value) => sum + value * value, 0);
          for (const record of selected) {
            const saved = semantic.entries.get(record.id);
            if (
              !saved ||
              saved.revision !== record.revision ||
              saved.hash !== record.hash ||
              saved.vector.length !== semantic.vector.length
            ) {
              building = true;
              continue;
            }
            let dot = 0;
            let recordNormSquared = 0;
            for (let i = 0; i < saved.vector.length; i++) {
              const a = saved.vector[i]!;
              const b = semantic.vector[i]!;
              dot += a * b;
              recordNormSquared += a * a;
            }
            const similarity = dot / Math.sqrt(recordNormSquared * queryNormSquared);
            if (similarity >= floor) {
              related.set(record.id, Math.min(1, similarity));
            }
          }
        }
        if (related.size && minScore !== undefined) {
          const excluded = db
            .prepare(
              `SELECT id ${matched} AND ${score} > ? AND id IN (SELECT value FROM json_each(?))`,
            )
            .all(expression, -minScore, JSON.stringify([...related.keys()]));
          for (const row of excluded) {
            related.delete(String(row.id));
          }
        }
        if (related.size > 20) {
          const top = [...related]
            .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, 20);
          related.clear();
          for (const [id, value] of top) {
            related.set(id, value);
          }
        }
        const page = related.size
          ? (() => {
              const lexical = db
                .prepare(
                  `SELECT id ${eligibleRows} ORDER BY ${completeMatchOrder(corpus, preferAllTerms)}${score},id`,
                )
                .all(...bindings, ...(preferAllTerms ? [preferAllTerms] : []))
                .map((row) => String(row.id));
              const all = keywordExpression(input, "all");
              const complete = new Set(
                all === expression
                  ? lexical
                  : db
                      .prepare(`SELECT id ${eligibleRows}`)
                      .all(all, ...(minScore === undefined ? [] : [-minScore]))
                      .map((row) => String(row.id)),
              );
              return semanticPage(lexical, complete, related, offset, limit);
            })()
          : undefined;
        if (page) {
          total = page.total;
        }
        const rows = db
          .prepare(`SELECT id,${score} AS score,
      CASE WHEN length(CAST(body AS BLOB))<=${SEARCH_HIGHLIGHT_MAX_BYTES} THEN highlight(${corpus},1,?,'') END AS title,
      CASE WHEN length(CAST(body AS BLOB))<=${SEARCH_HIGHLIGHT_MAX_BYTES} THEN highlight(${corpus},2,?,'') END AS aliases,
      CASE WHEN length(CAST(body AS BLOB))<=${SEARCH_HIGHLIGHT_MAX_BYTES} THEN highlight(${corpus},3,?,?) END AS body
      ${eligibleRows}${page ? " AND id IN (SELECT value FROM json_each(?))" : ""}
      ORDER BY ${completeMatchOrder(corpus, preferAllTerms)}score,id LIMIT ? OFFSET ?`)
          .all(
            marker,
            marker,
            marker,
            passageTerms.size > 1 ? marker : "",
            ...bindings,
            ...(page ? [JSON.stringify(page.ids)] : []),
            ...(preferAllTerms ? [preferAllTerms] : []),
            limit,
            page ? 0 : offset,
          );
        const byId = new Map(selected.map((r) => [r.id, r]));
        const columnMatch = db.prepare(
          `SELECT 1 FROM ${corpus} WHERE id=? AND ${corpus} MATCH ? LIMIT 1`,
        );
        const lexicalHits = rows.map((row) => {
          if (row.body === null) {
            const fields = (["title", "aliases", "body"] as const).filter((field) =>
              columnMatch.get(row.id!, `${field} : (${fieldExpression})`),
            );
            const field = fields.includes("body") ? "body" : (fields[0] ?? "title");
            const result = hit(byId.get(String(row.id))!, field, 0, fields, -Number(row.score));
            result.snippet.matchLocated = false;
            return result;
          }
          const fields = (["title", "aliases", "body"] as const).filter((field) =>
            String(row[field]).includes(marker),
          );
          const field = fields.includes("body") ? "body" : (fields[0] ?? "title");
          const record = byId.get(String(row.id))!;
          const marked = String(row[field]);
          const passage = field === "body" && record.body.length > 480 && passageTerms.size > 1;
          const at = passage
            ? passageMatchOffset(record.body, marked, marker, passageTerms)
            : Math.max(0, marked.indexOf(marker));
          const result: WorkerSearchHit = hit(record, field, at, fields, -Number(row.score));
          if (
            includeMatchOffset &&
            passage &&
            result.snippet.start === 0 &&
            at > COMPACT_SNIPPET_LEAD_IN
          ) {
            result.compactMatchOffset = at;
            if (
              result.snippet.text.includes("<!--") &&
              record.body.includes("-->", result.snippet.end - 2)
            ) {
              result.compactCommentContinues = true;
            }
          }
          return result;
        });
        const hits = page
          ? page.ids.map((id) => {
              const lexical = lexicalHits.find((h) => h.record.id === id);
              if (lexical) {
                return lexical;
              }
              const record = byId.get(id)!;
              const result: WorkerSearchHit = hit(
                record,
                "body",
                0,
                ["semantic"],
                related.get(id)!,
              );
              result.snippet.matchLocated = false;
              if (
                includeMatchOffset &&
                result.snippet.text.includes("<!--") &&
                record.body.includes("-->", result.snippet.end - 2)
              ) {
                result.compactCommentContinues = true;
              }
              return result;
            })
          : lexicalHits;
        const followed =
          ranked.length && minScore === undefined
            ? followReplacements(
                db,
                historyCorpus,
                expression,
                new Map(ranked.map((r) => [r.id, r])),
                targets,
                () => {
                  if (page) {
                    return new Set([...page.lexicalIds, ...related.keys()]);
                  }
                  const ids = db.prepare(`SELECT id FROM ${corpus} WHERE ${corpus} MATCH ?`);
                  return new Set(ids.all(expression).map((r) => String(r.id)));
                },
                preferAllTerms,
              )
            : [];
        const from = Math.max(0, offset - total);
        for (const { record, via } of followed.slice(from, from + limit - hits.length)) {
          const result = hit(record, "body", 0, ["superseded"], null);
          result.snippet.matchLocated = false;
          result.via = {
            id: via.id,
            title: via.title,
            path: via.path,
            revision: via.revision,
            hash: via.hash,
          };
          hits.push(result);
        }
        const combined = total + followed.length;
        return {
          ...base,
          ...(semantic
            ? { semantic: building ? ("building" as const) : ("enabled" as const) }
            : {}),
          freshness: queryFreshness(data.checkedAt, indexedAt),
          hits,
          resultCount: hits.length,
          total: combined,
          nextOffset: offset + limit < combined ? offset + limit : null,
          index: {
            state: "ready",
            lag: false,
            snapshot: semantic
              ? digest(snapshot + semantic.identity + JSON.stringify([...related]))
              : snapshot,
            message: page
              ? "Keyword and semantic retrieval. Semantic-only results use cosine similarity and an opening excerpt."
              : "Indexed from the current reconciled scope. Relaxed searches prefer matches on all non-stopwords, then rank by BM25. Compare scores only within this query and snapshot.",
          },
        };
      },
      { operationLabel: "knowledge.keyword.search" },
    );
    if (stagedCache) {
      tempCorpusCaches.set(db, stagedCache);
    }
    return output;
  } catch {
    return {
      ...base,
      hits: [],
      resultCount: 0,
      total: null,
      nextOffset: null,
      index: {
        state: "unavailable",
        lag: null,
        snapshot: null,
        message:
          "Keyword indexing/query failed; no stale results returned. Retry search to rebuild or inspect the plugin-owned SQLite state. Exact lookup and record listing remain available.",
      },
    };
  }
}
