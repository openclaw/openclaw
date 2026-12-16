import type { SessionTreeEntry } from "@openclaw/agent-core";
import {
  isPendingBackgroundResultMessage,
  projectPlacedBackgroundResultMessage,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { iterateSessionContextEntries } from "../../../packages/agent-core/src/harness/session/session.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import { readCacheTtlCheckpoint } from "../../agents/embedded-agent-runner/cache-ttl-checkpoint.js";
import { readHandoffAnchor } from "../../shared/context-handoff-anchor.js";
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
): { group: ModelContextRequest[]; marker: number } | undefined {
  let route: string | undefined;
  for (let index = selected.length - 1; index >= 0; index--) {
    const row = payloads.get(selected[index]!.entry);
    if (row?.type === "reset" || row?.type === "compaction") {
      break;
    }
    if (
      row?.type !== "message" ||
      row.message.role !== "assistant" ||
      isTranscriptArtifactProvider(row.message.provider)
    ) {
      continue;
    }
    const message = row.message;
    const current = `${message.provider}/${message.model}`;
    if (route && current !== route) {
      break;
    }
    route = current;
    const anchor = readHandoffAnchor(message);
    if (!anchor) {
      continue;
    }
    const start = requests.findIndex(({ entry }) => entry.id === anchor.goalEntryId);
    const goal = requests[start];
    if (
      !goal ||
      goal.entry.type !== "message" ||
      goal.entry.message.role !== "user" ||
      payloads.has(goal.entry) ||
      goal.entry.seq >= selected[index]!.entry.seq
    ) {
      break;
    }
    const group = [goal];
    for (let next = start + 1; next < requests.length; next++) {
      const candidate = requests[next]!;
      if (
        candidate.entry.type !== "custom_message" ||
        candidate.entry.customType !== "openclaw.runtime-context"
      ) {
        break;
      }
      if (payloads.has(candidate.entry)) {
        return undefined;
      }
      group.push(candidate);
    }
    return { group, marker: index };
  }
  return undefined;
}

function reserveHandoffGoal(
  selected: ModelContextRequest[],
  { group, marker }: { group: ModelContextRequest[]; marker: number },
  readSizes: (requests: readonly ModelContextRequest[]) => Map<ContextEntry, number>,
  limits: SessionModelContextLimits,
) {
  const sizes = readSizes([...selected, ...group]);
  const bytes = (rows: ModelContextRequest[]) =>
    rows.reduce((sum, { entry }) => sum + sizes.get(entry)!, 0);
  const maxBytes = limits.maxBytes - bytes(group);
  const maxEvents = limits.maxEvents - group.length;
  if (selected.length <= maxEvents && bytes(selected) <= maxBytes) {
    return selected;
  }
  if (selected.length - marker > maxEvents || bytes(selected.slice(marker)) > maxBytes) {
    return undefined;
  }
  const retained = selectBoundedModelRequests(selected, readSizes, { maxBytes, maxEvents });
  return retained.includes(selected[marker]!) ? retained : undefined;
}

export function projectSessionModelContext(
  {
    header,
    entries,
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
  if (limits && !limits.toolResultOverflow && selected.length < requests.length) {
    const pin = missingHandoffGoal(requests, selected, payloads);
    if (pin) {
      const retained = reserveHandoffGoal(selected, pin, readModelEntrySizes, {
        ...limits,
        maxBytes: limits.maxBytes - pendingBytes,
      });
      if (retained) {
        const keep = new Set(retained);
        for (const request of selected) {
          if (!keep.has(request)) {
            payloads.delete(request.entry);
          }
        }
        selected = [...pin.group, ...retained];
        for (const [entry, payload] of readModelEntries(pin.group)) {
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
