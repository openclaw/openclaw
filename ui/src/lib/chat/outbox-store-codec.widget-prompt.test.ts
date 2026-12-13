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
    expect(sameQueuedDeliveryVersion(item(), item())).toBe(true);
    expect(sameQueuedDeliveryVersion(item(), item({ widgetPrompt: true }))).toBe(false);
    expect(
      sameQueuedDeliveryVersion(item({ widgetPrompt: true }), item({ widgetPrompt: true })),
    ).toBe(true);
  });

  it("loads a pre-upgrade stored composer session, queue items, and drafts unchanged", () => {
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
    const modernSession = normalizeStoredSession({
      queue: [baseStoredItem({ id: "marked", widgetPrompt: true })],
      updatedAt: 6,
    });
    expect(modernSession?.queue?.[0]).toMatchObject({ id: "marked", widgetPrompt: true });
  });
});
