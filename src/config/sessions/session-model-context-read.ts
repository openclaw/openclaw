import type { SessionTreeEntry } from "@openclaw/agent-core";
import {
  isPendingBackgroundResultMessage,
  projectPlacedBackgroundResultMessage,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { iterateSessionContextEntries } from "../../../packages/agent-core/src/harness/session/session.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import { readCacheTtlCheckpoint } from "../../agents/embedded-agent-runner/cache-ttl-checkpoint.js";
import { createReplayAnswerPredicate } from "../../agents/embedded-agent-runner/replay-history-sanitization.js";
import { isSteeredTurnInput } from "../../sessions/user-turn-transcript.metadata.js";
import { isSilentAssistantTranscriptMessage } from "../../shared/chat-message-content.js";
import {
  handoffRecord,
  isLateMedia,
  startsHandoffGroup,
  readHandoffAnchor,
} from "../../shared/context-handoff-anchor.js";
import type { TranscriptEvent } from "./session-accessor.types.js";
import type {
  SessionModelContextLimits,
  SessionTranscriptModelContext,
} from "./session-history-read.types.js";
import { isRetiredCompactionReplay } from "./session-model-context-entry.js";
import {
  selectBoundedModelRequests,
  type ContextEntry,
  type ModelContextRequest,
  type ModelContextPrefix,
} from "./session-model-context-window.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";

export function collectSessionModelContextRequests(entries: ContextEntry[]): ModelContextRequest[] {
  const requests: ModelContextRequest[] = [];
  for (const { entry, placement } of iterateSessionContextEntries(entries)) {
    const omitCheckpoint =
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      isRetiredCompactionReplay(entry.message.providerReplay);
    requests.push({ entry, ...(placement ? { placement } : {}), omitCheckpoint });
  }
  return requests;
}

export function collectSessionPendingBackgroundResultRequests(
  entries: ContextEntry[],
): ModelContextRequest[] {
  const pending = new Map<string, ModelContextRequest>();
  for (const entry of entries) {
    if (entry.type === "reset" || entry.type === "branch_summary") {
      pending.clear();
    }
    if (entry.type === "message" && isPendingBackgroundResultMessage(entry.message)) {
      pending.set(entry.id, { entry, omitCheckpoint: false });
    }
    for (const id of readBackgroundResultPlacement(entry)?.resultEntryIds ?? []) {
      pending.delete(id);
    }
  }
  return [...pending.values()];
}

function missingHandoffGoal(
  requests: readonly ModelContextRequest[],
  selected: readonly ModelContextRequest[],
  payloads: ReadonlyMap<ContextEntry, SessionTreeEntry>,
  limits: SessionModelContextLimits,
  prefix?: ModelContextPrefix,
): { group: ModelContextRequest[]; marker: ModelContextRequest } | undefined {
  const boundary =
    selected.find(({ entry }) => entry.type === "reset" || entry.type === "compaction")?.entry
      .seq ?? -1;
  let route: string | undefined;
  let answers: ReturnType<typeof createReplayAnswerPredicate> | undefined;
  for (let index = selected.length - 1; index >= 0; index--) {
    const source = selected[index]!.entry;
    if (source.seq <= boundary) {
      break;
    }
    const row = payloads.get(source);
    if (
      row?.type !== "message" ||
      row.message.role !== "assistant" ||
      isTranscriptArtifactProvider(row.message.provider)
    ) {
      continue;
    }
    const message = row.message;
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      answers ??= createReplayAnswerPredicate(
        selected.flatMap(({ entry }) => {
          const payload = payloads.get(entry);
          return payload?.type === "message" ? [payload.message] : [];
        }),
      );
      if (!answers(message)) {
        continue;
      }
    }
    const current = `${message.provider}/${message.model}`;
    if (route && current !== route) {
      break;
    }
    route = current;
    const record = handoffRecord(message);
    if (!record) {
      continue;
    }
    const anchor = readHandoffAnchor(message);
    if (record.idle || !anchor || anchor.goalEntryIds.length >= limits.maxEvents) {
      break;
    }
    const ids = anchor.goalEntryIds;
    const byId = new Map(requests.map(({ entry }) => [entry.id, entry]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length && prefix?.resolve) {
      for (const entry of prefix.resolve(missing)) {
        byId.set(entry.id, entry);
      }
    }
    const group: ModelContextRequest[] = [];
    let previous = -1;
    for (const id of ids) {
      const entry = byId.get(id);
      if (
        !entry ||
        entry.seq <= previous ||
        entry.seq >= source.seq ||
        (group.length === 0 && payloads.has(entry)) ||
        !(
          (entry.type === "message" && entry.message.role === "user") ||
          (group.length &&
            entry.type === "custom_message" &&
            entry.customType === "openclaw.runtime-context")
        )
      ) {
        return undefined;
      }
      previous = entry.seq;
      group.push({ entry, omitCheckpoint: false });
    }
    return { group, marker: selected[index]! };
  }
  return undefined;
}

function reserveHandoffGoal(
  window: ModelContextRequest[],
  { group, marker }: { group: ModelContextRequest[]; marker: ModelContextRequest },
  payloads: ReadonlyMap<ContextEntry, SessionTreeEntry>,
  readSizes: (requests: readonly ModelContextRequest[]) => Map<ContextEntry, number>,
  limits: SessionModelContextLimits,
) {
  const pinned = new Set(group.map(({ entry }) => entry));
  const selected = window.filter(({ entry }) => !pinned.has(entry));
  const completeSuffix = (rows: ModelContextRequest[]) => {
    const first = rows.find(({ entry }) => entry.type !== "compaction" && entry.type !== "reset");
    const row = first && payloads.get(first.entry);
    return row?.type === "message" && startsHandoffGroup(row.message) ? rows : undefined;
  };
  const sizes = readSizes([...selected, ...group]);
  const bytes = (rows: ModelContextRequest[]) =>
    rows.reduce((sum, { entry }) => sum + sizes.get(entry)!, 0);
  const maxBytes = limits.maxBytes - bytes(group);
  const maxEvents = limits.maxEvents - group.length;
  if (selected.length <= maxEvents && bytes(selected) <= maxBytes) {
    return completeSuffix(selected);
  }
  const marked = payloads.get(marker.entry);
  if (marked?.type !== "message" || marked.message.role !== "assistant") {
    return undefined;
  }
  const route = marked.message;
  const answers = createReplayAnswerPredicate(
    selected.flatMap(({ entry }) => {
      const row = payloads.get(entry);
      return row?.type === "message" ? [row.message] : [];
    }),
  );
  const requestBefore = (end: number) =>
    selected.slice(0, end).findLastIndex(({ entry }) => {
      const row = payloads.get(entry);
      return (
        row?.type === "message" &&
        row.message.role === "user" &&
        !isLateMedia(row.message) &&
        !isSteeredTurnInput(row.message)
      );
    });
  const opening = requestBefore(selected.indexOf(marker));
  if (opening < 0) {
    return undefined;
  }
  const previous = selected.slice(0, opening).findLastIndex(({ entry }) => {
    const row = payloads.get(entry);
    return (
      row?.type === "message" &&
      row.message.role === "assistant" &&
      !isTranscriptArtifactProvider(row.message.provider) &&
      (row.message.provider !== route.provider || row.message.model !== route.model) &&
      !isSilentAssistantTranscriptMessage(row.message) &&
      answers(row.message)
    );
  });
  if (previous < 0) {
    return undefined;
  }
  const start = requestBefore(previous);
  if (start < 0) {
    return undefined;
  }
  const required = selected.filter(
    ({ entry }, index) => index >= start || entry.type === "compaction" || entry.type === "reset",
  );
  if (required.length > maxEvents || bytes(required) > maxBytes) {
    return undefined;
  }
  try {
    const retained = selectBoundedModelRequests(selected, readSizes, { maxBytes, maxEvents });
    const keep = new Set(retained);
    return required.every((request) => keep.has(request)) ? completeSuffix(retained) : undefined;
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return undefined;
  }
}

export function projectSessionModelContext(
  {
    header,
    entries: branchEntries,
    readModelEntries,
    readModelEntrySizes,
    version,
    prepared,
  }: {
    prepared?: { requests: ModelContextRequest[]; prefix: ModelContextPrefix };
    header: TranscriptEvent;
    entries: ContextEntry[];
    version: SessionTranscriptContextVersion;
    readModelEntries: (
      requests: readonly ModelContextRequest[],
    ) => Map<ContextEntry, SessionTreeEntry>;
    readModelEntrySizes: (requests: readonly ModelContextRequest[]) => Map<ContextEntry, number>;
  },
  limits?: SessionModelContextLimits,
): SessionTranscriptModelContext {
  let entries = branchEntries;
  const requests = prepared?.requests ?? collectSessionModelContextRequests(entries);
  const pending = collectSessionPendingBackgroundResultRequests(entries);
  const pendingBytes =
    limits && pending.length
      ? [...readModelEntrySizes(pending).values()].reduce((total, bytes) => total + bytes, 0)
      : 0;
  if (limits && pendingBytes > limits.maxBytes) {
    throw new RangeError("Required background result payload exceeds the model-context limit");
  }
  let selected = limits
    ? selectBoundedModelRequests(
        requests,
        readModelEntrySizes,
        { ...limits, maxBytes: limits.maxBytes - pendingBytes },
        prepared?.prefix,
      )
    : requests;
  const payloads = readModelEntries(pending.length ? [...selected, ...pending] : selected);
  if (
    limits &&
    !limits.toolResultOverflow &&
    (selected.length < requests.length || prepared?.prefix.count)
  ) {
    const pin = missingHandoffGoal(requests, selected, payloads, limits, prepared?.prefix);
    if (pin) {
      const retained = reserveHandoffGoal(selected, pin, payloads, readModelEntrySizes, {
        ...limits,
        maxBytes: limits.maxBytes - pendingBytes,
      });
      const restored = retained && readModelEntries(pin.group);
      if (
        retained &&
        restored &&
        pin.group.every(({ entry }, index) => {
          const row = restored.get(entry);
          return row?.type === "message"
            ? row.message.role === "user" && (index === 0 || isLateMedia(row.message))
            : row?.type === "custom_message";
        })
      ) {
        const extra = pin.group
          .map(({ entry }) => entry)
          .filter((entry) => !entries.includes(entry));
        if (extra.length) {
          entries = [...extra, ...entries].toSorted((a, b) => a.seq - b.seq);
        }
        const keep = new Set(retained);
        for (const request of selected) {
          if (!keep.has(request)) {
            payloads.delete(request.entry);
          }
        }
        selected = [...pin.group, ...retained];
        for (const [entry, payload] of restored) {
          payloads.set(entry, payload);
        }
      }
    }
  }
  if (!limits) {
    for (const entry of entries.toReversed()) {
      if (entry.type === "reset") {
        break;
      }
      if (entry.type !== "custom" || entry.customType !== "openclaw.cache-ttl") {
        continue;
      }
      const checkpoint = readModelEntries([{ entry, omitCheckpoint: false }]).get(entry);
      if (checkpoint) {
        payloads.set(entry, checkpoint);
        if (readCacheTtlCheckpoint([checkpoint])) {
          break;
        }
      }
    }
  }
  const placedSources = new Set<ContextEntry>();
  const placements = new Map<ContextEntry, SessionTreeEntry[]>();
  for (const { entry, placement } of selected) {
    if (!placement) {
      continue;
    }
    const payload = payloads.get(entry);
    if (payload?.type !== "message") {
      throw new Error("Background result placement payload was not hydrated");
    }
    placedSources.add(entry);
    const projected = {
      ...payload,
      message: projectPlacedBackgroundResultMessage(payload.message),
    };
    const results = placements.get(placement);
    if (results) {
      results.push(projected);
    } else {
      placements.set(placement, [projected]);
    }
  }
  const placedPayload = (entry: ContextEntry): SessionTreeEntry[] | undefined =>
    placements.get(entry) ?? (placedSources.has(entry) ? [] : undefined);
  let contextEntries: SessionTreeEntry[];
  if (limits) {
    const model = entries.findLast(
      (entry) =>
        (entry.type === "model_change" && !isTranscriptArtifactProvider(entry.provider)) ||
        (entry.type === "message" &&
          entry.message.role === "assistant" &&
          !isTranscriptArtifactProvider(entry.message.provider)),
    );
    const thinking = entries.findLast((entry) => entry.type === "thinking_level_change");
    const detached = entries.flatMap((entry) => {
      const placed = placedPayload(entry);
      if (placed) {
        return placed;
      }
      const payload = payloads.get(entry);
      if (payload) {
        return [payload];
      }
      if (entry === thinking || (entry === model && entry.type === "model_change")) {
        return [{ ...entry }];
      }
      if (entry === model && entry.type === "message" && entry.message.role === "assistant") {
        return [
          {
            type: "model_change" as const,
            id: entry.id,
            parentId: entry.parentId,
            timestamp: entry.timestamp,
            provider: entry.message.provider,
            modelId: entry.message.model,
          },
        ];
      }
      return [];
    });
    const boundaryIndex = detached.findIndex(
      (entry) => entry.type === "compaction" || entry.type === "reset",
    );
    const boundary = detached[boundaryIndex];
    if (boundary?.type === "compaction" || boundary?.type === "reset") {
      boundary.firstKeptEntryId =
        detached
          .slice(0, boundaryIndex)
          .find(
            (entry) =>
              entry.type === "message" ||
              entry.type === "custom_message" ||
              entry.type === "branch_summary",
          )?.id ?? boundary.id;
    }
    contextEntries = detached.map((entry, index) => {
      entry.parentId = detached[index - 1]?.id ?? null;
      return entry;
    });
  } else {
    contextEntries = entries.flatMap(
      (entry) => placedPayload(entry) ?? [payloads.get(entry) ?? { ...entry }],
    );
    for (const entry of contextEntries) {
      if (entry.type === "compaction" || entry.type === "reset") {
        const placement = entries.find((candidate) => candidate.id === entry.firstKeptEntryId);
        const firstPlaced = placement ? placements.get(placement)?.[0] : undefined;
        if (firstPlaced) {
          entry.firstKeptEntryId = firstPlaced.id;
        }
      }
    }
    if (placements.size > 0) {
      contextEntries = contextEntries.map((entry, index) => ({
        ...entry,
        parentId: contextEntries[index - 1]?.id ?? null,
      }));
    }
  }
  return {
    events: [...(header ? [header] : []), ...contextEntries],
    version,
  };
}
