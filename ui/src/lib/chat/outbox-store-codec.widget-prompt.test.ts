import { describe, expect, it } from "vitest";
import type { ChatQueueItem } from "./chat-types.ts";
import {
  normalizeStoredQueueItem,
  normalizeStoredSession,
  sameQueuedDeliveryVersion,
} from "./outbox-store-codec.ts";

function baseStoredItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "queue-item-1",
    text: "Show the report",
    createdAt: 1,
    sendState: "waiting-reconnect",
    ...overrides,
  };
}

function item(overrides: Partial<ChatQueueItem> = {}): ChatQueueItem {
  return { id: "queue-item-1", text: "Show the report", createdAt: 1, ...overrides };
}

describe("outbox queue codec widget-prompt compatibility", () => {
  it("loads pre-upgrade stored queue items unchanged and without the marker", () => {
    // A payload exactly as a pre-widgetPrompt release could have stored it.
    const legacy = normalizeStoredQueueItem(baseStoredItem());
    expect(legacy).not.toBeNull();
    expect(legacy?.widgetPrompt).toBeUndefined();
    expect(legacy).toMatchObject({ id: "queue-item-1", text: "Show the report" });
  });

  it("restores a widget-prompt queue item across storage round-trips", () => {
    const stored = normalizeStoredQueueItem(baseStoredItem({ widgetPrompt: true }));
    expect(stored?.widgetPrompt).toBe(true);
  });

  it("ignores non-boolean marker values instead of coercing them", () => {
    const bogus = normalizeStoredQueueItem(baseStoredItem({ widgetPrompt: "yes" }));
    expect(bogus?.widgetPrompt).toBeUndefined();
  });

  it("treats undefined and true as distinct delivery versions without breaking legacy comparisons", () => {
    // Legacy items (both sides undefined) remain the same delivery version.
    expect(sameQueuedDeliveryVersion(item(), item())).toBe(true);
    // A widget-prompt retry must not be confused with an unmarked duplicate.
    expect(sameQueuedDeliveryVersion(item(), item({ widgetPrompt: true }))).toBe(false);
    expect(
      sameQueuedDeliveryVersion(item({ widgetPrompt: true }), item({ widgetPrompt: true })),
    ).toBe(true);
  });

  it("loads a pre-upgrade stored composer session, queue items, and drafts unchanged", () => {
    // A stored session exactly as a pre-widgetPrompt release could have persisted
    // it: drafts plus queued and failed rows. It must load and normalize cleanly.
    const legacySession = normalizeStoredSession({
      draft: "Unfinished draft",
      draftMentions: [],
      queue: [
        baseStoredItem({ id: "legacy-queued", sendState: "waiting-idle" }),
        baseStoredItem({
          id: "legacy-failed",
          text: "Retry me",
          sendState: "failed",
          sendError: "Interrupted",
        }),
      ],
      updatedAt: 5,
    });
    expect(legacySession).not.toBeNull();
    expect(legacySession?.draft).toBe("Unfinished draft");
    expect(legacySession?.queue).toHaveLength(2);
    for (const row of legacySession?.queue ?? []) {
      expect(row.widgetPrompt).toBeUndefined();
    }
    // A marked item stored by the new release also round-trips through the
    // whole stored-session path, so a reload preserves the marker for retry.
    const modernSession = normalizeStoredSession({
      queue: [baseStoredItem({ id: "marked", widgetPrompt: true })],
      updatedAt: 6,
    });
    expect(modernSession?.queue?.[0]).toMatchObject({ id: "marked", widgetPrompt: true });
  });
});

it("keeps the first-turn precondition when reconnect restores a pending greeting", () => {
  const session = normalizeStoredSession({
    draft: "My own unsent question",
    queue: [baseStoredItem({ firstTurnOnly: true, sendRunId: "first-turn" })],
    updatedAt: 1,
  });
  expect(session?.draft).toBe("My own unsent question");
  expect(session?.queue?.[0]).toMatchObject({ firstTurnOnly: true, sendRunId: "first-turn" });
  expect(sameQueuedDeliveryVersion(item({ firstTurnOnly: true }), item())).toBe(false);
});
