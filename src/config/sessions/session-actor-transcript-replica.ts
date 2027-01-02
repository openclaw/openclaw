import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { IMAGE_OMISSION_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/image-omission.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import {
  readSessionActorBoundedHistory,
  type SessionActorTranscriptRow,
} from "./session-actor-bounded-history.js";
import type { SessionActorHotState, SessionActorOutcome } from "./session-actor-contract.js";
import type { PreparedSessionTranscriptHydration } from "./session-history-read.types.js";
import type { SessionTranscriptAuthority } from "./session-transcript-authority.types.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type { HeldTranscriptEntries } from "./session-transcript-hydration.types.js";
import { transcriptEventContextEligibility } from "./session-transcript-projection-append.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import { freezeTranscriptSnapshot } from "./transcript-snapshot.js";
import { isCanonicalSessionTranscriptEntry } from "./transcript-tree.js";

type Bounded = Extract<PreparedSessionTranscriptHydration, { kind: "bounded" }>;
type Limits = {
  maxBytes: number;
  maxEvents: number;
  omitReplacedMessages?: true;
  beforeRawSeq?: number;
};
type ContextWindow = {
  header?: SessionActorTranscriptRow;
  rows: SessionActorTranscriptRow[];
  activeLeafEntryId: string | null;
  totalEvents: number;
  earliestFence: number;
  truncatedPrefix: boolean;
  preceding?: Pick<SessionActorTranscriptRow, "rawSeq" | "serializedBytes">;
};

export type SessionActorTranscriptReplica = {
  version: SessionTranscriptContextVersion;
  sessionId: string | undefined;
  tail: {
    events: SessionActorTranscriptRow[];
    coveredAfterSeq: number;
    appendStarts?: SessionTranscriptContextVersion[];
  };
  anchors?: TranscriptEntryAnchor[];
  context?: {
    limits: Limits;
  } & (
    | {
        rows: SessionActorTranscriptRow[];
        /** Rows that hold navigation only because the bounded read skipped their payload. */
        placeholders?: ReadonlySet<unknown>;
        activeLeafEntryId: string | null;
        held?: never;
        exact?: never;
        admission?: never;
        window?: never;
      }
    | { rows?: never; exact?: never; admission?: never; held?: never; window: ContextWindow }
    | {
        rows?: never;
        exact?: never;
        admission?: never;
        window?: never;
        held: SessionActorTranscriptRow[];
      }
    | {
        rows?: never;
        window?: never;
        held?: never;
        exact: Bounded;
        exactRows?: NonNullable<Bounded["residentRows"]>;
        admission?: UserTurnTranscriptAdmissionReceipt;
      }
  );
};

function simplePath(rows: SessionActorTranscriptRow[], parent: string | null = null) {
  let activeLeafEntryId = parent;
  for (const { event } of rows) {
    if (!isRecord(event)) {
      return undefined;
    }
    if (event.type === "session") {
      continue;
    }
    if (
      !isCanonicalSessionTranscriptEntry(event) ||
      ["reset", "compaction", "branch_summary"].includes(event.type) ||
      (event.type === "custom" && event.customType === IMAGE_OMISSION_CUSTOM_TYPE) ||
      event.appendMode === "side" ||
      typeof event.id !== "string" ||
      event.parentId !== activeLeafEntryId ||
      transcriptEventContextEligibility(event) === 0
    ) {
      return undefined;
    }
    activeLeafEntryId = event.id;
  }
  return { activeLeafEntryId };
}

function fits(rows: SessionActorTranscriptRow[], limits: Limits): boolean {
  return (
    rows.filter((row) => !isRecord(row.event) || row.event.type !== "session").length <=
      limits.maxEvents &&
    rows.reduce((bytes, row) => bytes + row.serializedBytes, 0) <= limits.maxBytes
  );
}

function hasCacheTtl(rows: SessionActorTranscriptRow[]): boolean {
  return rows.some(
    ({ event }) =>
      isRecord(event) && event.type === "custom" && event.customType === "openclaw.cache-ttl",
  );
}

function windowStart(
  rows: readonly SessionActorTranscriptRow[],
  limits: Limits,
  headerBytes = 0,
): number {
  let start = 0;
  let bytes = headerBytes + rows.reduce((sum, row) => sum + row.serializedBytes, 0);
  while (rows.length - start > limits.maxEvents + 128 || bytes > limits.maxBytes + 512 * 1024) {
    bytes -= rows[start]!.serializedBytes;
    start += 1;
  }
  return start;
}

function boundedContextWindow(window: ContextWindow, limits: Limits): ContextWindow {
  const start = windowStart(window.rows, limits, window.header?.serializedBytes ?? 0);
  const removed = window.rows[start - 1];
  const preceding = removed
    ? { rawSeq: removed.rawSeq, serializedBytes: removed.serializedBytes }
    : window.preceding;
  return {
    ...window,
    rows: window.rows.slice(start),
    preceding,
    truncatedPrefix: window.truncatedPrefix || Boolean(preceding),
  };
}

function seedContextWindow(
  current: SessionActorTranscriptReplica,
  snapshot: Bounded["snapshot"],
  rows: SessionActorTranscriptRow[],
  limits: Limits,
  admission?: UserTurnTranscriptAdmissionReceipt,
): ContextWindow | undefined {
  if (snapshot.boundaryCount !== 0 || snapshot.cacheTtlProjectionPrefixes?.length) {
    return undefined;
  }
  const selected = rows.filter(({ event }) => !isRecord(event) || event.type !== "session");
  const first = selected[0];
  const last = selected.at(-1);
  if (
    !first ||
    !last ||
    !isRecord(first.event) ||
    !isRecord(last.event) ||
    typeof first.event.id !== "string" ||
    (first.event.parentId !== null && typeof first.event.parentId !== "string") ||
    snapshot.parents.get(first.event.id) !== first.event.parentId ||
    snapshot.activeLeafEntryId !== last.event.id ||
    !simplePath(selected, first.event.parentId)
  ) {
    return undefined;
  }
  const appended = current.tail.events.filter((row) => row.rawSeq > last.rawSeq);
  const path = simplePath(appended, snapshot.activeLeafEntryId);
  const candidates = [...selected, ...appended];
  if (
    !path ||
    candidates.at(-1)?.rawSeq !== current.version.rawSeq ||
    appended.some(({ event }) => isRecord(event) && event.type === "session") ||
    hasCacheTtl(candidates)
  ) {
    return undefined;
  }
  return boundedContextWindow(
    {
      header: rows.find(({ event }) => isRecord(event) && event.type === "session"),
      rows: candidates,
      activeLeafEntryId: path.activeLeafEntryId,
      totalEvents: snapshot.totalEvents,
      earliestFence: admission?.rawSeq ?? (current.version.rawSeq ?? -1) + 1,
      truncatedPrefix: snapshot.truncated,
    },
    limits,
  );
}

function readContextWindow(
  window: ContextWindow,
  hot: SessionActorHotState,
  limits: Limits,
  admission?: UserTurnTranscriptAdmissionReceipt,
): Bounded | undefined {
  if (
    admission &&
    (admission.rawSeq < window.earliestFence ||
      (window.preceding && admission.rawSeq <= window.preceding.rawSeq))
  ) {
    return undefined;
  }
  const rows = admission ? window.rows.filter((row) => row.rawSeq < admission.rawSeq) : window.rows;
  const result = readSessionActorBoundedHistory(
    {
      hot,
      events: [...(window.header ? [window.header] : []), ...rows],
    },
    limits,
  );
  const snapshot = result.snapshot;
  if (
    !snapshot.truncated &&
    window.preceding &&
    rows.length < limits.maxEvents &&
    snapshot.serializedBytes + window.preceding.serializedBytes <= limits.maxBytes
  ) {
    return undefined;
  }
  const first = rows[0]?.event;
  if (
    isRecord(first) &&
    typeof first.id === "string" &&
    snapshot.parents.has(first.id) &&
    (first.parentId === null || typeof first.parentId === "string")
  ) {
    snapshot.parents.set(first.id, first.parentId);
  }
  snapshot.totalEvents = window.totalEvents;
  snapshot.activeLeafEntryId = admission ? admission.effectiveParentId : window.activeLeafEntryId;
  snapshot.truncated ||= window.truncatedPrefix;
  if (snapshot.activeLeafEntryId && rows.length === 0) {
    snapshot.opaqueParents.set(snapshot.activeLeafEntryId, null);
  }
  delete snapshot.completeActivePath;
  return Object.freeze({ ...result, snapshot: freezeTranscriptSnapshot(snapshot) });
}

function contextRows(
  context: NonNullable<SessionActorTranscriptReplica["context"]>,
): SessionActorTranscriptRow[] {
  if (context.held) {
    return context.held;
  }
  if (context.window) {
    return context.window.rows;
  }
  if (context.exact) {
    const { events } = context.exact.snapshot;
    return context.exactRows?.map((row, index) => ({ ...row, event: events[index] })) ?? [];
  }
  const { placeholders } = context;
  return placeholders ? context.rows.filter((row) => !placeholders.has(row.event)) : context.rows;
}

function holdContextRows(
  rows: readonly SessionActorTranscriptRow[],
  limits: Limits,
): NonNullable<SessionActorTranscriptReplica["context"]> {
  return { limits, held: rows.slice(windowStart(rows, limits)) };
}

export function readHeldSessionActorTranscriptRows(
  retained: SessionActorTranscriptReplica | undefined,
  hot: SessionActorHotState,
): { entries: HeldTranscriptEntries; rows: Map<number, unknown> } | undefined {
  if (
    !retained?.context ||
    retained.sessionId !== hot.entry?.sessionId ||
    !sameSessionTranscriptContextVersion(retained.version, hot.transcript.version)
  ) {
    return undefined;
  }
  const rows = new Map<number, unknown>();
  const ranges: HeldTranscriptEntries["ranges"] = [];
  for (const { rawSeq, event } of contextRows(retained.context)) {
    if (
      !isRecord(event) ||
      typeof event.id !== "string" ||
      !event.id ||
      event.id !== event.id.trim() ||
      (event.parentId !== null && typeof event.parentId !== "string") ||
      event.type === "session" ||
      event.type === "compaction" ||
      event.type === "reset"
    ) {
      continue;
    }
    rows.set(rawSeq, event);
    const range = ranges.at(-1);
    if (range && range[1] + 1 === rawSeq) {
      range[1] = rawSeq;
    } else {
      ranges.push([rawSeq, rawSeq]);
    }
  }
  return rows.size ? { entries: { version: { ...retained.version }, ranges }, rows } : undefined;
}

export function restoreHeldTranscriptEntries(
  prepared: Bounded,
  rows: ReadonlyMap<number, unknown>,
): Bounded {
  if (!prepared.snapshot.events.includes(undefined)) {
    return prepared;
  }
  const events = prepared.snapshot.events.map((event, index) => {
    if (event !== undefined) {
      return event;
    }
    const held = rows.get(prepared.residentRows?.[index]?.rawSeq ?? -1);
    if (held === undefined) {
      throw new Error("Transcript read left out an entry its caller does not hold");
    }
    return held;
  });
  return { ...prepared, snapshot: { ...prepared.snapshot, events } };
}

function boundedTail(
  events: SessionActorTranscriptRow[],
  coveredAfterSeq: number,
  appendStarts?: SessionTranscriptContextVersion[],
): SessionActorTranscriptReplica["tail"] {
  let bytes = events.reduce((sum, row) => sum + row.serializedBytes, 0);
  let afterSeq = coveredAfterSeq;
  while (events.length > 128 || bytes > 512 * 1024) {
    const removed = events.shift()!;
    bytes -= removed.serializedBytes;
    afterSeq = removed.rawSeq;
  }
  return {
    events,
    coveredAfterSeq: afterSeq,
    ...(appendStarts && {
      appendStarts: appendStarts.filter((version) => (version.rawSeq ?? -1) >= afterSeq),
    }),
  };
}

export function sessionActorTranscriptExtends(
  retained: SessionActorTranscriptReplica | undefined,
  before: SessionTranscriptContextVersion,
  after: SessionTranscriptContextVersion,
): boolean {
  return (
    retained !== undefined &&
    sameSessionTranscriptContextVersion(retained.version, after) &&
    retained.tail.appendStarts?.some((start) =>
      sameSessionTranscriptContextVersion(start, before),
    ) === true
  );
}

function boundedAnchors(anchors: readonly TranscriptEntryAnchor[]): TranscriptEntryAnchor[] {
  const selected = new Map<string, TranscriptEntryAnchor>();
  for (const anchor of anchors) {
    selected.delete(anchor.entryId);
    selected.set(anchor.entryId, anchor);
  }
  const retained: TranscriptEntryAnchor[] = [];
  let bytes = 0;
  for (const anchor of [...selected.values()].toReversed()) {
    bytes += Object.values(anchor).reduce<number>(
      (size, value) => size + (typeof value === "string" ? value.length * 2 : 8),
      128,
    );
    if (retained.length === 128 || bytes > 128 * 1024) {
      break;
    }
    retained.push(anchor);
  }
  return retained.toReversed();
}

export function rewriteSessionActorTranscriptReplica(
  previous: SessionActorTranscriptReplica | undefined,
  rewrite: NonNullable<SessionTranscriptAuthority["actorRewrite"]>,
): SessionActorTranscriptReplica | undefined {
  const { postimage } = rewrite;
  if (
    !previous ||
    previous.sessionId !== postimage.entry?.sessionId ||
    !sameSessionTranscriptContextVersion(previous.version, rewrite.before)
  ) {
    return undefined;
  }
  const rewritten = new Map(rewrite.rows.map((row) => [row.rawSeq, row]));
  const patch = (rows: SessionActorTranscriptRow[]) =>
    rows.map((row) => rewritten.get(row.rawSeq) ?? row);
  const next: SessionActorTranscriptReplica = {
    version: postimage.transcript.version,
    sessionId: previous.sessionId,
    anchors: previous.anchors?.map((anchor) => ({
      ...anchor,
      generation: postimage.transcript.version.generation ?? anchor.generation,
    })),
    tail: boundedTail(patch(previous.tail.events), previous.tail.coveredAfterSeq),
  };
  if (previous.context?.rows) {
    const rows = patch(previous.context.rows);
    const path = simplePath(rows);
    if (path && fits(rows, previous.context.limits)) {
      next.context = {
        ...previous.context,
        rows,
        ...path,
      };
    }
  }
  if (previous.context?.window) {
    const window = previous.context.window;
    const covered = new Set(window.rows.map((row) => row.rawSeq));
    if (window.preceding) {
      covered.add(window.preceding.rawSeq);
    }
    const shrinksUnknownPrefix =
      window.truncatedPrefix &&
      !window.preceding &&
      window.rows.some(
        (row) =>
          (rewritten.get(row.rawSeq)?.serializedBytes ?? row.serializedBytes) < row.serializedBytes,
      );
    if ([...rewritten.keys()].every((seq) => covered.has(seq)) && !shrinksUnknownPrefix) {
      const preceding = window.preceding && {
        rawSeq: window.preceding.rawSeq,
        serializedBytes:
          rewritten.get(window.preceding.rawSeq)?.serializedBytes ??
          window.preceding.serializedBytes,
      };
      next.context = {
        limits: previous.context.limits,
        window: boundedContextWindow(
          { ...window, rows: patch(window.rows), preceding },
          previous.context.limits,
        ),
      };
    }
  }
  if (previous.context && !next.context) {
    next.context = holdContextRows(patch(contextRows(previous.context)), previous.context.limits);
  }
  return next;
}

export function seedSessionActorTranscriptContext(
  retained: SessionActorTranscriptReplica | undefined,
  hot: SessionActorHotState,
  prepared: Bounded,
  limits: Limits,
  admission?: UserTurnTranscriptAdmissionReceipt,
): SessionActorTranscriptReplica | undefined {
  if (
    limits.beforeRawSeq !== undefined ||
    !sameSessionTranscriptContextVersion(hot.transcript.version, prepared.snapshot.version)
  ) {
    return retained;
  }
  const current: SessionActorTranscriptReplica =
    retained && sameSessionTranscriptContextVersion(retained.version, hot.transcript.version)
      ? retained
      : {
          version: hot.transcript.version,
          sessionId: hot.entry?.sessionId,
          tail: { events: [], coveredAfterSeq: hot.transcript.version.rawSeq ?? -1 },
        };
  const anchors = boundedAnchors([
    ...(current.anchors ?? []),
    ...(prepared.transcript?.anchors ?? []),
  ]);
  if (!prepared.residentRows && current.context) {
    return { ...current, anchors };
  }
  const snapshot = freezeTranscriptSnapshot(prepared.snapshot);
  const rows = prepared.residentRows?.map((row, index) => ({
    ...row,
    event: snapshot.events[index],
  }));
  let complete: SessionActorTranscriptRow[] | undefined;
  if (rows && !prepared.snapshot.truncated && prepared.snapshot.boundaryCount === 0) {
    const placeholders = (snapshot.skippedPromptCheckpoints ?? []).map(({ rawSeq, event }) => ({
      rawSeq,
      event,
      serializedBytes: 0,
    }));
    const known = new Map([...placeholders, ...rows].map((row) => [row.rawSeq, row]));
    for (const row of current.tail.events) {
      if (row.rawSeq > (rows.at(-1)?.rawSeq ?? -1)) {
        known.set(row.rawSeq, row);
      }
    }
    const candidates = [...known.values()].toSorted((a, b) => a.rawSeq - b.rawSeq);
    if (
      candidates.filter((row) => isRecord(row.event) && row.event.type !== "session").length ===
        prepared.snapshot.totalEvents &&
      simplePath(candidates) &&
      fits(candidates, limits)
    ) {
      complete = candidates;
    }
  }
  const window =
    !complete && rows ? seedContextWindow(current, snapshot, rows, limits, admission) : undefined;
  return {
    ...current,
    anchors,
    context: complete
      ? {
          limits: { ...limits },
          rows: complete,
          ...(snapshot.skippedPromptCheckpoints && {
            placeholders: new Set(snapshot.skippedPromptCheckpoints.map((row) => row.event)),
          }),
          activeLeafEntryId: prepared.snapshot.activeLeafEntryId,
        }
      : window
        ? { limits: { ...limits }, window }
        : {
            limits: { ...limits },
            exact: Object.freeze({ kind: "bounded", snapshot }),
            exactRows: prepared.residentRows,
            admission: admission && { ...admission },
          },
  };
}

export function advanceSessionActorTranscriptReplica(
  previous: SessionActorTranscriptReplica | undefined,
  outcome: Extract<SessionActorOutcome<unknown>, { kind: "committed" }>,
): SessionActorTranscriptReplica {
  const { transcript, postimage } = outcome.receipt;
  const rewrite = transcript.append?.modelPromptProjection;
  const before = rewrite?.after ?? transcript.before;
  const projected = rewrite
    ? rewriteSessionActorTranscriptReplica(previous, {
        before: rewrite.before,
        postimage: {
          ...postimage,
          transcript: { ...postimage.transcript, version: rewrite.after },
        },
        rows: rewrite.rows,
      })
    : previous;
  const unchanged = sameSessionTranscriptContextVersion(before, transcript.after);
  const retained =
    projected &&
    projected.sessionId === postimage.entry?.sessionId &&
    sameSessionTranscriptContextVersion(projected.version, before)
      ? projected
      : undefined;
  const appendedAnchors = transcript.appendedMessages.flatMap((message) => message.anchor ?? []);
  if (unchanged && retained) {
    return appendedAnchors.length
      ? { ...retained, anchors: boundedAnchors([...(retained.anchors ?? []), ...appendedAnchors]) }
      : retained;
  }
  const appended = transcript.appendedEvents;
  const contiguous =
    retained &&
    appended &&
    !transcript.projectionNeedsReconcile &&
    before.generation === transcript.after.generation;
  const events = [...(contiguous ? retained.tail.events : []), ...(appended ?? [])];
  const coveredAfterSeq = contiguous
    ? retained.tail.coveredAfterSeq
    : (transcript.before.rawSeq ?? -1);
  const appendStarts =
    !rewrite &&
    transcript.append &&
    appended?.length &&
    !transcript.projectionNeedsReconcile &&
    before.generation !== null &&
    before.generation === transcript.after.generation
      ? [...(contiguous ? (retained.tail.appendStarts ?? []) : []), before]
      : undefined;
  const next: SessionActorTranscriptReplica = {
    version: transcript.after,
    sessionId: postimage.entry?.sessionId,
    anchors: boundedAnchors([...(contiguous ? (retained.anchors ?? []) : []), ...appendedAnchors]),
    tail: boundedTail(
      events,
      appended ? coveredAfterSeq : (transcript.after.rawSeq ?? -1),
      appendStarts,
    ),
  };
  if (contiguous && retained.context?.rows) {
    const rows = [...retained.context.rows, ...appended];
    const path = simplePath(rows);
    if (path && fits(rows, retained.context.limits)) {
      next.context = { ...retained.context, rows, ...path };
    }
  }
  if (contiguous && retained.context?.window) {
    const window = retained.context.window;
    const path = simplePath(appended, window.activeLeafEntryId);
    if (
      path &&
      !hasCacheTtl(appended) &&
      !appended.some(({ event }) => isRecord(event) && event.type === "session")
    ) {
      next.context = {
        limits: retained.context.limits,
        window: boundedContextWindow(
          {
            ...window,
            rows: [...window.rows, ...appended],
            activeLeafEntryId: path.activeLeafEntryId,
            totalEvents: window.totalEvents + appended.length,
          },
          retained.context.limits,
        ),
      };
    }
  }
  if (contiguous && retained.context && !next.context) {
    next.context = holdContextRows(
      [...contextRows(retained.context), ...appended],
      retained.context.limits,
    );
  }
  return next;
}

export function readSessionActorTranscriptContext(
  retained: SessionActorTranscriptReplica | undefined,
  hot: SessionActorHotState,
  limits: Limits,
  admission?: UserTurnTranscriptAdmissionReceipt,
): Bounded | undefined {
  const context = retained?.context;
  if (
    !retained ||
    !context ||
    limits.beforeRawSeq !== undefined ||
    retained.sessionId !== hot.entry?.sessionId ||
    !sameSessionTranscriptContextVersion(retained.version, hot.transcript.version) ||
    context.limits.maxBytes !== limits.maxBytes ||
    context.limits.maxEvents !== limits.maxEvents
  ) {
    return undefined;
  }
  if (context.window) {
    return readContextWindow(context.window, hot, limits, admission);
  }
  if (context.held) {
    return undefined;
  }
  if (!context.rows) {
    const held = JSON.stringify([context.limits.omitReplacedMessages, context.admission]);
    if (held !== JSON.stringify([limits.omitReplacedMessages, admission])) {
      return undefined;
    }
    return context.exact;
  }
  const events = admission
    ? context.rows.filter((row) => row.rawSeq < admission.rawSeq)
    : context.rows;
  const result = readSessionActorBoundedHistory({ hot, events }, limits);
  // A fence before the newest checkpoint selects an older one, which may lack its payload here.
  const { placeholders } = context;
  if (placeholders && result.snapshot.events.some((event) => placeholders.has(event))) {
    return undefined;
  }
  result.snapshot.totalEvents = context.rows.filter(
    (row) => isRecord(row.event) && row.event.type !== "session",
  ).length;
  if (admission) {
    result.snapshot.activeLeafEntryId = admission.effectiveParentId;
    delete result.snapshot.completeActivePath;
  }
  return Object.freeze({ ...result, snapshot: freezeTranscriptSnapshot(result.snapshot) });
}
