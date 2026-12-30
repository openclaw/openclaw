import { Check } from "typebox/value";
import type { LoadedRecord } from "./model.js";
import { requestId as requestIdSchema } from "./mutation-contract.js";

export const checkpointTitle = "Knowledge scribe checkpoint · Learn from conversations";
export const partPrefix = checkpointTitle + " · Part ";

type Note = Pick<LoadedRecord, "id" | "title" | "body" | "revision" | "hash">;
type Page = { part: number; note: Note; lines: string[] };
type Cursor = {
  through: number;
  listedAt?: number;
  requestId?: string;
  truncatedCount?: number;
  coveredFrom?: number;
  partialBefore?: number;
  resumeAfter?: number;
};
type Entry = Cursor & { refreshId?: string; exactRow?: boolean };
type Partial = Cursor & { partialBefore: number };
type Window = Pick<Cursor, "partialBefore" | "resumeAfter" | "coveredFrom">;
type Location = { page: Page; rows: number[]; keepsBoundary?: boolean };
type Receipts = {
  windowId: (key: string, through: number, coveredFrom?: number) => string;
  confirmsRefresh: (refreshId: string, requestId: string, listedAt: number) => boolean;
};

const tokens = (line: string) => line.split(/[\s|`"'{}()[\],;=*<>—–]+/u);
const timestamp =
  /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}| UTC)?|\d{13})\b/giu;
const progressField =
  /^(?:through|cursor|timestamp|savedupto|(?:last)?(?:learned|read|processed|message)(?:at|time|timestamp)?)?$/iu;
const progressLabel =
  /\b(?:through|cursor|timestamp|saved up to|last (?:learned|read|processed|message))\b/iu;
const qualifiedProgressField = /^(?:[-*+] )?(?:through|cursor|timestamp|saved up to)\s*[:=]/iu;
const namedLastProgressField =
  /^(?:[-*+] )?last (?:learned|read|processed|message)(?: (?:at|time|timestamp))?\s*[:=]/iu;
const skipStatus = /^(?:skipped|unread|failed|not (?:read|learned|processed))$/iu;
const skipped = /\b(?:skipped|unread|failed|not (?:read|learned|processed))\b/iu;

// Return the first complete annotation, leaving any following progress field visible.
function parenthesizedReason(text: string, start: number) {
  let depth = 1;
  for (let i = start + 1; i < text.length && text[i] !== "\t"; i++) {
    if (text[i] === "(") {
      depth++;
    } else if (text[i] === ")" && --depth === 0) {
      return { detail: text.slice(start + 1, i), end: i + 1 };
    }
  }
  return undefined;
}

function isSkipStatus(cell: string | undefined) {
  const status = cell?.trim() ?? "";
  const open = status.indexOf("(");
  if (open !== -1 && skipStatus.test(status.slice(0, open).trimEnd())) {
    const reason = parenthesizedReason(status, open);
    if (!reason?.detail) {
      return false;
    }
    const progress = status.slice(reason.end).trimStart();
    return (
      !progress || qualifiedProgressField.test(progress) || namedLastProgressField.test(progress)
    );
  }
  return skipStatus.test(status.replace(/(?:\s*:\s*\S.*|(?:\s*[—–]|\s+-)\s+\S.*)$/u, ""));
}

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

function legacySkipKey(line: string) {
  const [, wrapped, bare, status] =
    /^\s*[-*+]\s+(?:`(agent:[^`]+|global)`|(agent:\S+|global))\s+[—–-]\s+(.+)$/u.exec(line) ?? [];
  const key = wrapped ?? bare;
  return key && isSkipStatus(status) ? key : undefined;
}

function exactLegacySkipKey(line: string) {
  const key = legacySkipKey(line);
  return key && tokens(key)[0] !== key ? key : undefined;
}

function integer(value: string | undefined) {
  const number = Number(value);
  return value && /^\d+$/u.test(value) && Number.isSafeInteger(number) ? number : undefined;
}

function partialCursor(line: string) {
  const [field, stamp, before, receipt, resume] = line.split("\t");
  if (!field?.startsWith("partial:") || !stamp || stamp.match(timestamp)?.[0] !== stamp) {
    return undefined;
  }
  const through = times(stamp)[0];
  const partialBefore = integer(before);
  if (
    !Number.isFinite(through) ||
    through === undefined ||
    partialBefore === undefined ||
    partialBefore > through
  ) {
    return undefined;
  }
  return {
    key: field.slice("partial:".length),
    cursor: {
      through,
      partialBefore,
      requestId: Check(requestIdSchema, receipt) ? receipt : undefined,
      resumeAfter: integer(/^resume:(\d+)$/u.exec(resume ?? "")?.[1]),
    },
  };
}

function isNewerPartial(candidate: Partial, current: Partial | undefined) {
  return (
    !current ||
    candidate.through > current.through ||
    (candidate.through === current.through && candidate.partialBefore < current.partialBefore)
  );
}

function tabCursor(line: string, receipts: Receipts) {
  const [key, stamp, activity, receipt, extra, next, ...remarks] = line.split("\t");
  if (
    !key ||
    !stamp ||
    stamp.match(timestamp)?.[0] !== stamp ||
    bareSeparator(line, undefined) !== undefined
  ) {
    return undefined;
  }
  const time = times(stamp)[0];
  const through = time !== undefined && Number.isFinite(time) ? time : undefined;
  const requestId = Check(requestIdSchema, receipt) ? receipt : undefined;
  const meta = (extra ?? "").split(/\s+/u).filter(Boolean);
  const scope = meta.find((token) => /^since:\d+$/u.test(token));
  const truncation = meta.find((token) => /^truncated=\d+$/u.test(token));
  const coveredFrom = integer(scope?.slice("since:".length));
  const count = integer(truncation?.slice("truncated=".length));
  const truncatedCount = count && count > 0 ? count : undefined;
  const hasMetadata = scope !== undefined || truncation !== undefined;
  const refresh = hasMetadata ? next : extra;
  const refreshId = Check(requestIdSchema, refresh) ? refresh : undefined;
  const first = tokens(key).filter((name) => name.startsWith("agent:"));
  const bare = tokens(key)[0] === key;
  const hasReceipt = (name: string) =>
    through !== undefined &&
    requestId &&
    receipts.windowId(name, through, coveredFrom) === requestId;
  const whole = !/\s/u.test(key) && hasReceipt(key);
  const provenAliases = whole
    ? []
    : [...new Set(first.flatMap(legacyKeys))].filter((name) => name !== key && hasReceipt(name));
  const wrappedLegacyKey = /^(`+)(main|global)\1$/u.exec(key)?.[2];
  const owned = whole ? key : provenAliases.length === 1 ? provenAliases[0] : wrappedLegacyKey;
  const legacyKey = key.startsWith("agent:") && first.length === 1 && !/\s/u.test(key);
  const exact = bare || legacyKey;
  const mentions =
    owned !== undefined
      ? [owned]
      : exact &&
          (legacyKey ||
            key === "main" ||
            key === "global" ||
            requestId ||
            /^\d{13}$/u.test(activity ?? ""))
        ? [key]
        : first.length
          ? first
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
    (hasMetadata
      ? (!scope || coveredFrom !== undefined) &&
        (!truncation || truncatedCount !== undefined) &&
        meta.length === Number(Boolean(scope)) + Number(Boolean(truncation))
      : !next) &&
    !remarks.some(Boolean);
  const suffixAliases =
    owned !== undefined
      ? []
      : direct
        ? legacyKey && !structured && /[:.]$/u.test(key)
          ? [key.slice(0, -1)]
          : []
        : names.flatMap(legacyKeys).filter((name) => !names.includes(name));
  return {
    names,
    owner: owned ?? (direct ? key : undefined),
    suffixAliases,
    competing: provenAliases.length > 1 || new Set(names).size > 1,
    skip:
      isSkipStatus(activity) ||
      (!direct && skipped.test(key.replaceAll(owned ?? names[0] ?? "", ""))) ||
      (!structured && [receipt, extra, next, ...remarks].some(isSkipStatus)),
    writable,
    entry:
      through === undefined
        ? undefined
        : {
            through,
            listedAt,
            requestId,
            refreshId,
            truncatedCount,
            ...(coveredFrom !== undefined ? { coveredFrom } : {}),
          },
  };
}

function bareSeparator(line: string, next: string | undefined) {
  const [, key, suffix, progress = ""] =
    /^\s*[-*+]\s+(agent:\S+)([.:])(?:\s+(.*))?$/u.exec(line) ?? [];
  const { dates, continued } = markdownProgress(progress, next);
  if (!key || tokens(key)[0] !== key || !progressLine(progress) || !dates.length) {
    return undefined;
  }
  const exact = progress.trim();
  return {
    key,
    through: Math.max(...dates),
    exactKey:
      (!exact && continued) || (exact && exact.match(timestamp)?.[0] === exact)
        ? key + suffix
        : undefined,
  };
}

function markdownProgress(remaining: string, next: string | undefined) {
  const dates = times(remaining);
  const continued = dates.length === 0 && next !== undefined && progressLine(next);
  return { dates: continued ? times(next) : dates, continued };
}

function skipEvidence(lines: string[], index: number, remaining: string, explicit: boolean) {
  const inlineReason = explicit
    ? /\b(?:skipped|unread|failed|not (?:read|learned|processed))(?:[ ]*(?<open>\()|(?:[ ]*[:=—–]| +-)[ ]*(?<delimited>[^\t]*))/iu.exec(
        remaining,
      )
    : undefined;
  const end = inlineReason ? inlineReason.index + inlineReason[0].length : 0;
  const parenthesized = inlineReason?.groups?.open
    ? parenthesizedReason(remaining, end - 1)
    : undefined;
  const detail = (parenthesized?.detail ?? inlineReason?.groups?.delimited)?.trimStart();
  const dates = times(
    inlineReason &&
      detail &&
      !(progressLine(detail) && (parenthesized === undefined || progressLabel.test(detail))) &&
      !qualifiedProgressField.test(detail) &&
      !namedLastProgressField.test(detail)
      ? remaining.slice(0, inlineReason.index) + remaining.slice(parenthesized?.end ?? end)
      : remaining,
  );
  let annotated = /\d/u.test(remaining) || progressLabel.test(remaining);
  let separated = false;
  for (let i = index + 1; i < lines.length; i++) {
    const next = lines[i]!;
    if (!next.trim()) {
      separated = true;
      continue;
    }
    const reason = /^(?:[-*+] )?reason\s*[:=]/iu.test(next.trimStart());
    const progress = progressLine(next);
    const qualifiedProgress = qualifiedProgressField.test(next);
    const namedProgress =
      explicit &&
      (qualifiedProgressField.test(next.trimStart()) ||
        namedLastProgressField.test(next.trimStart()));
    const explicitContinuation =
      qualifiedProgress ||
      namedProgress ||
      (explicit && progress && /\p{L}/u.test(next.replace(timestamp, "")));
    if (
      !reason &&
      ((separated && !/^\s/u.test(next) && !explicitContinuation) ||
        (!qualifiedProgress && !namedProgress && tokens(next).some((t) => t.startsWith("agent:"))))
    ) {
      break;
    }
    separated = false;
    if (progress || namedProgress) {
      dates.push(...times(next));
    } else if (
      !reason &&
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
  const partialRows: number[] = [];
  let partial: Partial | undefined;
  let uncertain = false;
  let unresolvedSkip = false;
  const skipTimes: number[] = [];
  for (const index of positions) {
    const line = lines[index]!;
    const parsedPartial = partialCursor(line);
    if (parsedPartial?.key === key) {
      if (isNewerPartial(parsedPartial.cursor, partial)) {
        partial = parsedPartial.cursor;
      }
      partialRows.push(index);
      continue;
    }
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
        entries.push({ ...tab.entry, exactRow: true });
        rows.push(index);
      } else {
        legacyTabs.push(tab.entry);
      }
      continue;
    }
    const skipKey = tab ? undefined : legacySkipKey(line);
    const explicitSkip = skipKey === key || skipKey === key + ":" || skipKey === key + ".";
    const remaining = line.replaceAll(explicitSkip ? (skipKey ?? key) : key, "");
    if (
      !tab &&
      !explicitSkip &&
      tokens(line).some(
        (t) => t.startsWith("agent:") && t !== key && t !== key + ":" && t !== key + ".",
      )
    ) {
      uncertain = true;
      continue;
    }
    if (tab?.skip || skipped.test(remaining)) {
      const { dates, annotated } = skipEvidence(
        lines,
        index,
        remaining,
        tab?.skip === true || explicitSkip,
      );
      for (const date of dates) {
        if (Number.isFinite(date)) {
          skipTimes.push(date);
        } else {
          uncertain = true;
        }
      }
      unresolvedSkip ||= annotated && dates.length === 0;
      continue;
    }
    const { dates, continued } = markdownProgress(remaining, lines[index + 1]);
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
    const verifiedThrough = [...entries, ...legacyTabs].reduce(
      (latest, entry) =>
        entry.requestId &&
        entry.requestId === receipts.windowId(key, entry.through, entry.coveredFrom)
          ? Math.max(latest, entry.through)
          : latest,
      -Infinity,
    );
    if (verifiedThrough === -Infinity) {
      throw ambiguous(key);
    }
    const ahead = legacyTabs.filter((entry) => entry.through > verifiedThrough);
    if (ahead.some((entry) => entry.through !== ahead[0]?.through)) {
      throw ambiguous(key);
    }
    candidates = legacyTabs.filter((entry) => entry.through >= verifiedThrough);
  }
  const newest = candidates.reduce(
    (max, entry) => Math.max(max, entry.through),
    exactThrough ?? -Infinity,
  );
  const through = newest === -Infinity ? undefined : newest;
  if (uncertain && through === undefined && !partial) {
    throw ambiguous(key);
  }
  const current = [...entries, ...candidates].filter((entry) => entry.through === through);
  const keepsBoundary = legacyTabs.some((entry) => entry.through === through);
  return {
    through,
    entries: current,
    rows,
    skipTimes,
    unresolvedSkip,
    keepsBoundary,
    partial,
    partialRows,
  };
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
  const coveredFrom = entries[0]?.coveredFrom;
  const scope = coveredFrom === undefined ? {} : { coveredFrom };
  const expected = entries.some((entry) => entry.requestId)
    ? receipts.windowId(key, through, coveredFrom)
    : undefined;
  const requestId = entries.find((entry) => entry.requestId === expected)?.requestId;
  const markers = entries.filter(
    (entry) => !entry.refreshId && (!entry.requestId || entry.requestId === requestId),
  );
  const metadataFallback =
    fallback && requestId && !fallback.exactRow && !markers.includes(fallback)
      ? undefined
      : fallback;
  const listedAt =
    metadataFallback?.listedAt ?? markers.find((entry) => entry.listedAt !== undefined)?.listedAt;
  const truncatedCount =
    metadataFallback?.truncatedCount ??
    markers.find((entry) => entry.requestId === requestId && entry.truncatedCount !== undefined)
      ?.truncatedCount;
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
        ...scope,
        requestId,
        listedAt: verified.listedAt,
        truncatedCount: verified.truncatedCount ?? truncatedCount,
      };
    }
  }
  return {
    through,
    ...scope,
    requestId,
    listedAt,
    truncatedCount,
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

export function conversationCheckpoints(
  notes: ReadonlyMap<number, Note>,
  receipts: Receipts,
  listed: ReadonlySet<string> = new Set(),
) {
  const index = new Map<string, Map<Page, { line: number; alias: boolean }[]>>();
  const owned = new Set<string>();
  const separators: { page: Page; line: number; key: string; exactKey: string; through: number }[] =
    [];
  const ownerMarkers = new Set<string>();
  const pendingOwners = new Map<string, { page: Page; line: number; marker: string }[]>();
  function add(key: string, page: Page, line: number, alias = false) {
    const pages = index.get(key) ?? new Map<Page, { line: number; alias: boolean }[]>();
    const positions = pages.get(page) ?? [];
    positions.push({ line, alias });
    pages.set(page, positions);
    index.set(key, pages);
  }
  let last: Page | undefined;
  let nextPart = 1;
  for (const [part, note] of [...notes].toSorted(([a], [b]) => b - a)) {
    const page = { part, note, lines: note.body.split("\n") };
    last ??= page;
    nextPart = Math.max(nextPart, part + 1);
    for (const [n, line] of page.lines.entries()) {
      if (line.startsWith("<!-- checkpoint-owner:") && line.endsWith(" -->")) {
        ownerMarkers.add(line);
        continue;
      }
      const partial = partialCursor(line);
      const tab = partial ? undefined : tabCursor(line, receipts);
      const separator = tab || partial ? undefined : bareSeparator(line, page.lines[n + 1]);
      if (separator?.exactKey) {
        separators.push({
          page,
          line: n,
          key: separator.key,
          exactKey: separator.exactKey,
          through: separator.through,
        });
        continue;
      }
      const separatorKey = separator?.key;
      const exact = partial?.key ?? (tab ? undefined : (exactLegacySkipKey(line) ?? separatorKey));
      const keys = new Set(
        exact !== undefined ? [exact] : (tab?.names ?? tokens(line).filter(Boolean)),
      );
      const owner = partial?.key ?? tab?.owner ?? separatorKey;
      if (owner !== undefined) {
        owned.add(owner);
      } else if (!tab && !partial && exact === undefined) {
        const [key, other] = [...keys].filter((name) => name.startsWith("agent:"));
        if (key !== undefined && other === undefined) {
          const remaining = line.replaceAll(key, "");
          const { dates } = markdownProgress(remaining, page.lines[n + 1]);
          const [through] = dates;
          if (
            !skipped.test(remaining) &&
            Number.isFinite(through) &&
            dates.every((d) => d === through)
          ) {
            owned.add(key);
          }
        }
      }
      const aliases = new Set(
        tab?.suffixAliases ??
          (exact === undefined ? legacyKeys(line).filter((key) => !keys.has(key)) : []),
      );
      for (const alias of aliases) {
        keys.add(alias);
      }
      for (const key of keys) {
        add(key, page, n, aliases.has(key));
      }
    }
  }
  const ambiguousKeys = new Set<string>();
  const separatorOwners = [];
  for (const { page, line, key, exactKey, through } of separators) {
    const marker = `<!-- checkpoint-owner:${page.part}:${through.toString(36)}:${encodeURIComponent(exactKey)} -->`;
    const recorded = ownerMarkers.has(marker);
    if (
      !recorded &&
      !owned.has(key) &&
      !owned.has(exactKey) &&
      listed.has(exactKey) &&
      listed.has(key)
    ) {
      ambiguousKeys.add(key);
      ambiguousKeys.add(exactKey);
      continue;
    }
    const keepPunctuation =
      recorded ||
      (!owned.has(exactKey) && listed.has(exactKey) && (!listed.has(key) || owned.has(key)));
    const owner = keepPunctuation ? exactKey : key;
    if (keepPunctuation && !recorded) {
      const pending = pendingOwners.get(owner) ?? [];
      pending.push({ page, line, marker });
      pendingOwners.set(owner, pending);
    }
    separatorOwners.push(owner);
    add(owner, page, line);
  }
  for (const owner of separatorOwners) {
    owned.add(owner);
  }
  return (key: string) => {
    if (ambiguousKeys.has(key)) {
      throw ambiguous(key);
    }
    let target: Location | undefined;
    let tail: Location | undefined = last && { page: last, rows: [] };
    const skipTimes: number[] = [];
    let unresolvedSkip = false;
    let fallback: Entry | undefined;
    const partialLocations = new Map<Page, Location & { cursor: Partial }>();
    const completedLocations = new Map<Page, Location>();
    let newest = -Infinity;
    const latest: { location: Location; entries: Entry[] }[] = [];
    for (const [page, indexed] of [...(index.get(key) ?? [])].toSorted(
      ([a], [b]) => b.part - a.part,
    )) {
      const positions = indexed
        .filter((position) => !position.alias || !owned.has(key))
        .map((position) => position.line)
        .toSorted((a, b) => a - b);
      if (!positions.length) {
        continue;
      }
      const parsed = readPage(page, key, positions, receipts);
      skipTimes.push(...parsed.skipTimes);
      unresolvedSkip ||= parsed.unresolvedSkip;
      if (parsed.partial) {
        partialLocations.set(page, { page, rows: parsed.partialRows, cursor: parsed.partial });
      }
      if (parsed.through === undefined) {
        continue;
      }
      const location = { page, rows: parsed.rows, keepsBoundary: parsed.keepsBoundary };
      completedLocations.set(page, location);
      if (page === last) {
        tail = location;
      }
      if (parsed.through < newest) {
        continue;
      }
      if (parsed.through > newest) {
        newest = parsed.through;
        latest.length = 0;
      }
      latest.push({ location, entries: parsed.entries });
    }
    const scoped = latest.some(({ entries }) =>
      entries.some((entry) => entry.coveredFrom !== undefined),
    );
    let best = Infinity;
    const entries: Entry[] = [];
    for (const { location, entries: candidates } of latest) {
      const current = candidates.filter(
        (entry) =>
          !scoped ||
          entry.coveredFrom !== undefined ||
          (entry.requestId && entry.requestId === receipts.windowId(key, newest)),
      );
      const scope = current.reduce(
        (min, entry) => Math.min(min, entry.coveredFrom ?? -Infinity),
        Infinity,
      );
      if (!current.length || scope > best) {
        continue;
      }
      if (scope < best) {
        best = scope;
        target = location;
        fallback = undefined;
        entries.length = 0;
      }
      const eligible = current.filter((entry) => (entry.coveredFrom ?? -Infinity) === scope);
      const ordinary = eligible.filter((entry) => !entry.refreshId);
      fallback ??= ordinary.findLast((entry) => entry.requestId) ?? ordinary[0];
      entries.push(...eligible);
    }
    const complete = resolveCursor(key, entries, fallback, receipts);
    let activePartial: Partial | undefined;
    let partialTarget: Location | undefined;
    let partialWidens = false;
    for (const [page, location] of partialLocations) {
      const candidate = location.cursor;
      // A completion can leave a partial behind when the new row rolls into a later part.
      const widens =
        complete?.coveredFrom !== undefined &&
        (target === undefined || page.part >= target.page.part) &&
        candidate.partialBefore < complete.coveredFrom;
      if (
        (!complete || candidate.through > complete.through || widens) &&
        isNewerPartial(candidate, activePartial)
      ) {
        activePartial = candidate;
        partialTarget = location;
        partialWidens = widens;
      }
    }
    if (
      (unresolvedSkip && !complete && !activePartial) ||
      skipTimes.some(
        (time) =>
          time > (complete?.through ?? -Infinity) &&
          !(activePartial && activePartial.partialBefore < time && time <= activePartial.through),
      )
    ) {
      throw ambiguous(key);
    }
    const cursor: Cursor | undefined = activePartial
      ? {
          ...activePartial,
          ...(activePartial.resumeAfter === undefined && complete && !partialWidens
            ? { resumeAfter: complete.through }
            : {}),
          ...(complete?.coveredFrom !== undefined ? { coveredFrom: complete.coveredFrom } : {}),
          ...(complete?.through === activePartial.through && complete.truncatedCount !== undefined
            ? { truncatedCount: complete.truncatedCount }
            : {}),
        }
      : complete;
    const completedTarget = (location: Location) => ({
      ...location,
      rows: [...location.rows, ...(partialLocations.get(location.page)?.rows ?? [])].toSorted(
        (a, b) => a - b,
      ),
    });
    return {
      cursor,
      // Keep canonical legacy receipts for rollback compatibility, but never trust a
      // receipt written beside a decorated key unless it matches the resolved window.
      coveredRequestId:
        complete?.requestId ?? (fallback?.exactRow ? fallback.requestId : undefined),
      write(
        through: number,
        listedAt: number | undefined,
        requestId: string,
        refreshId?: string,
        truncatedCount?: number,
        { partialBefore, resumeAfter, coveredFrom }: Window = {},
      ) {
        const when = new Date(through).toISOString();
        const meta = [
          ...(coveredFrom === undefined ? [] : [`since:${coveredFrom}`]),
          ...(truncatedCount && Number.isSafeInteger(truncatedCount) && truncatedCount > 0
            ? [`truncated=${truncatedCount}`]
            : []),
        ];
        const writingPartial = partialBefore !== undefined;
        const row = writingPartial
          ? [
              `partial:${key}`,
              when,
              partialBefore,
              requestId,
              ...(resumeAfter === undefined ? [] : [`resume:${resumeAfter}`]),
            ].join("\t")
          : [key, when, listedAt ?? "", requestId, ...(meta.length ? [meta.join(" ")] : [])].join(
              "\t",
            );
        const observation = refreshId ? row + "\t" + refreshId : row;
        const withOwners = (value: string, location?: Location) => {
          const markers = new Set(
            (pendingOwners.get(key) ?? []).flatMap(({ page, line, marker }) =>
              location?.page === page && location.rows.includes(line) ? [] : [marker],
            ),
          );
          return [value, ...markers].join("\n");
        };
        const appendHere: Location | undefined = target && { page: target.page, rows: [] };
        const active = writingPartial
          ? ((activePartial ? partialTarget : undefined) ?? appendHere)
          : activePartial && partialTarget
            ? completedTarget(
                completedLocations.get(partialTarget.page) ?? {
                  page: partialTarget.page,
                  rows: [],
                },
              )
            : target && completedTarget(target);
        if (active) {
          const edit = replaceOrAppend(
            active,
            withOwners(entries.length === 1 && !active.keepsBoundary ? row : observation, active),
          );
          if (edit) {
            return edit;
          }
        }
        if (tail && tail.page !== active?.page) {
          const tailLocation = writingPartial
            ? (partialLocations.get(tail.page) ?? { page: tail.page, rows: [] })
            : completedTarget(tail);
          const edit = replaceOrAppend(tailLocation, withOwners(observation, tailLocation));
          if (edit) {
            return edit;
          }
        }
        if (!Number.isSafeInteger(nextPart)) {
          throw ambiguous(key);
        }
        return {
          title: nextPart === 1 ? checkpointTitle : partPrefix + nextPart,
          body: withOwners(observation) + "\n",
        };
      },
    };
  };
}
