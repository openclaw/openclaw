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
  truncatedCount?: number;
};
type Entry = Cursor & { refreshId?: string };
type Location = { page: Page; rows: number[]; keepsBoundary?: boolean };
type Receipts = {
  windowId: (key: string, through: number) => string;
  confirmsRefresh: (refreshId: string, requestId: string, listedAt: number) => boolean;
};

const tokens = (line: string) => line.split(/[\s|`"'{}()[\],;=*<>—–]+/u);
const timestamp =
  /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}| UTC)?|\d{13})\b/giu;
const progressField =
  /^(?:through|cursor|timestamp|savedupto|(?:last)?(?:learned|read|processed|message)(?:at|time|timestamp)?)?$/iu;
const progressLabel =
  /\b(?:through|cursor|timestamp|saved up to|last (?:learned|read|processed|message))\b/iu;
const skipStatus = /^(?:skipped|unread|failed|not (?:read|learned|processed))$/iu;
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

function legacyKeys(line: string) {
  return tokens(line)
    .filter(Boolean)
    .flatMap((token) => (/[:.]$/u.test(token) ? [token, token.slice(0, -1)] : [token]));
}

function tabCursor(line: string, receipts: Receipts) {
  const [key, stamp, activity, receipt, extra, next, ...remarks] = line.split("\t");
  if (!key || !stamp || stamp.match(timestamp)?.[0] !== stamp) {
    return undefined;
  }
  const time = times(stamp)[0];
  const through = time !== undefined && Number.isFinite(time) ? time : undefined;
  const requestId = Check(requestIdSchema, receipt) ? receipt : undefined;
  const truncation = /^truncated=(\d+)$/u.exec(extra ?? "");
  const count = Number(truncation?.[1]);
  const truncatedCount = Number.isSafeInteger(count) && count > 0 ? count : undefined;
  const refresh = truncation ? next : extra;
  const refreshId = Check(requestIdSchema, refresh) ? refresh : undefined;
  const first = tokens(key).filter((name) => name.startsWith("agent:"));
  const bare = tokens(key)[0] === key;
  const hasReceipt = (name: string) =>
    through !== undefined && requestId && receipts.windowId(name, through) === requestId;
  const whole = !/\s/u.test(key) && hasReceipt(key);
  const provenAliases = whole
    ? []
    : [...new Set(first.flatMap(legacyKeys))].filter((name) => name !== key && hasReceipt(name));
  const owned = whole ? key : provenAliases.length === 1 ? provenAliases[0] : undefined;
  const exact =
    !/\s/u.test(key) &&
    (bare ||
      (key.startsWith("agent:") &&
        first.length === 1 &&
        (requestId !== undefined || /^\d{13}$/u.test(activity ?? ""))));
  const mentions =
    owned !== undefined
      ? [owned]
      : exact && (first.length > 0 || requestId || /^\d{13}$/u.test(activity ?? ""))
        ? [key]
        : tokens(line).filter((name) => name.startsWith("agent:"));
  const names = mentions.length ? mentions : bare ? [key] : [];
  const direct = (exact || whole) && names.length === 1 && names[0] === key;
  const listedAt =
    activity &&
    (/^\d{13}$/u.test(activity) || ((direct || owned) && requestId && /^\d+$/u.test(activity))) &&
    Number.isSafeInteger(Number(activity))
      ? Number(activity)
      : undefined;
  const structured = direct && (listedAt !== undefined || requestId !== undefined);
  const writable =
    direct &&
    (!activity || listedAt !== undefined) &&
    (!receipt || requestId !== undefined) &&
    (!refresh || refreshId !== undefined) &&
    (truncation ? truncatedCount !== undefined : !next) &&
    !remarks.some(Boolean);
  return {
    names: owned !== undefined ? [owned] : structured ? [key] : names.flatMap(legacyKeys),
    competing: provenAliases.length > 1 || new Set(names).size > 1,
    skip:
      (!direct && skipped.test(key.replaceAll(owned ?? names[0] ?? "", ""))) ||
      (!structured &&
        [activity, receipt, extra, next, ...remarks].some((cell) =>
          skipStatus.test(cell?.trim() ?? ""),
        )),
    writable,
    entry:
      through === undefined
        ? undefined
        : { through, listedAt, requestId, refreshId, truncatedCount },
  };
}

function skipEvidence(lines: string[], index: number, remaining: string) {
  const dates = times(remaining);
  let annotated = /\d/u.test(remaining) || progressLabel.test(remaining);
  let separated = false;
  for (let i = index + 1; i < lines.length; i++) {
    const next = lines[i]!;
    if (!next.trim()) {
      separated = true;
      continue;
    }
    const explicitContinuation =
      /^(?:[-*+] )?(?:through|cursor|timestamp|saved up to)\s*[:=]/iu.test(next);
    if (
      (separated && !/^\s/u.test(next) && !explicitContinuation) ||
      tokens(next).some((t) => t.startsWith("agent:"))
    ) {
      break;
    }
    separated = false;
    if (progressLine(next)) {
      dates.push(...times(next));
    } else if (
      /^(?:\S+\t|[-*+] |#)/u.test(next) &&
      !/^\p{L}[\p{L}\d_-]*:\t/u.test(next) &&
      !progressLabel.test(next)
    ) {
      break;
    }
    annotated ||= /\d/u.test(next) || progressLabel.test(next);
  }
  return { dates, annotated };
}

function readPage({ lines }: Page, key: string, positions: number[], receipts: Receipts) {
  const entries: Entry[] = [];
  const legacyTabs: Entry[] = [];
  const rows: number[] = [];
  let uncertain = false;
  let skippedAt = -Infinity;
  for (const index of positions) {
    const line = lines[index]!;
    const tab = tabCursor(line, receipts);
    if (tab?.competing) {
      throw ambiguous(key);
    }
    if (tab && !tab.skip) {
      if (!tab.entry) {
        uncertain = true;
        continue;
      }
      if (tab.writable && tab.names[0] === key) {
        entries.push(tab.entry);
        rows.push(index);
      } else {
        legacyTabs.push(tab.entry);
      }
      continue;
    }
    const remaining = line.replaceAll(key, "");
    if (
      tokens(line).some(
        (t) => t.startsWith("agent:") && t !== key && t !== key + ":" && t !== key + ".",
      )
    ) {
      uncertain = true;
      continue;
    }
    if (tab?.skip || skipped.test(remaining)) {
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
  const exactThrough = entries[0]?.through;
  if (entries.some((entry) => entry.through !== exactThrough)) {
    throw ambiguous(key);
  }
  const firstLegacy = legacyTabs[0]?.through;
  let candidates = legacyTabs;
  if (legacyTabs.some((entry) => entry.through !== firstLegacy)) {
    const verified = [...entries, ...legacyTabs].filter(
      (entry) => entry.requestId && entry.requestId === receipts.windowId(key, entry.through),
    );
    const verifiedThrough = verified[0]?.through;
    if (
      verifiedThrough === undefined ||
      verified.some((entry) => entry.through !== verifiedThrough)
    ) {
      throw ambiguous(key);
    }
    candidates = legacyTabs.filter((entry) => entry.through === verifiedThrough);
  }
  const newest = candidates.reduce(
    (max, entry) => Math.max(max, entry.through),
    exactThrough ?? -Infinity,
  );
  const through = newest === -Infinity ? undefined : newest;
  if (uncertain && through === undefined) {
    throw ambiguous(key);
  }
  const current = [...entries, ...candidates].filter((entry) => entry.through === through);
  const ordinary = current.filter((entry) => !entry.refreshId);
  const fallback = ordinary.findLast((entry) => entry.requestId) ?? ordinary[0];
  const keepsBoundary = legacyTabs.some((entry) => entry.through === through);
  return { through, entries: current, rows, skippedAt, fallback, keepsBoundary };
}

function resolveCursor(
  key: string,
  entries: Entry[],
  fallback: Entry | undefined,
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
  if (requestId) {
    const verified = entries.find(
      (entry) =>
        entry.requestId === requestId &&
        entry.listedAt !== undefined &&
        entry.refreshId &&
        receipts.confirmsRefresh(entry.refreshId, requestId, entry.listedAt),
    );
    if (verified) {
      return {
        through,
        requestId,
        listedAt: verified.listedAt,
        truncatedCount: verified.truncatedCount ?? fallback?.truncatedCount,
      };
    }
  }
  return {
    through,
    requestId,
    listedAt: fallback?.listedAt,
    truncatedCount: fallback?.truncatedCount,
  };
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
    return undefined;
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
      const tab = tabCursor(line, receipts);
      const keys = new Set(tab ? tab.names : legacyKeys(line));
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
    let fallback: Entry | undefined;
    const entries: Entry[] = [];
    for (const [page, positions] of index.get(key) ?? []) {
      const parsed = readPage(page, key, positions, receipts);
      skippedAt = Math.max(skippedAt, parsed.skippedAt);
      if (parsed.through === undefined) {
        continue;
      }
      const location = { page, rows: parsed.rows, keepsBoundary: parsed.keepsBoundary };
      if (page === last) {
        tail = location;
      }
      const newest = entries[0]?.through ?? -Infinity;
      if (parsed.through < newest) {
        continue;
      }
      if (parsed.through > newest) {
        target = location;
        fallback = undefined;
        entries.length = 0;
      }
      fallback ??= parsed.fallback;
      entries.push(...parsed.entries);
    }
    const cursor = resolveCursor(key, entries, fallback, receipts);
    if (skippedAt > (cursor?.through ?? -Infinity)) {
      throw ambiguous(key);
    }
    return {
      cursor,
      write(
        through: number,
        listedAt: number | undefined,
        requestId: string,
        refreshId?: string,
        truncatedCount?: number,
      ) {
        const row = [
          key,
          new Date(through).toISOString(),
          listedAt ?? "",
          requestId,
          ...(truncatedCount && Number.isSafeInteger(truncatedCount) && truncatedCount > 0
            ? [`truncated=${truncatedCount}`]
            : []),
        ].join("\t");
        const observation = refreshId ? row + "\t" + refreshId : row;
        if (target) {
          const edit = replaceOrAppend(
            target,
            entries.length === 1 && !target.keepsBoundary ? row : observation,
          );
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
