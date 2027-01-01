import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  projectPlacedBackgroundResultMessage,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { iterateSessionContextEntries } from "../../../packages/agent-core/src/harness/session/session.js";
import {
  extractToolCallsFromAssistant,
  extractToolResultId,
} from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { derivePromptTokens, normalizeUsage } from "../../agents/usage.js";
import { projectModelContextMessages } from "../../shared/model-context-message.js";
import type {
  SessionParentForkDecision,
  ForkSessionFromParentTranscriptParams,
  SessionTranscriptBoundedActiveContext,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import { findSessionTranscriptHeader, isIndexedSessionEntry } from "./session-entry-codec.js";
import { normalizeSessionContextEntryBoundaries } from "./session-entry-navigation.js";
import { isRetiredCompactionReplay } from "./session-model-context-entry.js";
import { findLastCompletedForkIndex } from "./session-parent-fork-completion.js";
import {
  createSessionTranscriptHeader,
  isPrivateTranscriptHeader,
  markPrivateTranscriptHeader,
} from "./transcript-header.js";
import {
  isSessionTranscriptLeafControl,
  mergeSessionTranscriptVisiblePathWithOpaqueAppendPath,
  relinkSelectedTranscriptEntry,
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";
import type { SessionEntry } from "./types.js";
import { resolveFreshSessionTotalTokens } from "./types.js";
import { MIN_READABLE_SESSION_VERSION } from "./version.js";

export type ParentForkSourceTranscript = {
  appendMode?: "side";
  appendParentId: string | null;
  branchEntries: TranscriptEvent[];
  contextOnly?: true;
  storedFields?: ReadonlyMap<string, Record<string, unknown>>;
  cwd?: string;
  version: number;
  labelsToWrite: Array<{ targetId: string; label?: string; timestamp?: string }>;
  leafId: string | null;
  preserveLeafControl: boolean;
  privateSession: boolean;
};

const DEFAULT_PARENT_FORK_MAX_TOKENS = 100_000;

export function planParentForkDecision(
  parentEntry: SessionEntry,
  transcriptEstimate?: number,
  options: { maxTokens?: number; preferTranscriptEstimate?: boolean } = {},
): SessionParentForkDecision {
  const maxTokens =
    normalizePositiveTokenCount(options.maxTokens) ?? DEFAULT_PARENT_FORK_MAX_TOKENS;
  const parentTokens = options.preferTranscriptEstimate
    ? transcriptEstimate
    : normalizePositiveTokenCount(
        Math.max(resolveFreshSessionTotalTokens(parentEntry) ?? 0, transcriptEstimate ?? 0),
      );
  if (typeof parentTokens === "number" && parentTokens > maxTokens) {
    return {
      status: "skip",
      reason: "parent-too-large",
      maxTokens,
      parentTokens,
      message:
        `Parent context is too large to fork (${parentTokens}/${maxTokens} tokens); ` +
        "starting with isolated context instead.",
    };
  }
  return {
    status: "fork",
    maxTokens,
    ...(typeof parentTokens === "number" ? { parentTokens } : {}),
  };
}

/** Context size recorded on an entry: 0 if unusable, null if it says the size is unknown. */
export function readParentForkUsage(event: { id?: unknown; message?: unknown; usage?: unknown }) {
  const message = isRecord(event.message) ? event.message : undefined;
  const usageRaw = [message?.usage, event.usage].find(isRecord);
  if (!usageRaw || message?.excludeFromContext === true) {
    return undefined;
  }
  const contextUsage = readTranscriptContextUsage(usageRaw);
  if (contextUsage) {
    return contextUsage.state === "available" ? contextUsage.totalTokens : null;
  }
  if (message?.api === "cli") {
    return null;
  }
  const usage = normalizeUsage(usageRaw);
  const promptTokens = normalizePositiveTokenCount(
    derivePromptTokens({
      input: usage?.input,
      cacheRead: usage?.cacheRead,
      cacheWrite: usage?.cacheWrite,
    }),
  );
  return promptTokens === undefined
    ? 0
    : promptTokens + (normalizePositiveTokenCount(usage?.output) ?? 0);
}

export function isConfirmedForkCompaction(parent: SessionEntry, event: unknown): boolean {
  if (
    (parent.compactionCount ?? 0) < 1 ||
    !isRecord(event) ||
    event.type !== "message" ||
    !isRecord(event.message)
  ) {
    return false;
  }
  const { message } = event;
  const { details } = message;
  const usage = isRecord(message.usage) ? message.usage.contextUsage : undefined;
  const current = resolveFreshSessionTotalTokens(parent);
  return (
    current !== undefined &&
    current > 0 &&
    Number.isSafeInteger(current) &&
    message.role === "custom" &&
    message.customType === "openclaw.context-compaction" &&
    message.excludeFromContext === true &&
    isRecord(details) &&
    details.kind === "context_compaction" &&
    details.backend === "codex-app-server" &&
    typeof details.threadId === "string" &&
    typeof details.turnId === "string" &&
    typeof details.itemId === "string" &&
    event.id ===
      `codex-context-compaction:${details.threadId}:${details.turnId}:${details.itemId}` &&
    event.id === message.idempotencyKey &&
    isRecord(usage) &&
    usage.state === "available" &&
    usage.promptTokens === current &&
    usage.totalTokens === current
  );
}

export function estimateParentForkPromptTokens(
  source: Pick<ParentForkSourceTranscript, "branchEntries" | "storedFields"> | null,
  readEvent: (event: TranscriptEvent) => TranscriptEvent = (event) => event,
  measureSelectedHistory = false,
): number | undefined {
  return source
    ? measureParentForkPrompt(source, readEvent, measureSelectedHistory).tokens
    : undefined;
}

/** `bound` also covers the size by bytes, which decides once a later reply hides recorded usage. */
export function measureParentForkPrompt(
  source: Pick<ParentForkSourceTranscript, "branchEntries" | "storedFields">,
  readEvent: (event: TranscriptEvent) => TranscriptEvent = (event) => event,
  measureSelectedHistory = false,
): { tokens: number | undefined; bound: number } {
  let byteEstimate = 0;
  let latestUsageEstimate: number | undefined;
  let trailingBytes = 0;
  for (const { event, context, placed } of selectParentForkTokenEstimateEvents(
    source.branchEntries,
    readEvent,
  )) {
    if (
      context !== "reset-retained" &&
      isRecord(event) &&
      isRecord(event.message) &&
      event.message.excludeFromContext === true
    ) {
      continue;
    }
    let contextEvent = event;
    if (isRecord(event) && isRecord(event.message)) {
      let message = event.message;
      if (
        isIndexedSessionEntry(event) &&
        event.type === "message" &&
        event.message.role === "assistant" &&
        isRetiredCompactionReplay(event.message.providerReplay)
      ) {
        const { providerReplay: _retired, ...rest } = event.message;
        message = rest;
      }
      contextEvent = { ...event, message: projectModelContextMessages([message])[0] };
    }
    if (source.storedFields && isRecord(contextEvent) && typeof contextEvent.id === "string") {
      contextEvent = { ...contextEvent, ...source.storedFields.get(contextEvent.id) };
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(contextEvent)) + 1;
    byteEstimate += serializedBytes;
    if (measureSelectedHistory || placed || context !== "current" || !isRecord(event)) {
      if (latestUsageEstimate !== undefined) {
        trailingBytes += serializedBytes;
      }
      continue;
    }
    const usage = readParentForkUsage(event);
    if (usage === undefined) {
      trailingBytes += serializedBytes;
    } else if (usage !== 0) {
      latestUsageEstimate = usage ?? undefined;
      trailingBytes = 0;
    }
  }
  const byBytes = Math.ceil(byteEstimate / 4);
  const byUsage =
    latestUsageEstimate === undefined
      ? undefined
      : latestUsageEstimate + Math.ceil(trailingBytes / 4);
  return {
    tokens: normalizePositiveTokenCount(byUsage ?? byBytes),
    bound: Math.max(byUsage ?? 0, byBytes),
  };
}

function* selectParentForkTokenEstimateEvents(
  branch: readonly TranscriptEvent[],
  readEvent: (event: TranscriptEvent) => TranscriptEvent,
): Generator<{
  event: TranscriptEvent;
  context: "current" | "retained" | "reset-retained" | "opaque";
  placed?: boolean;
}> {
  if (branch.some((entry) => readBackgroundResultPlacement(entry))) {
    for (const { entry, placement, context } of iterateSessionContextEntries(
      branch.filter(isIndexedSessionEntry),
    )) {
      const hydrated = readEvent(entry);
      const hydratedPlacement = placement ? readEvent(placement) : undefined;
      yield {
        event:
          isRecord(hydratedPlacement) &&
          isIndexedSessionEntry(hydrated) &&
          hydrated.type === "message"
            ? {
                ...hydratedPlacement,
                type: "message",
                message: projectPlacedBackgroundResultMessage(hydrated.message),
              }
            : hydrated,
        context,
        placed: placement !== undefined,
      };
    }
    return;
  }
  if (
    !branch.some(
      (event) => isRecord(event) && (event.type === "compaction" || event.type === "reset"),
    )
  ) {
    for (const event of branch) {
      yield { event: readEvent(event), context: "current" };
    }
    return;
  }
  const indexedEntries = branch.filter(isIndexedSessionEntry);
  const selected = Array.from(iterateSessionContextEntries(indexedEntries));
  const boundary = selected[0]?.entry;
  if (boundary?.type !== "compaction" && boundary?.type !== "reset") {
    for (const event of branch) {
      yield { event: readEvent(event), context: "current" };
    }
    return;
  }
  const contexts = new Map(selected.map(({ entry, context }) => [entry.id, context]));
  const indexedIds = new Set(indexedEntries.map((entry) => entry.id));
  const boundaryIndex = branch.findIndex((entry) => isRecord(entry) && entry.id === boundary.id);
  for (const [index, event] of branch.entries()) {
    const context =
      isRecord(event) && typeof event.id === "string" ? contexts.get(event.id) : undefined;
    if (context) {
      yield { event: readEvent(event), context };
    } else if (
      index > boundaryIndex &&
      (!isRecord(event) || typeof event.id !== "string" || !indexedIds.has(event.id))
    ) {
      yield { event: readEvent(event), context: "opaque" };
    }
  }
}

function normalizePositiveTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function readTranscriptContextUsage(
  usageRaw: Record<string, unknown>,
): { state: "available"; totalTokens: number } | { state: "unavailable" } | undefined {
  const contextUsage = usageRaw.contextUsage;
  if (!isRecord(contextUsage)) {
    return undefined;
  }
  if (contextUsage.state === "unavailable") {
    return { state: "unavailable" };
  }
  if (contextUsage.state !== "available") {
    return undefined;
  }
  const totalTokens = normalizePositiveTokenCount(contextUsage.totalTokens);
  return totalTokens === undefined ? undefined : { state: "available", totalTokens };
}

export function resolveParentForkSourceTranscript(
  fileEntries: readonly TranscriptEvent[],
  forkFrom?: "last-completed",
  labels?: Iterable<TranscriptEvent>,
): ParentForkSourceTranscript | null {
  if (fileEntries.length === 0) {
    return null;
  }
  const header = findSessionTranscriptHeader(fileEntries);
  const entries = fileEntries.filter((entry) => !(isRecord(entry) && entry.type === "session"));
  const tree = scanSessionTranscriptTree(entries);
  const visiblePath = selectSessionTranscriptTreePathNodes(tree, tree.leafId);
  const appendPath = selectSessionTranscriptTreePathNodes(tree, tree.appendParentId);
  const mergedPath = mergeSessionTranscriptVisiblePathWithOpaqueAppendPath({
    visiblePath,
    appendPath,
    appendParentId: tree.appendParentId,
  });
  const visibleBranchEntries = normalizeSessionContextEntryBoundaries(
    mergedPath.nodes.flatMap((node) =>
      isRecord(node.entry)
        ? [relinkSelectedTranscriptEntry(node.entry, node.selectedParentId)]
        : [],
    ),
    tree.nodes,
  );
  let branchEntries =
    forkFrom === "last-completed"
      ? visibleBranchEntries.slice(0, findLastCompletedForkIndex(visibleBranchEntries) + 1)
      : visibleBranchEntries;
  if (forkFrom === "last-completed" && !hasForkHistory(branchEntries, forkFrom)) {
    branchEntries = [];
  }
  const pathEntryIds = new Set(
    branchEntries.flatMap((entry) =>
      isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [],
    ),
  );
  const lastLeafUpdateNode = tree.nodes.findLast((node) => node.leafId !== undefined);
  const lastBranchEntry = branchEntries.at(-1);
  const lastBranchEntryId =
    isRecord(lastBranchEntry) && typeof lastBranchEntry.id === "string" ? lastBranchEntry.id : null;
  return {
    appendParentId: forkFrom === "last-completed" ? lastBranchEntryId : mergedPath.appendParentId,
    ...(forkFrom !== "last-completed" && lastLeafUpdateNode?.appendMode
      ? { appendMode: lastLeafUpdateNode.appendMode }
      : {}),
    branchEntries,
    cwd: typeof header?.cwd === "string" ? header.cwd : undefined,
    version: header?.version ?? MIN_READABLE_SESSION_VERSION,
    labelsToWrite: selectForkLabels(labels ?? entries, pathEntryIds),
    leafId: forkFrom === "last-completed" ? lastBranchEntryId : tree.leafId,
    preserveLeafControl:
      forkFrom !== "last-completed" && isSessionTranscriptLeafControl(lastLeafUpdateNode?.entry),
    privateSession: isPrivateTranscriptHeader(header),
  };
}

function selectForkLabels(entries: Iterable<TranscriptEvent>, copiedIds: ReadonlySet<string>) {
  const latest = new Map<string, ParentForkSourceTranscript["labelsToWrite"][number]>();
  for (const entry of entries) {
    if (!isIndexedSessionEntry(entry)) {
      continue;
    }
    latest.delete(entry.id);
    if (entry.type === "label" && copiedIds.has(entry.targetId)) {
      const { targetId, timestamp } = entry;
      const label = entry.label || undefined;
      if (copiedIds.has(entry.id)) {
        latest.delete(targetId);
      } else {
        latest.set(targetId, { targetId, label, timestamp });
      }
    }
  }
  return [...latest.values()];
}

function readForkContextEvents(
  snapshot: SessionTranscriptBoundedActiveContext,
): (Pick<ParentForkSourceTranscript, "storedFields"> & { events: TranscriptEvent[] }) | null {
  const lastBoundary = snapshot.events.findLast(
    (event) => isRecord(event) && (event.type === "compaction" || event.type === "reset"),
  );
  const prefixes = new Map(
    snapshot.cacheTtlProjectionPrefixes?.flatMap(({ anchorIds, entries }) =>
      anchorIds.map((id) => [id, entries.filter((entry) => entry.type !== "reset")] as const),
    ),
  );
  const omitted = new Set(
    snapshot.events
      .slice(0, lastBoundary ? snapshot.events.indexOf(lastBoundary) : 0)
      .filter(
        (event) =>
          isRecord(event) &&
          event.type === "custom" &&
          event.customType === "openclaw.system-prompt",
      ),
  );
  const ids = new Set(
    snapshot.events.flatMap((event) =>
      isRecord(event) && typeof event.id === "string" && !omitted.has(event) ? [event.id] : [],
    ),
  );
  for (const event of snapshot.events.filter(isIndexedSessionEntry)) {
    if (event.type === "label" && !ids.has(event.targetId) && ids.delete(event.id)) {
      omitted.add(event);
    }
  }
  const linked: TranscriptEvent[] = [];
  const storedFields = new Map<string, Record<string, unknown>>();
  let boundaryCount = 0;
  let parentId: string | null = null;
  const link = (entry: Record<string, unknown>) => {
    const child: Record<string, unknown> = { ...entry, parentId };
    delete child.appendMode;
    linked.push(child);
    parentId = typeof entry.id === "string" ? entry.id : parentId;
    return child;
  };
  for (const event of snapshot.events) {
    if (!isRecord(event) || event.type === "session" || typeof event.id !== "string") {
      linked.push(event);
      continue;
    }
    for (const entry of prefixes.get(event.id) ?? []) {
      link(entry);
    }
    if (omitted.has(event)) {
      continue;
    }
    const selected = relinkSelectedTranscriptEntry(
      event,
      snapshot.parents.get(event.id) ??
        (typeof event.parentId === "string" ? event.parentId : null),
    );
    const child = link(selected);
    boundaryCount += Number(event.type === "compaction" || event.type === "reset");
    if (
      event.type === "custom" &&
      event.customType === "openclaw.system-prompt" &&
      isRecord(event.data) &&
      typeof event.data.boundaryCount === "number" &&
      isRecord(lastBoundary) &&
      event.data.historyId === lastBoundary.id
    ) {
      child.data = { ...event.data, boundaryCount };
    }
    if (
      (event.type === "compaction" || event.type === "reset") &&
      typeof event.firstKeptEntryId === "string" &&
      !ids.has(event.firstKeptEntryId)
    ) {
      const range = snapshot.firstKeptRanges.get(event.id);
      const firstKept =
        range &&
        snapshot.events
          .slice(range.startIndex, range.endIndex)
          .filter(isIndexedSessionEntry)
          .find((entry) => !omitted.has(entry));
      if (!firstKept && event === lastBoundary) {
        return null;
      }
      child.firstKeptEntryId = firstKept?.id ?? event.id;
    }
    storedFields.set(
      event.id,
      Object.fromEntries(Object.entries(selected).filter(([key, value]) => child[key] !== value)),
    );
  }
  return { events: linked, storedFields };
}

export function resolveParentForkContextSource(
  snapshot: SessionTranscriptBoundedActiveContext,
  labels?: Iterable<TranscriptEvent>,
): ParentForkSourceTranscript | null {
  const context = snapshot.requiresFullFork ? null : readForkContextEvents(snapshot);
  const source = context && resolveParentForkSourceTranscript(context.events, undefined, labels);
  return source && { ...source, contextOnly: true, storedFields: context.storedFields };
}

function hasForkHistory(entries: readonly TranscriptEvent[], mode: "current" | "last-completed") {
  return entries.some(
    (entry) =>
      isRecord(entry) &&
      entry.type === "message" &&
      isRecord(entry.message) &&
      (entry.message.role === "assistant" || (mode === "current" && entry.message.role === "user")),
  );
}

function generateEntryId(existingIds: Set<string>): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = randomUUID().slice(0, 8);
    if (!existingIds.has(id)) {
      existingIds.add(id);
      return id;
    }
  }
  const id = randomUUID();
  existingIds.add(id);
  return id;
}

export function hasCommittedParentFork(existing: unknown, expected: unknown): boolean {
  if (existing === undefined) {
    return false;
  }
  if (
    isRecord(existing) &&
    isRecord(expected) &&
    existing.type === "session" &&
    existing.id === expected.id &&
    typeof existing.parentSession === "string" &&
    existing.parentSession === expected.parentSession
  ) {
    return true;
  }
  throw new Error("Parent fork target already contains another transcript");
}

export function buildForkedChildTranscriptEvents(params: {
  parentSessionFile: string;
  source: ParentForkSourceTranscript;
  targetSessionId: string;
}): TranscriptEvent[] {
  const keepHistory =
    params.source.contextOnly ||
    params.source.preserveLeafControl ||
    hasForkHistory(params.source.branchEntries, "current");
  const base = {
    ...createSessionTranscriptHeader({
      cwd: params.source.cwd,
      sessionId: params.targetSessionId,
      version: keepHistory ? params.source.version : undefined,
    }),
    parentSession: params.parentSessionFile,
  };
  const header = params.source.privateSession ? markPrivateTranscriptHeader(base) : base;
  if (!keepHistory) {
    return [header];
  }

  const pathEntryIds = new Set(
    params.source.branchEntries.flatMap((entry) =>
      isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [],
    ),
  );
  const lastPathEntry = params.source.branchEntries.at(-1);
  const lastPathEntryId =
    isRecord(lastPathEntry) && typeof lastPathEntry.id === "string" ? lastPathEntry.id : null;
  const pendingResults: TranscriptEvent[] = [];
  let forkLeafId = params.source.leafId;
  const completed = new Set<string>();
  const visiblePath = selectSessionTranscriptTreePathNodes(
    scanSessionTranscriptTree(params.source.branchEntries),
    params.source.leafId,
  );
  for (const { entry } of visiblePath.toReversed()) {
    if (!isIndexedSessionEntry(entry)) {
      continue;
    }
    if (entry.type === "reset" || entry.type === "compaction" || entry.type === "branch_summary") {
      break;
    }
    if (entry.type !== "message") {
      continue;
    }
    const message = entry.message;
    if (message.role === "toolResult") {
      const id = extractToolResultId(message);
      if (id) {
        completed.add(id);
      }
      continue;
    }
    if (
      message.role === "assistant" &&
      message.stopReason !== "error" &&
      message.stopReason !== "aborted"
    ) {
      for (const call of extractToolCallsFromAssistant(message)) {
        if (completed.has(call.id)) {
          continue;
        }
        const id = generateEntryId(pathEntryIds);
        const timestamp = Date.now();
        pendingResults.push({
          type: "message",
          id,
          parentId: forkLeafId,
          timestamp: new Date(timestamp).toISOString(),
          message: {
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name ?? "unknown",
            content: [
              {
                type: "text",
                text: "The parent session's result for this tool call was not available when this conversation was forked.",
              },
            ],
            isError: false,
            timestamp,
          },
        });
        forkLeafId = id;
      }
    }
    break;
  }
  let parentId = pendingResults.length ? forkLeafId : lastPathEntryId;
  const labelEntries = params.source.labelsToWrite.map(({ targetId, label, timestamp }) => {
    const entry = {
      type: "label",
      id: generateEntryId(pathEntryIds),
      parentId,
      timestamp,
      targetId,
      label,
    };
    parentId = entry.id;
    return entry;
  });
  const leafEntry = params.source.preserveLeafControl
    ? {
        type: "leaf",
        id: generateEntryId(pathEntryIds),
        parentId,
        timestamp: new Date().toISOString(),
        targetId: forkLeafId,
        appendParentId: params.source.appendParentId,
        ...(params.source.appendMode ? { appendMode: params.source.appendMode } : {}),
      }
    : null;
  return [
    { ...header, ...(lastPathEntryId ? { inheritedThrough: [lastPathEntryId] } : {}) },
    ...params.source.branchEntries,
    ...pendingResults,
    ...labelEntries,
    ...(leafEntry ? [leafEntry] : []),
  ];
}

export function resolveParentForkLimitDecision(
  params: Pick<
    ForkSessionFromParentTranscriptParams,
    "enforceTokenLimit" | "forkFrom" | "maxTokens" | "parentEntry"
  > & { contextOnly?: boolean },
  source: ParentForkSourceTranscript,
  readEvent: (event: TranscriptEvent) => TranscriptEvent = (event) => event,
): Extract<SessionParentForkDecision, { status: "skip" }> | undefined {
  if (!params.enforceTokenLimit) {
    return undefined;
  }
  const last = source.branchEntries.at(-1);
  const measureSelectedHistory =
    params.contextOnly === true &&
    !params.forkFrom &&
    last !== undefined &&
    isConfirmedForkCompaction(params.parentEntry, readEvent(last));
  const decision = planParentForkDecision(
    params.parentEntry,
    estimateParentForkPromptTokens(source, readEvent, measureSelectedHistory),
    {
      maxTokens: params.maxTokens,
      preferTranscriptEstimate: params.forkFrom === "last-completed",
    },
  );
  return decision.status === "skip" ? decision : undefined;
}
