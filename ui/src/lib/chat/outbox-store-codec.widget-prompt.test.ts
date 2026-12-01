import { describe, expect, it } from "vitest";
import type { ChatQueueItem } from "../chat-types.ts";
import { normalizeStoredQueueItem, sameQueuedDeliveryVersion } from "./outbox-store-codec.ts";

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
});
