import type { DatabaseSync } from "node:sqlite";
import { runSqliteImmediateTransactionSync } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { Static } from "typebox";
import { Check } from "typebox/value";
import {
  type ChronicleOutput,
  TimelineInput,
  DayInput,
  SinceInput,
  LastSeenInput,
  type LastSeenOutput,
} from "./chronicle-contract.js";
import { assertSourceGrouping, sourceRows } from "./chronicle-groups.js";
import { reconcileChronicle, chronologicalIds, entityRecordIds } from "./chronicle-index.js";
import { resolveLinks } from "./markdown-links.js";
import { linkTargets, mergeRedirects } from "./merge.js";
import type { LoadedRecord } from "./model.js";
import { queryFreshness } from "./query-freshness.js";
import { eligible } from "./retrieval.js";
import {
  calendarDay,
  dateInterval,
  recordDate,
  sameTemporalDate,
  shiftDay,
  type TimeField,
  timeBounds,
} from "./temporal-query.js";
import { digest, type SampleVault } from "./vault.js";

type Snapshot = Awaited<ReturnType<SampleVault["scan"]>>;
export type ChronicleSource = {
  db: DatabaseSync;
  data: Snapshot;
  binding: string;
  withdrawn: Set<string>;
};
type Row = { row: ChronicleOutput["items"][number]; source?: LoadedRecord };

/** Render a compact source-addressable temporal result without exposing raw frontmatter. */
function item(
  record: LoadedRecord,
  field: TimeField,
  visible: Set<string>,
  date = recordDate(record, field)!,
  summary = record.body.trim(),
): ChronicleOutput["items"][number] {
  return {
    record: reference(record, visible),
    date,
    dateField: field,
    precision: date.length === 10 ? "day" : "instant",
    summary: truncateUtf16Safe(summary, 1000),
    entities: (record.metadata.entities ?? []).filter((id) => visible.has(id)),
    ...(record.metadata.source_page && visible.has(record.metadata.source_page)
      ? { sourcePage: record.metadata.source_page }
      : {}),
    evidenceCount: record.metadata.evidence?.length ?? 0,
  };
}

/** Lifecycle and replacement identities are filtered through the same authorized result set. */
function reference(record: LoadedRecord, visible: Set<string>) {
  const { id, title, path, kind, type, revision, hash, lifecycle } = record;
  const replacement = record.metadata.superseded_by;
  return {
    id,
    title,
    path,
    kind,
    type,
    revision,
    hash,
    lifecycle,
    ...(replacement && visible.has(replacement) ? { supersededBy: replacement } : {}),
    ...(record.metadata.expires_at ? { expiresAt: record.metadata.expires_at } : {}),
  };
}

/** Validate a day/week query and compare timestamp calendar days in the requested zone. */
function dayPredicate(input: DayInput): (value: string) => boolean {
  dateInterval(input.date);
  // Construct even for an empty result, so invalid zones never masquerade as no matches.
  calendarDay(input.date, input.timezone);
  const weekday = new Date(input.date).getUTCDay();
  const first = input.week ? shiftDay(input.date, -(weekday + 6) % 7) : input.date;
  const last = input.week ? shiftDay(first, 6) : first;
  return (value) => {
    const day = calendarDay(value, input.timezone);
    return day >= first && day <= last;
  };
}

/** Query one authoritative scoped snapshot through its rebuildable SQLite date index. */
function readChronicle(
  requested: TimelineInput,
  source?: ChronicleSource,
  onDay?: DayInput,
  order = requested.order ?? "desc",
): ChronicleOutput {
  assertSourceGrouping(requested);
  const predicate = onDay ? dayPredicate(onDay) : undefined;
  if (!source) {
    // Preserve the unprovisioned cursor without opening or creating storage.
    timeBounds(requested);
    const snapshot = digest(
      JSON.stringify([
        "unprovisioned",
        { ...requested, offset: undefined, limit: undefined, snapshot: undefined },
        onDay,
      ]),
    );
    return chroniclePage(requested, snapshot);
  }
  const { db, data, binding, withdrawn } = source;
  const records = eligible(data, withdrawn, requested.eligibility === "include_inactive");
  // An entity filter naming a merged page asks about the page it was merged into.
  const merged = mergeRedirects(data.records).get(requested.entity ?? "");
  const input = {
    ...requested,
    order,
    entity: merged && !withdrawn.has(requested.entity!) ? merged : requested.entity,
  };
  const byId = new Map(records.map((r) => [r.id, r])),
    visible = new Set(byId.keys());
  const field = input.timeField ?? "occurred_at";
  let { snapshot, ids } = runSqliteImmediateTransactionSync(
    db,
    () => ({
      snapshot: reconcileChronicle(db, records, binding),
      ids: input.group
        ? entityRecordIds(db, binding, input.entity!)
        : chronologicalIds(db, binding, input),
    }),
    { operationLabel: "knowledge.chronicle" },
  );
  // A cursor belongs to both a source snapshot and a particular query.
  snapshot = digest(
    JSON.stringify([
      snapshot,
      field,
      input.entity ?? null,
      input.kind ?? null,
      input.since ?? null,
      input.until ?? null,
      order,
      input.eligibility ?? "current",
      input.includeSources ?? false,
      input.group ?? null,
      onDay ? [onDay.date, onDay.week ?? false, onDay.timezone ?? "UTC"] : null,
    ]),
  );
  const result = chroniclePage(input, snapshot, data);
  if (input.entity && (!byId.has(input.entity) || byId.get(input.entity)!.kind !== "page")) {
    ids = [];
  }
  const matched = input.group
    ? groupedRows(input, ids, byId, visible, linkTargets(data.records, records))
    : recordRows(input, field, ids, byId, visible, predicate);
  const offset = result.offset,
    limit = input.limit ?? 20;
  result.total = matched.length;
  // Admit each row together with its source summary and final continuation metadata.
  for (const build of matched.slice(offset, offset + limit)) {
    const { row, source } = build();
    const sources = result.sources ? [...result.sources] : undefined;
    if (sources && source && !sources.some((r) => r.id === source.id)) {
      sources.push(reference(source, visible));
    }
    const count = result.items.length + 1;
    const candidate = {
      ...result,
      items: [...result.items, row],
      ...(sources ? { sources } : {}),
      nextOffset: offset + count < matched.length ? offset + count : null,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > 24 * 1024) {
      if (!result.items.length) {
        throw new Error("Temporal record exceeds response budget; inspect the record directly.");
      }
      break;
    }
    result.items = candidate.items;
    result.nextOffset = candidate.nextOffset;
    if (sources) {
      result.sources = sources;
    }
  }
  return result;
}

/** Dated records in index order; rows are built only for the requested window. */
function recordRows(
  input: TimelineInput,
  field: TimeField,
  ids: string[],
  byId: Map<string, LoadedRecord>,
  visible: Set<string>,
  predicate?: (value: string) => boolean,
): Array<() => Row> {
  // Group only explicit representations of the same source event with an identical date.
  // Dated claims about other events remain separate even when sourced from that meeting.
  const candidates = ids
    .map((id) => byId.get(id)!)
    .filter((r) => r && (!input.kind || r.type === input.kind));
  const represented = new Set(
    candidates
      .filter(
        (r) =>
          r.metadata.source_event &&
          r.metadata.source_page &&
          sameTemporalDate(
            recordDate(r, field),
            byId.has(r.metadata.source_page)
              ? recordDate(byId.get(r.metadata.source_page)!, field)
              : undefined,
          ),
      )
      .map((r) => r.metadata.source_page!),
  );
  return candidates
    .filter(
      (r) =>
        (field !== "occurred_at" || !represented.has(r.id)) &&
        (!predicate || predicate(recordDate(r, field)!)),
    )
    .map((record) => () => {
      const row = item(record, field, visible);
      const source = row.sourcePage
        ? byId.get(row.sourcePage)
        : record.kind === "page"
          ? record
          : undefined;
      return { row, ...(source ? { source } : {}) };
    });
}

/** One row per dated source of the entity, filtered and ordered by the row's date. */
function groupedRows(
  input: TimelineInput,
  ids: string[],
  byId: Map<string, LoadedRecord>,
  visible: Set<string>,
  targets: ReturnType<typeof linkTargets>,
): Array<() => Row> {
  const { start, end } = timeBounds(input),
    sign = input.order === "asc" ? 1 : -1;
  return sourceRows(
    input.entity!,
    ids.flatMap((id) => byId.get(id) ?? []),
    byId,
  )
    .map((row) => ({ row, interval: dateInterval(row.date) }))
    .filter(
      ({ interval }) =>
        (start === null || interval.end >= start) && (end === null || interval.start <= end),
    )
    .toSorted(
      (a, b) =>
        sign * (a.interval.start - b.interval.start) ||
        sign * (a.row.record.id < b.row.record.id ? -1 : a.row.record.id > b.row.record.id ? 1 : 0),
    )
    .map(({ row }) => () => {
      // A standalone claim keeps its source reference, as an ungrouped row does.
      const base = item(row.record, "occurred_at", visible, row.date, row.summary);
      const source =
        row.record.kind === "page"
          ? row.record
          : base.sourcePage
            ? byId.get(base.sourcePage)
            : undefined;
      // Resolve links in the record the summary came from, as a record read does.
      const links = row.author
        ? resolveLinks(row.author, targets.candidates, targets.canonical)
            .flatMap((link) =>
              link.status === "resolved" && link.id && visible.has(link.id)
                ? [{ href: link.href, id: link.id }]
                : [],
            )
            .slice(0, 100)
        : [];
      return {
        row: {
          ...base,
          ...(row.claims === undefined ? {} : { claims: row.claims }),
          ...(row.note ? { noteRecord: row.note.id } : {}),
          ...(links.length ? { links } : {}),
        },
        ...(source ? { source } : {}),
      };
    });
}

/** Fence the query cursor and initialize the page, including for an unprovisioned store. */
function chroniclePage(input: TimelineInput, snapshot: string, data?: Snapshot): ChronicleOutput {
  if (input.snapshot && input.snapshot !== snapshot) {
    throw new Error("Knowledge changed; restart temporal pagination without offset or snapshot.");
  }
  return {
    items: [],
    total: 0,
    offset: input.offset ?? 0,
    nextOffset: null,
    snapshot,
    freshness: queryFreshness(data?.checkedAt ?? new Date().toISOString()),
    ...(input.includeSources ? { sources: [] } : {}),
    coverage: {
      complete: !data?.issues.length,
      message: !data
        ? "This store has not been provisioned; no dated records are available."
        : "Includes structured days and timestamps. For month-only or year-only claims, list records without a date filter. Dates are never inferred from prose. " +
          (data.issues.length
            ? "Some authorized source material has validation issues; inspect diagnostics."
            : ""),
    },
  };
}

export function chronicle(input: TimelineInput, source?: ChronicleSource, onDay?: DayInput) {
  if (!Check(TimelineInput, input) || (onDay && !Check(DayInput, onDay))) {
    throw new Error("Invalid temporal query input.");
  }
  return readChronicle(input, source, onDay);
}

export function chronicleDay(input: DayInput, source?: ChronicleSource) {
  if (!Check(DayInput, input)) {
    throw new Error("Invalid temporal query input.");
  }
  const { date: _date, timezone: _zone, week: _week, ...filters } = input;
  return readChronicle(filters, source, input, "asc");
}

export function chronicleSince(input: SinceInput, source?: ChronicleSource) {
  if (!Check(SinceInput, input)) {
    throw new Error("Invalid since query input.");
  }
  return readChronicle(input, source, undefined, "asc");
}

export function chronicleLastSeen(
  input: LastSeenInput,
  source?: ChronicleSource,
): Static<typeof LastSeenOutput> {
  if (!Check(LastSeenInput, input)) {
    throw new Error("Invalid last-seen input.");
  }
  const { entity, eligibility, includeSources } = input;
  const until = input.occurredOnOrBefore ?? new Date().toISOString();
  const { items, snapshot, freshness, sources } = readChronicle(
    { entity, until, eligibility, includeSources, limit: 1 },
    source,
  );
  return {
    entity,
    selection: {
      timeField: "occurred_at",
      onOrBefore: until,
      eligibility: eligibility ?? "current",
    },
    last: items[0] ?? null,
    snapshot,
    freshness,
    ...(sources ? { sources } : {}),
    message: source
      ? "Latest eligible dated context; a mention is not proof of contact. No match does not establish absence of an interaction."
      : "This store has not been provisioned; no dated context is available. Absence is not proof of no interaction.",
  };
}
