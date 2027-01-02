import { describe, expect, it } from "vitest";
import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";
import type { ChannelHistoryWindow } from "../../plugin-sdk/reply-history.js";
import { createChannelHistoryWindow } from "./history-window.js";

describe("createChannelHistoryWindow", () => {
  it("records, formats, exposes, and clears a channel history window", async () => {
    const historyMap = new Map<string, HistoryEntry[]>();
    const created = createChannelHistoryWindow({ historyMap });
    const history: ChannelHistoryWindow = {
      record: created.record,
      recordWithMedia: created.recordWithMedia,
      buildPendingContext: created.buildPendingContext,
      buildInboundHistory: created.buildInboundHistory,
      clear: created.clear,
    };

    history.record({
      historyKey: "room-1",
      limit: 3,
      entry: {
        sender: "Alice",
        body: "first",
        timestamp: 1,
        messageId: "m1",
      },
    });
    await history.recordWithMedia({
      historyKey: "room-1",
      limit: 3,
      messageId: "m2",
      entry: {
        sender: "Bob",
        body: "<media:image>",
        timestamp: 2,
        messageId: "m2",
      },
      media: [
        { path: "/tmp/image.png", contentType: "image/png", kind: "image" },
        { path: "https://example.com/skip.png", contentType: "image/png", kind: "image" },
      ],
    });

    history.clear({ historyKey: "room-1", limit: Number.NaN });
    expect(
      history.buildPendingContext({
        historyKey: "room-1",
        limit: 3,
        currentMessage: "now",
        formatEntry: (entry) => `${entry.sender}: ${entry.body}`,
      }),
    ).toContain("Alice: first\nBob: <media:image>");
    expect(history.buildInboundHistory({ historyKey: "room-1", limit: 3 })).toEqual([
      {
        sender: "Alice",
        body: "first",
        timestamp: 1,
        messageId: "m1",
      },
      {
        sender: "Bob",
        body: "<media:image>",
        timestamp: 2,
        messageId: "m2",
        media: [
          { path: "/tmp/image.png", contentType: "image/png", kind: "image", messageId: "m2" },
        ],
      },
    ]);

    history.clear({ historyKey: "room-1", limit: 3 });
    expect(history.buildInboundHistory({ historyKey: "room-1", limit: 3 })).toEqual([]);
  });

  it("preserves unseen rows across empty, evicted and overlapping captures", () => {
    const historyMap = new Map<string, HistoryEntry[]>();
    const history = createChannelHistoryWindow({ historyMap });
    const options = { historyKey: "room", limit: 2 };
    const record = (body: string) =>
      history.record({ ...options, entry: { sender: "Alice", body } });
    const read = () => history.buildInboundHistory(options)?.map((entry) => entry.body);
    record("first");
    history.clear({ ...options, capturedEntries: [] });
    expect(read()).toEqual(["first"]);
    const first = history.capture(options);
    record("second");
    const overlapping = history.capture(options);
    record("fresh");
    history.clear({ ...options, capturedEntries: first });
    expect(read()).toEqual(["second", "fresh"]);
    history.clear({ ...options, capturedEntries: overlapping });
    expect(read()).toEqual(["fresh"]);
    history.clear({ ...options, capturedEntries: first });
    expect(read()).toEqual(["fresh"]);
    historyMap.delete("room");
    history.clear({ ...options, capturedEntries: overlapping });
    expect(historyMap.has("room")).toBe(false);
  });
});
