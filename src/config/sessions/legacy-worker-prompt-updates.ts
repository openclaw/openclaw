import { stripSystemPromptCacheBoundary as stripCacheBoundary } from "@openclaw/ai/internal/shared";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  getOpenClawSystemUpdateKind,
  readRuntimeContextFragments,
} from "../../agents/internal-runtime-context.js";

export type LegacyWorkerPromptUpdateRow = { seq: number; eventJson: string };
export type LegacyWorkerPromptUpdate =
  | { seq: number; kind: "projection"; suffixLength: number; remove: boolean }
  | { seq: number; kind: "checkpoint" };

type Entry = {
  seq: number;
  event: Record<string, unknown>;
  id: string;
  parentId: string | null;
};
type Checkpoint = {
  entry: Entry;
  index: number;
  data: Record<string, unknown>;
  prefix: string;
  renderedPrefix: string;
  routeKey: string;
  route: string[];
  historyBoundaryId: string | null;
};
type Repair = {
  update: Extract<LegacyWorkerPromptUpdate, { kind: "projection" }>;
  ambiguousHook: boolean;
};

const UPDATE_HEADER =
  "System prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.";
const WORKER_COMMIT = /^worker-commit-[A-Za-z0-9_-]{43}$/;

function promptSections(text: string) {
  const sections = new Map<string, string[]>();
  const order = new Set<string>();
  for (const section of stripCacheBoundary(text).split(/(?=^## )/m)) {
    const lineEnd = section.indexOf("\n");
    const heading = section.startsWith("## ")
      ? section.slice(0, lineEnd < 0 ? section.length : lineEnd)
      : "";
    const group = sections.get(heading) ?? [];
    order.add(JSON.stringify([heading, group.length]));
    group.push(section);
    sections.set(heading, group);
  }
  return { sections, order };
}

function promptDelta(previous: string, current: string): string[] {
  const before = promptSections(previous);
  const after = promptSections(current);
  const beforeOrder = [...before.order].filter((heading) => after.order.has(heading));
  const afterOrder = [...after.order].filter((heading) => before.order.has(heading));
  if (beforeOrder.some((heading, index) => heading !== afterOrder[index])) {
    return [
      "Section order changed. The complete current system prompt below replaces all earlier sections and their order.\n\n" +
        stripCacheBoundary(current),
    ];
  }
  const sections: string[] = [];
  for (const [heading, group] of after.sections) {
    const section = group.join("");
    if (before.sections.get(heading)?.join("") !== section) {
      sections.push(section);
    }
    before.sections.delete(heading);
  }
  for (const heading of before.sections.keys()) {
    sections.push(`${heading}\n(removed)`);
  }
  return sections;
}

function checkpoint(
  entry: Entry,
  index: number,
  historyBoundaryId: string | null,
): Checkpoint | undefined {
  const data = entry.event.data;
  if (
    !isRecord(data) ||
    typeof data.prefix !== "string" ||
    data.hash !== sha256Hex(data.prefix) ||
    typeof data.renderedPrefix !== "string" ||
    typeof data.routeKey !== "string" ||
    (data.historyId !== null && typeof data.historyId !== "string") ||
    typeof data.restart !== "boolean" ||
    (data.boundaryCount !== undefined &&
      (typeof data.boundaryCount !== "number" ||
        !Number.isSafeInteger(data.boundaryCount) ||
        data.boundaryCount < 0))
  ) {
    return undefined;
  }
  let route: unknown;
  try {
    route = JSON.parse(data.routeKey);
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(route) ||
    route.length !== 8 ||
    !route.slice(0, 3).every((part) => typeof part === "string" && part.length > 0) ||
    ![3, 5].every(
      (routeIndex) => route[routeIndex] === null || typeof route[routeIndex] === "string",
    ) ||
    route[4] !== false ||
    route[6] !== "openclaw" ||
    (route[7] !== "direct" && route[7] !== "code-mode")
  ) {
    return undefined;
  }
  return {
    entry,
    index,
    data,
    prefix: data.prefix,
    renderedPrefix: data.renderedPrefix,
    routeKey: data.routeKey,
    route: route.slice(0, 3),
    historyBoundaryId,
  };
}

function messageOf(entry: Entry): Record<string, unknown> | undefined {
  return entry.event.type === "message" && isRecord(entry.event.message)
    ? entry.event.message
    : undefined;
}

function projectionOf(message: Record<string, unknown>) {
  const metadata = message["__openclaw"];
  if (!isRecord(metadata) || !Object.hasOwn(metadata, "modelPromptProjection")) {
    return undefined;
  }
  const projection = metadata.modelPromptProjection;
  return isRecord(projection) &&
    projection.version === 1 &&
    typeof projection.text === "string" &&
    Object.keys(projection).every((key) => key === "version" || key === "text")
    ? projection.text
    : null;
}

export function isLegacyWorkerPromptUpdateCandidate(event: unknown): boolean {
  const message = isRecord(event) && event.type === "message" ? event.message : undefined;
  if (!isRecord(message) || message.role !== "user") {
    return false;
  }
  const projection = projectionOf(message);
  return projection === null || projection?.includes(UPDATE_HEADER) === true;
}

function hasUnresolvedProjection(entry: Pick<Entry, "event">): boolean {
  return isLegacyWorkerPromptUpdateCandidate(entry.event);
}

function hasUnsupportedProjection(entry: Entry): boolean {
  const message = messageOf(entry);
  return message?.role === "user" && projectionOf(message) === null;
}

function isRetirement(data: unknown): boolean {
  return (
    isRecord(data) &&
    data.restart === true &&
    typeof data.routeKey === "string" &&
    Object.keys(data).every((key) => key === "restart" || key === "routeKey")
  );
}

function planningEvent(event: Record<string, unknown>): Record<string, unknown> {
  const type = typeof event.type === "string" ? event.type : undefined;
  const carrier =
    type === "custom_message"
      ? {
          role: "custom",
          customType: event.customType,
          content: event.content,
          details: event.details,
        }
      : type === "message"
        ? event.message
        : undefined;
  const hasPromptUpdate =
    isRecord(carrier) &&
    carrier.role === "custom" &&
    (getOpenClawSystemUpdateKind(carrier) === "prompt-update" ||
      readRuntimeContextFragments(carrier).some(
        (fragment) =>
          fragment.kind === "runtime-instruction" && fragment.text.startsWith(UPDATE_HEADER),
      ));
  if (type === "message" && isRecord(event.message)) {
    const message = event.message;
    const projection = message.role === "user" ? projectionOf(message) : undefined;
    const candidate = typeof projection === "string" && projection.includes(UPDATE_HEADER);
    const content = candidate ? message.content : undefined;
    const canonical =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.find((block) => isRecord(block) && block.type === "text")?.text
          : undefined;
    const metadata = isRecord(message["__openclaw"]) ? message["__openclaw"] : undefined;
    return {
      type,
      hasPromptUpdate,
      message: {
        role: typeof message.role === "string" ? message.role : undefined,
        workerCommit:
          (candidate || typeof message.idempotencyKey === "string") &&
          WORKER_COMMIT.test(String(message.idempotencyKey)),
        customType: typeof message.customType === "string" ? message.customType : undefined,
        details: {
          kind:
            isRecord(message.details) && typeof message.details.kind === "string"
              ? message.details.kind
              : undefined,
        },
        __openclaw: {
          runId: typeof metadata?.runId === "string" ? metadata.runId : undefined,
          ...(candidate
            ? { modelPromptProjection: { version: 1, text: projection } }
            : projection === null
              ? { modelPromptProjection: null }
              : {}),
        },
        provider: typeof message.provider === "string" ? message.provider : undefined,
        model: typeof message.model === "string" ? message.model : undefined,
        api: typeof message.api === "string" ? message.api : undefined,
        stopReason: typeof message.stopReason === "string" ? message.stopReason : undefined,
        content:
          message.role === "assistant" && Array.isArray(message.content)
            ? message.content.some(
                (block) =>
                  isRecord(block) &&
                  ["toolCall", "toolUse", "functionCall"].includes(String(block.type)),
              )
              ? [{ type: "toolCall" }]
              : []
            : candidate && typeof canonical === "string"
              ? canonical
              : undefined,
      },
    };
  }
  if (type === "custom" && event.customType === "openclaw.system-prompt" && isRecord(event.data)) {
    const data = event.data;
    if (isRetirement(data)) {
      return { type, customType: event.customType, data };
    }
    return {
      type,
      customType: event.customType,
      data: {
        prefix: typeof data.prefix === "string" ? data.prefix : undefined,
        hash: typeof data.hash === "string" ? data.hash : undefined,
        renderedPrefix: typeof data.renderedPrefix === "string" ? data.renderedPrefix : undefined,
        routeKey: typeof data.routeKey === "string" ? data.routeKey : undefined,
        historyId:
          data.historyId === null || typeof data.historyId === "string"
            ? data.historyId
            : undefined,
        restart: typeof data.restart === "boolean" ? data.restart : undefined,
        boundaryCount:
          data.boundaryCount === undefined || typeof data.boundaryCount === "number"
            ? data.boundaryCount
            : null,
        ...(Object.hasOwn(data, "permissionNotice") ? { permissionNotice: null } : {}),
      },
    };
  }
  return {
    type,
    hasPromptUpdate,
    customType: typeof event.customType === "string" ? event.customType : undefined,
  };
}

function completedTurn(interval: Entry[], route: string[]): Entry | undefined {
  let user: Entry | undefined;
  let runId: string | undefined;
  let terminal = false;
  for (const entry of interval) {
    const message = messageOf(entry);
    if (!message) {
      return undefined;
    }
    if (message.role === "user") {
      if ((user && !terminal) || message.workerCommit === true) {
        return undefined;
      }
      user = entry;
      runId = undefined;
      terminal = false;
      continue;
    }
    if (!user || message.workerCommit !== true) {
      return undefined;
    }
    if (
      message.role === "custom" &&
      (message.customType === "openclaw.runtime-context" ||
        (message.customType === "openclaw.system-update" &&
          isRecord(message.details) &&
          message.details.kind === "runtime-context"))
    ) {
      if (runId !== undefined) {
        return undefined;
      }
      continue;
    }
    const metadata = message["__openclaw"];
    if (
      !isRecord(metadata) ||
      typeof metadata.runId !== "string" ||
      !metadata.runId ||
      (runId !== undefined && runId !== metadata.runId)
    ) {
      return undefined;
    }
    runId = metadata.runId;
    if (message.role === "toolResult") {
      if (terminal) {
        return undefined;
      }
      continue;
    }
    if (
      message.role !== "assistant" ||
      message.provider !== route[0] ||
      message.model !== route[1] ||
      typeof message.api !== "string" ||
      !message.api ||
      !["stop", "length", "toolUse"].includes(String(message.stopReason)) ||
      !Array.isArray(message.content)
    ) {
      return undefined;
    }
    terminal =
      message.stopReason !== "toolUse" &&
      !message.content.some(
        (block) =>
          isRecord(block) && ["toolCall", "toolUse", "functionCall"].includes(String(block.type)),
      );
  }
  const last = interval.at(-1);
  return terminal && last && messageOf(last)?.role === "assistant" ? user : undefined;
}

function planInterval(entries: Entry[], before: Checkpoint, after: Checkpoint): Repair | undefined {
  const interval = entries.slice(before.index + 1, after.index);
  const candidate = completedTurn(interval, after.route);
  const message = candidate && messageOf(candidate);
  if (
    !candidate ||
    !message ||
    interval.some((entry) => entry !== candidate && hasUnresolvedProjection(entry))
  ) {
    return undefined;
  }
  const projection = projectionOf(message);
  const canonical = message.content;
  const delta = promptDelta(before.renderedPrefix, after.renderedPrefix);
  const suffix = `\n\n${UPDATE_HEADER}\n\n${delta.join("\n\n")}`;
  if (
    typeof projection !== "string" ||
    typeof canonical !== "string" ||
    !canonical ||
    !delta.length ||
    !projection.endsWith(suffix)
  ) {
    return undefined;
  }
  const remainder = projection.slice(0, -suffix.length);
  return remainder.includes(canonical)
    ? {
        update: {
          seq: candidate.seq,
          kind: "projection",
          suffixLength: suffix.length,
          remove: remainder === canonical,
        },
        ambiguousHook: remainder.includes(UPDATE_HEADER) && remainder !== canonical,
      }
    : undefined;
}

export function planLegacyWorkerPromptUpdates(rows: Iterable<LegacyWorkerPromptUpdateRow>): {
  updates: LegacyWorkerPromptUpdate[];
  preservedIntervals: number;
} {
  const parsed: Entry[] = [];
  const sequences = new Set<number>();
  const preserve = () => ({ updates: [], preservedIntervals: 1 });
  let malformed = false;
  let invalidChain = false;
  for (const row of rows) {
    if (malformed) {
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(row.eventJson);
    } catch {
      malformed = true;
      parsed.length = 0;
      continue;
    }
    if (!isRecord(event) || !Number.isSafeInteger(row.seq) || sequences.has(row.seq)) {
      malformed = true;
      parsed.length = 0;
      continue;
    }
    sequences.add(row.seq);
    if (event.type === "session") {
      continue;
    }
    if (
      typeof event.id !== "string" ||
      !event.id ||
      (event.parentId !== null && typeof event.parentId !== "string") ||
      ["branch_summary", "leaf"].includes(String(event.type))
    ) {
      invalidChain = true;
    }
    parsed.push({
      seq: row.seq,
      event: planningEvent(event),
      id: typeof event.id === "string" ? event.id : "",
      parentId: typeof event.parentId === "string" ? event.parentId : null,
    });
  }
  if (malformed) {
    return preserve();
  }
  if (!parsed.some(hasUnresolvedProjection)) {
    return { updates: [], preservedIntervals: 0 };
  }
  if (invalidChain) {
    return preserve();
  }
  const entries = new Map<string, Entry>();
  const children = new Map<string | null, Entry>();
  for (const entry of parsed) {
    if (entries.has(entry.id) || children.has(entry.parentId)) {
      return preserve();
    }
    entries.set(entry.id, entry);
    children.set(entry.parentId, entry);
  }
  const chain: Entry[] = [];
  let next = children.get(null);
  while (next && chain.length < entries.size) {
    chain.push(next);
    next = children.get(next.id);
  }
  if (next || chain.length !== entries.size) {
    return preserve();
  }
  const series: Array<{ points: [Checkpoint, ...Checkpoint[]]; end: number }> = [];
  let currentSeries: (typeof series)[number] | undefined;
  let historyBoundaryId: string | null = null;
  for (const [index, entry] of chain.entries()) {
    if (entry.event.type === "compaction" || entry.event.type === "reset") {
      historyBoundaryId = entry.id;
    }
    if (entry.event.type !== "custom" || entry.event.customType !== "openclaw.system-prompt") {
      continue;
    }
    if (isRetirement(entry.event.data)) {
      if (currentSeries) {
        currentSeries.end = index;
      }
      currentSeries = undefined;
      continue;
    }
    const parsedCheckpoint = checkpoint(entry, index, historyBoundaryId);
    if (!parsedCheckpoint) {
      return preserve();
    }
    if (parsedCheckpoint.data.restart === true || !currentSeries) {
      if (currentSeries) {
        currentSeries.end = index;
      }
      currentSeries = { points: [parsedCheckpoint], end: chain.length };
      series.push(currentSeries);
    } else {
      currentSeries.points.push(parsedCheckpoint);
    }
  }
  if (!series.length) {
    return preserve();
  }
  const updates: LegacyWorkerPromptUpdate[] = [];
  let preservedIntervals = 0;
  let previousEnd = 0;
  for (const { points, end } of series) {
    const [first, ...remaining] = points;
    preservedIntervals += chain.slice(previousEnd, first.index).some(hasUnresolvedProjection)
      ? 1
      : 0;
    previousEnd = end;
    if (!points.some((point) => point.prefix !== point.renderedPrefix)) {
      preservedIntervals +=
        chain.slice(first.index + 1, end).some(hasUnsupportedProjection) ||
        chain.slice((remaining.at(-1) ?? first).index + 1, end).some(hasUnresolvedProjection)
          ? 1
          : 0;
      continue;
    }
    const repairs: Repair[] = [];
    let valid =
      first.prefix === first.renderedPrefix &&
      first.data.restart === true &&
      points.every(
        (point) =>
          point.prefix === first.prefix &&
          point.routeKey === first.routeKey &&
          point.data.historyId === first.data.historyId &&
          point.data.historyId === point.historyBoundaryId &&
          !Object.hasOwn(point.data, "permissionNotice"),
      ) &&
      !chain.slice(first.index + 1, end).some((entry) => entry.event.hasPromptUpdate === true);
    let before = first;
    for (const point of remaining) {
      if (before.renderedPrefix === point.renderedPrefix) {
        valid &&= !chain.slice(before.index + 1, point.index).some(hasUnresolvedProjection);
      } else {
        const repair = planInterval(chain, before, point);
        if (repair) {
          repairs.push(repair);
        } else {
          valid = false;
        }
      }
      before = point;
    }
    valid &&= !chain.slice(before.index + 1, end).some(hasUnresolvedProjection);
    if (end < chain.length && repairs.some((repair) => repair.ambiguousHook)) {
      valid = false;
    }
    if (!valid || !repairs.length) {
      preservedIntervals += Math.max(1, points.length - 1);
      continue;
    }
    for (const repair of repairs) {
      updates.push(repair.update);
    }
    for (const point of points) {
      if (point.prefix !== point.renderedPrefix) {
        updates.push({ seq: point.entry.seq, kind: "checkpoint" });
      }
    }
  }
  preservedIntervals += chain.slice(previousEnd).some(hasUnresolvedProjection) ? 1 : 0;
  return {
    updates: updates.toSorted((a, b) => a.seq - b.seq),
    preservedIntervals,
  };
}

export function applyLegacyWorkerPromptUpdate(
  event: unknown,
  update: LegacyWorkerPromptUpdate,
): string {
  if (!isRecord(event)) {
    throw new Error("Transcript repair row is unavailable");
  }
  if (update.kind === "checkpoint") {
    if (
      !isRecord(event.data) ||
      typeof event.data.prefix !== "string" ||
      event.data.hash !== sha256Hex(event.data.prefix) ||
      typeof event.data.renderedPrefix !== "string"
    ) {
      throw new Error("Transcript repair checkpoint is unavailable");
    }
    event.data.renderedPrefix = event.data.prefix;
  } else {
    const message = event.message;
    const metadata = isRecord(message) ? message["__openclaw"] : undefined;
    if (!isRecord(metadata) || !isRecord(metadata.modelPromptProjection)) {
      throw new Error("Transcript repair projection is unavailable");
    }
    if (update.remove) {
      delete metadata.modelPromptProjection;
    } else {
      const projection = metadata.modelPromptProjection;
      if (typeof projection.text !== "string") {
        throw new Error("Transcript repair projection is unavailable");
      }
      projection.text = projection.text.slice(0, -update.suffixLength);
    }
  }
  return JSON.stringify(event);
}
