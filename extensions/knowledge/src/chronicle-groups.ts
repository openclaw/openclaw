import type { TimelineInput } from "./chronicle-contract.js";
import { recordOccurrence } from "./claim-occurrence.js";
import type { LoadedRecord } from "./model.js";
import { dateInterval, recordDate } from "./temporal-query.js";

type SourceRow = {
  record: LoadedRecord;
  date: string;
  summary: string;
  claims?: number;
  note?: LoadedRecord;
  author?: LoadedRecord;
};

type Group = {
  source: LoadedRecord;
  note?: LoadedRecord;
  event?: LoadedRecord;
  claims: LoadedRecord[];
};

const noteRank = (record: LoadedRecord) =>
  (record.lifecycle === "active" &&
  !(record.metadata.expires_at && Date.parse(record.metadata.expires_at) <= Date.now())
    ? 2
    : 0) + (record.body.trim() ? 1 : 0);

function occursOutside(claim: LoadedRecord, date: string, row = dateInterval(date)): boolean {
  const at = recordOccurrence(claim.metadata);
  if (!at) {
    return false;
  }
  if (at.length <= 7) {
    return !date.startsWith(at);
  }
  const span = dateInterval(at);
  return span.end < row.start || span.start > row.end;
}

export function assertSourceGrouping(input: TimelineInput) {
  if (
    input.group &&
    (!input.entity || input.kind || (input.timeField ?? "occurred_at") !== "occurred_at")
  ) {
    throw new Error(
      'group: "source" needs an entity and occurrence time, and does not take a kind filter.',
    );
  }
}

export function sourceRows(
  entity: string,
  associated: readonly LoadedRecord[],
  byId: ReadonlyMap<string, LoadedRecord>,
): SourceRow[] {
  const groups = new Map<string, Group>();
  const group = (source: LoadedRecord) => {
    let found = groups.get(source.id);
    if (!found) {
      found = { source, claims: [] };
      groups.set(source.id, found);
    }
    return found;
  };
  const standalone: LoadedRecord[] = [];
  for (const record of associated) {
    const m = record.metadata;
    if (record.kind === "relationship") {
      const other = m.from === entity ? m.to : m.to === entity ? m.from : undefined;
      const page = other && other !== entity ? byId.get(other) : undefined;
      if (page?.kind === "page") {
        const found = group(page);
        if (noteRank(record) > (found.note ? noteRank(found.note) : -1)) {
          found.note = record;
        }
      }
      continue;
    }
    if (record.kind !== "claim" || !m.entities?.includes(entity)) {
      continue;
    }
    const source = m.source_page && m.source_page !== entity ? byId.get(m.source_page) : undefined;
    if (!source) {
      standalone.push(record);
    } else if (m.source_event) {
      const sourceDate = recordDate(source, "occurred_at");
      if (sourceDate && occursOutside(record, sourceDate)) {
        standalone.push(record);
        continue;
      }
      const found = group(source);
      if (
        !found.event ||
        (!recordDate(found.event, "occurred_at") && recordDate(record, "occurred_at"))
      ) {
        found.event = record;
      }
    } else {
      group(source).claims.push(record);
    }
  }
  let events: Map<string, LoadedRecord> | undefined;
  const eventOf = (source: LoadedRecord) => {
    if (!events) {
      events = new Map();
      for (const record of byId.values()) {
        const isEvent = record.kind === "claim" && record.metadata.source_event;
        if (
          isEvent &&
          record.metadata.source_page &&
          !events.has(record.metadata.source_page) &&
          recordDate(record, "occurred_at")
        ) {
          events.set(record.metadata.source_page, record);
        }
      }
    }
    return events.get(source.id);
  };
  const rows: SourceRow[] = [];
  for (const found of groups.values()) {
    const { source, note, claims } = found;
    let event = found.event;
    let date = recordDate(source, "occurred_at") ?? (event && recordDate(event, "occurred_at"));
    if (!date) {
      event = eventOf(source);
      date = event && recordDate(event, "occurred_at");
    }
    if (!date) {
      standalone.push(...claims);
      continue;
    }
    const row = dateInterval(date);
    const own = claims.filter((claim) => occursOutside(claim, date, row));
    standalone.push(...own);
    const counted = claims.length - own.length;
    const author = note?.body.trim() ? note : event?.body.trim() ? event : undefined;
    rows.push({
      record: source,
      date,
      summary: author?.body.trim() ?? "",
      claims: counted,
      ...(note ? { note } : {}),
      ...(author ? { author } : {}),
    });
  }
  for (const claim of standalone) {
    const date = recordDate(claim, "occurred_at");
    if (date) {
      rows.push({ record: claim, date, summary: claim.body.trim(), author: claim });
    }
  }
  return rows;
}
