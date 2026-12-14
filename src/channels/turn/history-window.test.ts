import { describe, expect, it } from "vitest";
import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";
import type { ChannelHistoryWindow } from "../../plugin-sdk/reply-history.js";
import { createChannelHistoryWindow } from "./history-window.js";

describe("createChannelHistoryWindow", () => {
  it("keeps plugin edit fields for formatting without treating them as pending edits", () => {
    const entry = {
      sender: "Alice",
      body: "original",
      messageId: "m1",
      editedAt: "2026-05-15T16:22:55Z",
      editSource: { scope: "group", senderId: "alice" },
    };
    const history = createChannelHistoryWindow({
      historyMap: new Map<string, (typeof entry)[]>(),
      editable: true,
    });
    const window = { historyKey: "room", limit: 1 };
    history.record({ ...window, entry });
    history.edit({ ...entry.editSource, historyKey: "room", messageId: "m1", body: "changed" });
    expect(
      history.buildPendingContext({
        ...window,
        currentMessage: "now",
        formatEntry: (item) => `${item.editSource.senderId} ${item.editedAt} ${item.body}`,
      }),
    ).toContain("alice 2026-05-15T16:22:55Z original");
    expect(history.buildInboundHistory(window)).toEqual([
      { sender: "Alice", body: "original", messageId: "m1" },
    ]);
  });

  it("records, formats, exposes, and clears a channel history window", async () => {
    const historyMap = new Map<string, HistoryEntry[]>();
    const created = createChannelHistoryWindow({ historyMap, editable: true });
    const history: ChannelHistoryWindow = {
      record: created.record,
      recordWithMedia: created.recordWithMedia,
      buildPendingContext: created.buildPendingContext,
      buildInboundHistory: created.buildInboundHistory,
      clear: created.clear,
    };

    const source = { scope: "group", senderId: "alice" };
    const edit = { ...source, historyKey: "room-1", messageId: "m1", body: "corrected" };
    created.recordEditable({
      historyKey: "room-1",
      limit: 3,
      ...source,
      parts: [
        { messageId: "m1", body: "first" },
        { messageId: "m1b", body: "second" },
      ],
      entry: {
        sender: "Alice",
        body: "first\nsecond",
        timestamp: 1,
        messageId: "m1b",
      },
    });
    created.edit(edit);
    created.edit({ ...edit, historyKey: "room-2", body: "another room" });
    created.edit({ ...edit, scope: "other", body: "another scope" });
    created.edit({ ...edit, senderId: "bob", body: "another sender" });
    created.edit({ ...edit, messageId: "unknown", body: "not pending" });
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
    ).toContain("Alice: corrected\nsecond\nBob: <media:image>");
    expect(history.buildInboundHistory({ historyKey: "room-1", limit: 3 })).toEqual([
      {
        sender: "Alice",
        body: "corrected\nsecond",
        timestamp: 1,
        messageId: "m1b",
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
    created.edit(edit);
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
