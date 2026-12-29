import { Check } from "typebox/value";
import type { LoadedRecord } from "./model.js";
import { requestId as requestIdSchema } from "./mutation-contract.js";

export const checkpointTitle = "Knowledge scribe checkpoint · Learn from conversations";
export const partPrefix = checkpointTitle + " · Part ";

type Note = Pick<LoadedRecord, "id" | "title" | "body" | "revision" | "hash">;
type Page = { note: Note; lines: string[] };
type Cursor = {
  through: number;
  listedAt?: number;
  requestId?: string;
};
type Entry = Cursor & { refreshId?: string };
type Location = { page: Page; rows: number[] };
type Receipts = {
  windowId: (key: string, through: number) => string;
  confirmsRefresh: (refreshId: string, requestId: string, listedAt: number) => boolean;
};

const tokens = (line: string) => line.split(/[\s|`"'{}()[\],;=*<>—–]+/u);
const timestamp =
  /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}| UTC)?|\d{13})\b/giu;
const progressField =
  /^(?:through|cursor|timestamp|(?:last)?(?:learned|read|processed|message)(?:at|time|timestamp)?)?$/iu;
const progressLabel =
  /\b(?:through|cursor|timestamp|saved up to|last (?:learned|read|processed|message))\b/iu;
const skipped = /\b(?:skipped|unread|failed|not (?:read|learned|processed))\b/iu;

function ambiguous(key: string) {
  return new Error(
    "The saved checkpoint for " +
      key +
      " is ambiguous. Preserve its last learned time and put that key and its ISO timestamp on one row before continuing.",
  );
}

function times(line: string) {
  return (line.match(timestamp) ?? []).flatMap((date) => {
    if (/^\d{13}$/u.test(date)) {
      return [Number(date)];
    }
    return /(?:Z|[+-]\d{2}:?\d{2}| UTC)$/iu.test(date) ? [Date.parse(date)] : [];
  });
}

function progressLine(line: string) {
  return progressField.test(line.replace(timestamp, "").replace(/[\s|`"'*_:=—–-]/gu, ""));
}

function skipEvidence(lines: string[], index: number, remaining: string) {
  const dates = times(remaining);
  let annotated = /\d/u.test(remaining) || progressLabel.test(remaining);
  for (let i = index + 1; i < lines.length; i++) {
    const next = lines[i]!;
    if (tokens(next).some((t) => t.startsWith("agent:"))) {
      break;
    }
    if (progressLine(next)) {
      dates.push(...times(next));
    } else if (/^(?:\S+\t|[-*+] |#)/u.test(next) && !progressLabel.test(next)) {
      break;
    }
    annotated ||= /\d/u.test(next) || progressLabel.test(next);
  }
  return { dates, annotated };
}

function readPage({ lines }: Page, key: string, positions: number[]) {
  const entries: Entry[] = [];
  const rows: number[] = [];
  let uncertain = false;
  let skippedAt = -Infinity;
  for (const index of positions) {
    const line = lines[index]!;
    const [column, stamp, activity, requestId, refreshId] = line.split("\t");
    const remaining = line.replaceAll(key, "");
    const tabTime = Date.parse(stamp ?? "");
    if (column === key && Number.isFinite(tabTime) && !skipped.test(remaining)) {
      entries.push({
        through: tabTime,
        listedAt: activity && Number.isSafeInteger(Number(activity)) ? Number(activity) : undefined,
        requestId,
        refreshId,
      });
      rows.push(index);
      continue;
    }
    if (
      tokens(line).some(
        (t) => t.startsWith("agent:") && t !== key && t !== key + ":" && t !== key + ".",
      )
    ) {
      uncertain = true;
      continue;
    }
    if (skipped.test(remaining)) {
      const { dates, annotated } = skipEvidence(lines, index, remaining);
      for (const date of dates) {
        if (Number.isFinite(date)) {
          skippedAt = Math.max(skippedAt, date);
        } else {
          uncertain = true;
        }
      }
      uncertain ||= annotated && dates.length === 0;
      continue;
    }
    let dates = times(remaining);
    const next = lines[index + 1];
    const continued = !dates.length && next && progressLine(next);
    if (continued) {
      dates = times(next);
    }
    const [through] = dates;
    if (through === undefined) {
      uncertain = true;
      continue;
    }
    if (!Number.isFinite(through) || dates.some((time) => time !== through)) {
      throw ambiguous(key);
    }
    entries.push({ through });
    rows.push(index);
    if (continued) {
      rows.push(index + 1);
    }
  }
  const through = entries[0]?.through;
  if ((uncertain && through === undefined) || entries.some((entry) => entry.through !== through)) {
    throw ambiguous(key);
  }
  const legacy = entries.findLast((entry) => Check(requestIdSchema, entry.requestId)) ?? entries[0];
  return { through, entries, rows, skippedAt, listedAt: legacy?.listedAt };
}

function resolveCursor(
  key: string,
  entries: Entry[],
  listedAt: number | undefined,
  receipts: Receipts,
): Cursor | undefined {
  const through = entries[0]?.through;
  if (through === undefined) {
    return undefined;
  }
  const expected = entries.some((entry) => entry.requestId)
    ? receipts.windowId(key, through)
    : undefined;
  const requestId = entries.find((entry) => entry.requestId === expected)?.requestId;
  if (requestId && entries.some((entry) => entry.listedAt !== listedAt)) {
    const verified = entries.find(
      (entry) =>
        entry.requestId === requestId &&
        entry.listedAt !== undefined &&
        entry.refreshId &&
        receipts.confirmsRefresh(entry.refreshId, requestId, entry.listedAt),
    );
    if (verified) {
      return { through, requestId, listedAt: verified.listedAt };
    }
  }
  return { through, requestId, listedAt };
}

function replaceOrAppend({ page: { note, lines }, rows }: Location, row: string) {
  let body: string;
  if (rows.length) {
    const updated = [...lines];
    for (const index of rows.slice(1).toReversed()) {
      updated.splice(index, 1);
    }
    updated[rows[0]!] = row;
    body = updated.join("\n");
  } else {
    body = note.body + (note.body && !note.body.endsWith("\n") ? "\n" : "") + row + "\n";
  }
  if (body.length > 10_000 && body.length > note.body.length) {
    return;
  }
  return {
    id: note.id,
    title: note.title,
    expectedRevision: note.revision,
    expectedHash: note.hash,
    body,
  };
}

export function conversationCheckpoints(notes: ReadonlyMap<number, Note>, receipts: Receipts) {
  const index = new Map<string, Map<Page, number[]>>();
  let last: Page | undefined;
  let nextPart = 1;
  for (const [part, note] of [...notes].toSorted(([a], [b]) => b - a)) {
    const page = { note, lines: note.body.split("\n") };
    last ??= page;
    nextPart = Math.max(nextPart, part + 1);
    for (const [n, line] of page.lines.entries()) {
      const keys = new Set<string>();
      const [column, stamp, activity] = line.split("\t", 3);
      if (
        column &&
        stamp &&
        activity !== undefined &&
        Number.isFinite(Date.parse(stamp)) &&
        !/\s/u.test(column)
      ) {
        keys.add(column);
      } else {
        for (const token of tokens(line)) {
          if (token) {
            keys.add(token);
            if (/[:.]$/u.test(token)) {
              keys.add(token.slice(0, -1));
            }
          }
        }
      }
      for (const key of keys) {
        const pages = index.get(key) ?? new Map<Page, number[]>();
        const positions = pages.get(page) ?? [];
        positions.push(n);
        pages.set(page, positions);
        index.set(key, pages);
      }
    }
  }
  return (key: string) => {
    let target: Location | undefined;
    let tail: Location | undefined = last && { page: last, rows: [] };
    let skippedAt = -Infinity;
    let legacyListedAt: number | undefined;
    const entries: Entry[] = [];
    for (const [page, positions] of index.get(key) ?? []) {
      const parsed = readPage(page, key, positions);
      skippedAt = Math.max(skippedAt, parsed.skippedAt);
      if (parsed.through === undefined) {
        continue;
      }
      const location = { page, rows: parsed.rows };
      if (page === last) {
        tail = location;
      }
      const newest = entries[0]?.through ?? -Infinity;
      if (parsed.through < newest) {
        continue;
      }
      if (parsed.through > newest) {
        target = location;
        legacyListedAt = parsed.listedAt;
        entries.length = 0;
      }
      entries.push(...parsed.entries);
    }
    const cursor = resolveCursor(key, entries, legacyListedAt, receipts);
    if (skippedAt > (cursor?.through ?? -Infinity)) {
      throw ambiguous(key);
    }
    return {
      cursor,
      write(through: number, listedAt: number | undefined, requestId: string, refreshId?: string) {
        const row = [key, new Date(through).toISOString(), listedAt ?? "", requestId].join("\t");
        const observation = refreshId ? row + "\t" + refreshId : row;
        if (target) {
          const edit = replaceOrAppend(target, entries.length === 1 ? row : observation);
          if (edit) {
            return edit;
          }
        }
        if (tail && tail.page !== target?.page) {
          const edit = replaceOrAppend(tail, observation);
          if (edit) {
            return edit;
          }
        }
        if (!Number.isSafeInteger(nextPart)) {
          throw ambiguous(key);
        }
        return {
          title: nextPart === 1 ? checkpointTitle : partPrefix + nextPart,
          body: observation + "\n",
        };
      },
    };
  };
}
