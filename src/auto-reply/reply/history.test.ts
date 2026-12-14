import { describe, expect, it } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { execNodeEvalSync } from "../../test-utils/node-process.js";
import {
  buildChannelPendingHistoryContext,
  captureChannelHistoryEntries,
  clearChannelHistoryIfEnabled,
  normalizeHistoryMediaEntries,
  recordPendingHistoryEntryWithMedia,
} from "./history.js";
import type { HistoryEntry } from "./history.types.js";

const entry = { sender: "Alice", body: "<media:image>", messageId: "msg-1" };
function record(media: Parameters<typeof recordPendingHistoryEntryWithMedia>[0]["media"]) {
  const historyMap = new Map<string, HistoryEntry[]>();
  const pending = recordPendingHistoryEntryWithMedia({
    historyMap,
    historyKey: "channel-1",
    limit: 5,
    entry: { ...entry },
    media,
  });
  return { historyMap, pending };
}

describe("history media recording", () => {
  it("releases rows and recordings after raw array truncation", () => {
    const output = execNodeEvalSync(
      `import assert from "node:assert/strict";
       import { expectCollected } from ${JSON.stringify(new URL("../../test-utils/retention.ts", import.meta.url).href)};
       import { captureChannelHistoryEntries } from ${JSON.stringify(new URL("./history.ts", import.meta.url).href)};
       const historyMap = new Map();
       const references = (() => {
         const entry = { sender: "Alice", body: "removed history" };
         historyMap.set("room", [entry]);
         const [recording] = captureChannelHistoryEntries({ historyMap, historyKey: "room", limit: 5 });
         return [new WeakRef(entry), new WeakRef(recording)];
       })();
       historyMap.get("room").length = 0;
       await expectCollected(...references);
       assert.deepEqual(historyMap.get("room"), []);
       console.log("history released");`,
      { imports: ["./scripts/tsx.mjs"], execArgv: ["--expose-gc"], timeout: 10_000 },
    );
    expect(output.trim()).toBe("history released");
  });

  it("keeps only bounded local image media", () => {
    expect(
      normalizeHistoryMediaEntries({
        limit: 2,
        messageId: "msg-1",
        media: [
          { path: "/tmp/a.png", contentType: "image/png" },
          { path: "https://example.com/b.png", contentType: "image/png" },
          { path: "/tmp/c.pdf", contentType: "application/pdf", kind: "document" },
          { path: "C:\\tmp\\d.jpg", kind: "image" },
          { path: "/tmp/e.jpg", kind: "image" },
        ],
      }),
    ).toEqual([
      { path: "/tmp/a.png", contentType: "image/png", kind: "image", messageId: "msg-1" },
      { path: "C:\\tmp\\d.jpg", kind: "image", messageId: "msg-1" },
    ]);
  });

  it("records an extensionless sticker without transport MIME at the channel history boundary", async () => {
    const sticker = { path: "/tmp/telegram-sticker", kind: "sticker" as const };
    const expectedSticker = { ...sticker, contentType: undefined, messageId: "msg-1" };
    const { historyMap, pending } = record(async () => [sticker]);
    await pending;
    expect(historyMap.get("channel-1")).toEqual([
      {
        ...entry,
        media: [expectedSticker],
      },
    ]);
  });

  it("preserves explicitly identified SVG history media", () => {
    const media = { path: "/tmp/diagram.svg", contentType: "image/svg+xml" };
    expect(normalizeHistoryMediaEntries({ media: [media] })).toEqual([
      { ...media, kind: "image", messageId: undefined },
    ]);
  });

  it("records text history before async media resolution finishes", async () => {
    const media = createDeferred<HistoryEntry["media"]>();
    const { historyMap, pending } = record(async () => await media.promise);
    expect(historyMap.get("channel-1")).toEqual([entry]);

    media.resolve([{ path: "/tmp/a.png", contentType: "image/png" }]);
    await pending;

    expect(historyMap.get("channel-1")).toEqual([
      {
        ...entry,
        media: [
          { path: "/tmp/a.png", contentType: "image/png", kind: "image", messageId: "msg-1" },
        ],
      },
    ]);
  });

  it.each([
    { unavailableMedia: undefined },
    { unavailableMedia: [] },
    { unavailableMedia: [{ path: "https://example.com/a.png", kind: "image" as const }] },
  ])(
    "preserves readable text and custom fields when deferred media is unavailable: %j",
    async ({ unavailableMedia }) => {
      class Entry {
        sender = "Alice";
        topic = "schedule";
        #body = "Friday";
        get body() {
          return this.#body;
        }
        update() {
          this.#body = "Saturday";
        }
      }
      const original = new Entry();
      Object.defineProperty(original, "topic", { enumerable: false });
      Object.freeze(original);
      const historyMap = new Map<string, Entry[]>();
      const media = createDeferred<HistoryEntry["media"]>();
      const pending = recordPendingHistoryEntryWithMedia({
        historyMap,
        historyKey: "room",
        limit: 5,
        entry: original,
        media: () => media.promise,
      });
      const context = () =>
        buildChannelPendingHistoryContext({
          historyMap,
          historyKey: "room",
          limit: 5,
          currentMessage: "When?",
          formatEntry: (row) => `${row.sender}: ${row.body}`,
        });
      expect(context()).toContain("Alice: Friday");
      expect(historyMap.get("room")![0]?.topic).toBe("schedule");
      media.resolve(unavailableMedia);
      await pending;
      original.update();
      expect(context()).toContain("Alice: Saturday");
      expect(historyMap.get("room")![0]?.topic).toBe("schedule");
    },
  );

  it.each(["before", "after", "after recapture"])(
    "consumes captured media rows %s media completion without resurrecting them",
    async (timing) => {
      const media = createDeferred<HistoryEntry["media"]>();
      const historyMap = new Map<string, HistoryEntry[]>();
      const original = Object.freeze({ ...entry });
      const pending = recordPendingHistoryEntryWithMedia({
        historyMap,
        historyKey: "room",
        limit: 5,
        entry: original,
        media: () => media.promise,
      });
      let capturedEntries = captureChannelHistoryEntries({
        historyMap,
        historyKey: "room",
        limit: 5,
      });
      const fresh = { sender: "Bob", body: "fresh" };
      historyMap.get("room")!.push(fresh);
      const clear = () =>
        clearChannelHistoryIfEnabled({ historyMap, historyKey: "room", limit: 5, capturedEntries });
      if (timing === "before") {
        clear();
      }
      media.resolve([{ path: "/tmp/a.png", kind: "image" }]);
      await pending;
      if (timing !== "before") {
        if (timing === "after recapture") {
          capturedEntries = captureChannelHistoryEntries({
            historyMap,
            historyKey: "room",
            limit: 5,
          }).slice(0, 1);
        }
        expect(historyMap.get("room")![0]?.media).toHaveLength(1);
        clear();
      }
      expect(historyMap.get("room")).toEqual([fresh]);
      expect(original).toEqual(entry);
    },
  );

  it.each([
    { timing: "before enrichment", evict: false },
    { timing: "after enrichment", evict: false },
    { timing: "before enrichment and reuse", evict: false },
    { timing: "before enrichment and eviction", evict: true },
  ])(
    "keeps later recordings of a reused entry when captured $timing",
    async ({ timing, evict }) => {
      const historyMap = new Map<string, HistoryEntry[]>();
      const original = { sender: "Alice", body: "first" };
      const options = { historyMap, historyKey: "room", limit: evict ? 1 : 5 };
      const media = createDeferred<HistoryEntry["media"]>();
      const pending = recordPendingHistoryEntryWithMedia({
        ...options,
        entry: original,
        media: () => media.promise,
      });
      let capturedEntries =
        timing === "after enrichment" ? [] : captureChannelHistoryEntries(options);
      const settleFirstAfterReuse = evict || timing === "before enrichment and reuse";
      if (!settleFirstAfterReuse) {
        media.resolve([{ path: "/tmp/first.png", kind: "image" }]);
        await pending;
      }
      if (timing === "after enrichment") {
        capturedEntries = captureChannelHistoryEntries(options);
      }
      original.body = "fresh";
      await recordPendingHistoryEntryWithMedia({
        ...options,
        entry: original,
        media: async () => (evict ? [] : [{ path: "/tmp/fresh.png", kind: "image" }]),
      });
      if (settleFirstAfterReuse) {
        media.resolve([{ path: "/tmp/first.png", kind: "image" }]);
        await pending;
      }
      clearChannelHistoryIfEnabled({ ...options, capturedEntries });
      expect(historyMap.get("room")).toEqual([
        expect.objectContaining({ sender: "Alice", body: "fresh" }),
      ]);
      expect(historyMap.get("room")![0]?.media?.map((item) => item.path)).toEqual(
        evict ? undefined : ["/tmp/fresh.png"],
      );
      expect(original).toEqual({ sender: "Alice", body: "fresh" });
    },
  );

  it("preserves pending media and captured recordings across an array replacement", async () => {
    const removed = { sender: "Bob", body: "removed" };
    const historyMap = new Map<string, HistoryEntry[]>([["room", [removed]]]);
    const options = { historyMap, historyKey: "room", limit: 5 };
    const media = createDeferred<HistoryEntry["media"]>();
    const pending = recordPendingHistoryEntryWithMedia({
      ...options,
      entry: { sender: "Alice", body: "selected" },
      media: () => media.promise,
    });
    const capturedEntries = captureChannelHistoryEntries(options);
    historyMap.set(
      "room",
      historyMap
        .get("room")!
        .slice()
        .filter((row) => row !== removed),
    );
    historyMap.get("room")!.push({ sender: "Bob", body: "fresh" });
    media.resolve([{ path: "/tmp/selected.png", kind: "image" }]);
    await pending;
    expect(historyMap.get("room")![0]?.media?.map((item) => item.path)).toEqual([
      "/tmp/selected.png",
    ]);
    clearChannelHistoryIfEnabled({ ...options, capturedEntries });
    expect(historyMap.get("room")).toEqual([{ sender: "Bob", body: "fresh" }]);
  });

  it.each(["captured removal", "raw ambiguous removal"])(
    "does not apply a removed occurrence to a reused row after %s",
    async (removal) => {
      const historyMap = new Map<string, HistoryEntry[]>();
      const options = { historyMap, historyKey: "room", limit: 5 };
      const original = { sender: "Alice", body: "shared" };
      const firstMedia = createDeferred<HistoryEntry["media"]>();
      const secondMedia = createDeferred<HistoryEntry["media"]>();
      const first = recordPendingHistoryEntryWithMedia({
        ...options,
        entry: original,
        media: () => firstMedia.promise,
      });
      const capturedEntries = captureChannelHistoryEntries(options);
      const second = recordPendingHistoryEntryWithMedia({
        ...options,
        entry: original,
        media: () => secondMedia.promise,
      });
      if (removal === "captured removal") {
        clearChannelHistoryIfEnabled({ ...options, capturedEntries });
      } else {
        historyMap.get("room")!.splice(0, 1);
      }
      firstMedia.resolve([{ path: "/tmp/removed.png", kind: "image" }]);
      await first;
      expect(historyMap.get("room")).toEqual([original]);
      expect(historyMap.get("room")![0]?.media).toBeUndefined();
      secondMedia.resolve([{ path: "/tmp/surviving.png", kind: "image" }]);
      await second;
      clearChannelHistoryIfEnabled({ ...options, capturedEntries });
      expect(historyMap.get("room")).toEqual([
        expect.objectContaining({ sender: "Alice", body: "shared" }),
      ]);
      if (removal === "captured removal") {
        expect(historyMap.get("room")![0]?.media?.map((item) => item.path)).toEqual([
          "/tmp/surviving.png",
        ]);
      }
    },
  );

  it("preserves legacy media when an uncaptured array drops a later duplicate", async () => {
    const historyMap = new Map<string, HistoryEntry[]>();
    const options = { historyMap, historyKey: "room", limit: 5 };
    const original = { sender: "Alice", body: "shared" };
    const firstMedia = createDeferred<HistoryEntry["media"]>();
    const secondMedia = createDeferred<HistoryEntry["media"]>();
    const first = recordPendingHistoryEntryWithMedia({
      ...options,
      entry: original,
      media: () => firstMedia.promise,
    });
    const second = recordPendingHistoryEntryWithMedia({
      ...options,
      entry: original,
      media: () => secondMedia.promise,
    });
    historyMap.get("room")!.pop();
    firstMedia.resolve([{ path: "/tmp/surviving.png", kind: "image" }]);
    await first;
    secondMedia.resolve([{ path: "/tmp/removed.png", kind: "image" }]);
    await second;
    expect(historyMap.get("room")).toHaveLength(1);
    expect(historyMap.get("room")![0]?.media?.map((item) => item.path)).toEqual([
      "/tmp/surviving.png",
    ]);
    expect(original).toEqual({ sender: "Alice", body: "shared" });
  });

  it.each(["before clear", "after clear"])(
    "does not apply a retired callback when capture happens %s",
    async (captureTiming) => {
      const historyMap = new Map<string, HistoryEntry[]>();
      const options = { historyMap, historyKey: "room", limit: 5 };
      const original = { sender: "Alice", body: "selected" };
      const media = createDeferred<HistoryEntry["media"]>();
      const pending = recordPendingHistoryEntryWithMedia({
        ...options,
        entry: original,
        media: () => media.promise,
      });
      if (captureTiming === "before clear") {
        captureChannelHistoryEntries(options);
      }
      clearChannelHistoryIfEnabled(options);
      original.body = "fresh";
      await recordPendingHistoryEntryWithMedia({
        ...options,
        entry: original,
        media: async () => undefined,
      });
      if (captureTiming === "after clear") {
        captureChannelHistoryEntries(options);
      }
      media.resolve([{ path: "/tmp/retired.png", kind: "image" }]);
      await pending;
      expect(historyMap.get("room")).toEqual([{ sender: "Alice", body: "fresh" }]);
    },
  );

  it("protects later pending recordings in a capture-managed window", async () => {
    const historyMap = new Map<string, HistoryEntry[]>();
    const options = { historyMap, historyKey: "room", limit: 5 };
    const original = { sender: "Alice", body: "shared" };
    const firstMedia = createDeferred<HistoryEntry["media"]>();
    const secondMedia = createDeferred<HistoryEntry["media"]>();
    const first = recordPendingHistoryEntryWithMedia({
      ...options,
      entry: original,
      media: () => firstMedia.promise,
    });
    captureChannelHistoryEntries(options);
    const second = recordPendingHistoryEntryWithMedia({
      ...options,
      entry: original,
      media: () => secondMedia.promise,
    });
    historyMap.get("room")!.pop();
    secondMedia.resolve([{ path: "/tmp/removed.png", kind: "image" }]);
    await second;
    expect(historyMap.get("room")).toEqual([original]);
    expect(historyMap.get("room")![0]?.media).toBeUndefined();
    firstMedia.resolve([{ path: "/tmp/surviving.png", kind: "image" }]);
    await first;
    expect(historyMap.get("room")).toHaveLength(1);
    expect(
      historyMap.get("room")![0]?.media?.some((item) => item.path === "/tmp/removed.png"),
    ).not.toBe(true);
  });
});
