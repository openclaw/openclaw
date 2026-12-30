import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { createZeroUsageFixture } from "../../agents/test-helpers/usage-fixtures.js";
import type { appendExactAssistantMessageToSessionTranscript } from "./transcript.js";

export type ExactAssistantMessage = Parameters<
  typeof appendExactAssistantMessageToSessionTranscript
>[0]["message"];

export function createExactAssistantMessage(params: {
  text?: string;
  content?: ExactAssistantMessage["content"];
  provider?: string;
  model?: string;
}): ExactAssistantMessage {
  return {
    role: "assistant",
    content: params.content ?? [{ type: "text", text: params.text ?? "" }],
    api: "openai-responses",
    provider: params.provider ?? "codex",
    model: params.model ?? "gpt-5.4",
    usage: createZeroUsageFixture(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

export function messageEvent<Message, Parent>(id: string, parentId: Parent, message: Message) {
  return { type: "message", id, parentId, message };
}

export function timedMessageEvent<Message, Parent, Timestamp>(
  id: string,
  parentId: Parent,
  timestamp: Timestamp,
  message: Message,
) {
  return { type: "message", id, parentId, timestamp, message };
}

export function transcriptMessage(eventId: string, parentId: string | null, message: unknown) {
  return { eventId, parentId, message };
}

export function createManualCompactRecords(sessionId: string, cwd?: string) {
  return [
    {
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-06-19T12:00:00.000Z",
      ...(cwd ? { cwd } : {}),
    },
    ...[1, 2, 3, 4].map((index) => ({
      type: "message",
      id: `entry-${index}`,
      parentId: index === 1 ? null : `entry-${index - 1}`,
      timestamp: `2026-06-19T12:00:0${index}.000Z`,
      message: { role: "user", content: `message ${index}`, timestamp: index },
    })),
  ];
}

// The same branch can be written in multiple orders. The picked leaf defines
// the next turn even when its marker or compaction has a higher storage sequence.
function placementEntries(sessionId: string) {
  const timestamp = "2026-10-12T00:00:00.000Z";
  const header = { type: "session", version: 3, id: sessionId };
  const pending = timedMessageEvent("pending", null, timestamp, {
    ...createExactAssistantMessage({
      provider: "openclaw",
      model: "automation-result",
      text: "result".repeat(100),
    }),
    excludeFromContext: true,
    openclawModelPlacement: "pending",
  });
  const kept = timedMessageEvent("kept", "pending", timestamp, { role: "user", content: "First" });
  const summary = {
    type: "compaction",
    id: "summary",
    parentId: "kept",
    firstKeptEntryId: "kept",
    summary: "Earlier work.",
    tokensBefore: 100,
    timestamp,
  };
  const marker = {
    type: "custom",
    id: "marker",
    parentId: "summary",
    timestamp,
    appendMode: "side",
    customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
    data: { afterEntryId: "kept", resultEntryIds: ["pending"] },
  };
  const next = {
    ...timedMessageEvent("next", "marker", timestamp, { role: "user", content: "Continue" }),
    appendMode: "side",
  };
  const leaf = { type: "leaf", id: "pick", parentId: "summary", targetId: "next", timestamp };
  return { header, pending, kept, summary, marker, next, leaf };
}

// The initial budget admits a turn and its marker, but adding the marker's
// result would displace the turn.
export function createTightPlacementHistory(sessionId: string, summaryStoredLast: boolean) {
  const { header, pending, kept, summary, marker, next, leaf } = placementEntries(sessionId);
  const events = [
    header,
    pending,
    kept,
    ...(summaryStoredLast ? [next, marker, summary] : [summary, next, marker]),
    leaf,
  ];
  const bytes = (event: unknown) => Buffer.byteLength(JSON.stringify(event)) + 1;
  const retained = [header, ...(summaryStoredLast ? [next, summary] : [summary, next])];
  const serializedBytes = retained.reduce((total, event) => total + bytes(event), 0);
  const limits = { maxEvents: 2, maxBytes: serializedBytes + bytes(marker) };
  return { events, bytes, limits, retained, serializedBytes };
}

export const retainedPlacementOrders = [
  "ordered",
  "turn-first",
  "marker-last",
  "anchor-last",
] as const;

export function createRetainedPlacementHistory(
  sessionId: string,
  order: (typeof retainedPlacementOrders)[number],
) {
  const { header, pending, kept, summary, marker, next, leaf } = placementEntries(sessionId);
  const question = { ...kept, appendMode: "side" };
  const placed = { ...marker, parentId: question.id };
  const cut = { ...summary, parentId: placed.id, appendMode: "side" };
  const turn = { ...next, parentId: cut.id };
  const stored = {
    ordered: [question, placed, cut, turn],
    "turn-first": [question, turn, placed, cut],
    "marker-last": [question, turn, cut, placed],
    "anchor-last": [turn, placed, cut, question],
  }[order];
  const events = [header, pending, ...stored, { ...leaf, parentId: pending.id }];
  // An extra slot admits the original anchor. Without it the placement is
  // the first kept entry and still owns the exact same result.
  const windows = [3, 4].map((maxEvents) => {
    const dropped = maxEvents === 3;
    return {
      limits: { maxEvents, maxBytes: 16384 },
      dropped,
      retained: events.filter((event) => event.id !== "pick" && (!dropped || event.id !== "kept")),
      range: { startIndex: 2, endIndex: dropped ? 3 : 4, ...(dropped && { truncated: true }) },
      firstKeptEntryId: dropped ? "marker" : "kept",
      messages: [
        { role: "compactionSummary", summary: "Earlier work." },
        ...(dropped ? [] : [{ role: "user", content: "First" }]),
        { role: "assistant", content: pending.message.content },
        { role: "user", content: "Continue" },
      ],
    };
  });
  return { events, windows };
}
