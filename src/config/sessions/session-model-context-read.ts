import type { SessionTreeEntry } from "@openclaw/agent-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  projectPlacedBackgroundResultMessage,
  selectUnplacedBackgroundResults,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { omitMessageImages } from "../../../packages/agent-core/src/harness/session/image-omission.js";
import { iterateSessionContextEntries } from "../../../packages/agent-core/src/harness/session/session.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import { retireRuntimeContextPromptUpdate } from "../../../packages/agent-core/src/operator-messages.js";
import { readCacheTtlCheckpoint } from "../../agents/embedded-agent-runner/cache-ttl-checkpoint.js";
import type { TranscriptEvent } from "./session-accessor.types.js";
import { MAX_LOADED_HISTORY_RATIO } from "./session-bounded-context-selection.js";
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

export const isModelContextSource = (entry: ContextEntry): boolean =>
  (entry.type === "model_change" && !isTranscriptArtifactProvider(entry.provider)) ||
  (entry.type === "message" &&
    entry.message.role === "assistant" &&
    !isTranscriptArtifactProvider(entry.message.provider));

export function collectSessionModelContextRequests(entries: ContextEntry[]): ModelContextRequest[] {
  const requests: ModelContextRequest[] = [];
  for (const {
    entry,
    placement,
    beforePromptBoundary,
    imageOmission,
  } of iterateSessionContextEntries(entries)) {
    const omitCheckpoint =
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      isRetiredCompactionReplay(entry.message.providerReplay);
    requests.push({
      entry,
      ...(placement ? { placement } : {}),
      omitCheckpoint,
      ...(beforePromptBoundary ? { beforePromptBoundary } : {}),
      ...(imageOmission ? { imageOmission } : {}),
    });
  }
  return requests;
}

export function collectSessionPendingBackgroundResultRequests(
  entries: ContextEntry[],
): ModelContextRequest[] {
  return selectUnplacedBackgroundResults(entries).map((entry) => ({
    entry,
    omitCheckpoint: false,
  }));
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
  const omittedImageBytes = new Map<ContextEntry, number>();
  const bounded = limits?.modelToolMaxChars === undefined ? limits : undefined;
  let omittedBytesLeft = bounded ? bounded.maxBytes * (MAX_LOADED_HISTORY_RATIO - 1) : 0;
  for (const { entry, imageOmission } of bounded ? requests.toReversed() : []) {
    omittedBytesLeft -= imageOmission?.savedBytes ?? 0;
    if (omittedBytesLeft < 0) {
      break;
    }
    omittedImageBytes.set(entry, imageOmission?.savedBytes ?? 0);
  }
  const readSizes = (sized: readonly ModelContextRequest[]) => {
    const sizes = readModelEntrySizes(sized);
    for (const { entry, toolResultOmission } of sized) {
      const savedBytes = omittedImageBytes.get(entry);
      if (savedBytes && toolResultOmission === undefined) {
        sizes.set(entry, Math.max(0, sizes.get(entry)! - savedBytes));
      }
    }
    return sizes;
  };
  const pendingBytes =
    bounded && pending.length
      ? [...readModelEntrySizes(pending).values()].reduce((total, bytes) => total + bytes, 0)
      : 0;
  if (bounded && pendingBytes > bounded.maxBytes) {
    throw new RangeError("Required background result payload exceeds the model-context limit");
  }
  const selected = bounded
    ? selectBoundedModelRequests(
        requests,
        readSizes,
        { ...bounded, maxBytes: bounded.maxBytes - pendingBytes },
        prepared?.prefix,
      )
    : requests;
  const required = pending.length ? [...selected, ...pending] : selected;
  const payloads = readModelEntries(required);
  for (const { entry } of required) {
    const payload = payloads.get(entry);
    if (
      !payload ||
      payload.id !== entry.id ||
      payload.type !== entry.type ||
      (entry.type === "message" &&
        payload.type === "message" &&
        payload.message.role !== entry.message.role)
    ) {
      throw new Error("Missing or mismatched model context payload");
    }
  }
  for (const { entry, imageOmission } of selected) {
    const payload = payloads.get(entry);
    if (imageOmission && payload?.type === "message") {
      payloads.set(entry, {
        ...payload,
        message: omitMessageImages(payload.message, imageOmission),
      });
    }
  }
  const retired = new Set<ContextEntry>();
  for (const { entry, beforePromptBoundary } of selected) {
    const payload = beforePromptBoundary ? payloads.get(entry) : undefined;
    if (payload?.type !== "custom_message") {
      continue;
    }
    const kept = retireRuntimeContextPromptUpdate(payload);
    if (kept) {
      payloads.set(entry, kept);
    } else {
      payloads.delete(entry);
      retired.add(entry);
    }
  }
  if (limits?.forCompaction) {
    return {
      events: [
        ...(header ? [header] : []),
        ...entries.flatMap((entry) =>
          retired.has(entry) ? [] : [payloads.get(entry) ?? { ...entry }],
        ),
      ],
      version,
    };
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
    const model = entries.findLast(isModelContextSource);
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
    contextEntries = entries.flatMap((entry) =>
      retired.has(entry) ? [] : (placedPayload(entry) ?? [payloads.get(entry) ?? { ...entry }]),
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
  const inheritedThrough = asOptionalRecord(header)?.inheritedThrough;
  let inheritedMessageIds: string[] | undefined;
  if (Array.isArray(inheritedThrough)) {
    const through = new Set(inheritedThrough.filter((id): id is string => typeof id === "string"));
    const end = entries.findLastIndex((entry) => through.has(entry.id));
    const copied = new Set(
      end < 0 ||
        entries
          .slice(end + 1)
          .some((entry) => entry.type === "compaction" || entry.type === "reset")
        ? []
        : entries.slice(0, end + 1).map((entry) => entry.id),
    );
    inheritedMessageIds = contextEntries.flatMap((entry) =>
      entry.type === "message" && copied.has(entry.id) ? [entry.id] : [],
    );
  }
  return {
    events: [...(header ? [header] : []), ...contextEntries],
    version,
    ...(inheritedMessageIds ? { inheritedMessageIds } : {}),
  };
}
