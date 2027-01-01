import { describe, expect, it } from "vitest";
import { combineIMessagePayloads, iMessageHistoryParts } from "./coalesce.js";
import { createIMessageGroupHistory } from "./group-history.js";
import type { IMessagePayload } from "./types.js";

const makePayload = (overrides: Partial<IMessagePayload> = {}): IMessagePayload => ({
  guid: "row-0",
  sender: "+15555550100",
  is_from_me: false,
  ...overrides,
});
const combineTexts = (texts: string[]) =>
  combineIMessagePayloads(texts.map((text, i) => makePayload({ text, guid: `row-${i}` }))).text;
const attachment = (name: string) => ({
  original_path: `/tmp/${name}.jpg`,
  mime_type: "image/jpeg",
});
const a = (length: number) => "A".repeat(length);
const quote = { reply_to_text: "the original question", reply_to_sender: "+15555550199" };

describe("combineIMessagePayloads", () => {
  it("throws on empty input", () => {
    expect(() => combineIMessagePayloads([])).toThrow();
  });

  it("returns the lone payload unchanged when only one entry", () => {
    const payload = makePayload({ text: "alone", guid: "solo" });
    expect(combineIMessagePayloads([payload])).toBe(payload);
  });

  it.each([
    [
      "whitespace inside the cap",
      a(3000) + " ".repeat(1100) + "Z",
      "C",
      `B ${a(3000)}${" ".repeat(998)}…[truncated]`,
    ],
    [
      "distinct text after Unicode lowercase expansion",
      "İ".repeat(2000) + "i",
      "i\u0307".repeat(2000) + "iZ",
      `B ${"İ".repeat(2000)}i ${"i\u0307".repeat(998)}…[truncated]`,
    ],
  ])("preserves %s when rebuilding edited history", (_name, second, third, expected) => {
    const first = { id: 1, guid: "row-1", chat_id: 42, sender: "+15555550100", text: "A" };
    const combined = combineIMessagePayloads([first, { text: second }, { text: third }]);
    const history = createIMessageGroupHistory();
    const row = {
      sender: first.sender,
      body: combined.text ?? "",
      parts: iMessageHistoryParts(combined),
    };
    history.histories.set("42", [row]);
    history.edit({ ...first, text: "B" });
    expect(row.body).toBe(expected);
  });

  it.each([
    ["case/trim, not suffix", ["  MIXED ", "mixed", "Mixed suffix", "mIxEd"], "MIXED Mixed suffix"],
    ["Unicode lowercase expansion", ["\u0130", "i\u0307", "tail"], "\u0130 tail"],
    [
      "partial later text",
      [a(3000), "B".repeat(3000)],
      `${a(3000)} ${"B".repeat(999)}…[truncated]`,
    ],
    ["full, blanks, duplicate", [a(4000), " \t\n", "a".repeat(4000)], a(4000)],
    ["full, duplicate, later", [a(4000), "a".repeat(4000), "later"], `${a(4000)}…[truncated]`],
    ["surrogate at limit", [`${a(3999)}😀`, "tail"], `${a(3999)}…[truncated]`],
    ["separator at limit", [a(3999), "tail"], `${a(3999)} …[truncated]`],
  ] satisfies [string, string[], string][])(
    "combines bounded, deduplicated text: %s",
    (_, texts, expected) => {
      expect(combineTexts(texts)).toBe(expected);
    },
  );

  it("caps content to first nine plus last entries, but preserves all rows' metadata", () => {
    const firstAttachment = attachment("first");
    const latestAttachments = Array.from({ length: 25 }, (_, index) =>
      attachment(`latest-${index}`),
    );
    const metadataByRow: Record<number, Partial<IMessagePayload>> = {
      8: { attachments: [firstAttachment] },
      9: {
        attachments: [attachment("dropped")],
        created_at: "2025-01-02T02:00:00+14:00",
        thread_originator_guid: "first-thread-parent",
        reply_to_guid: "first-reply-parent",
        ...quote,
      },
      10: {
        created_at: "2025-01-02T01:00:00Z",
        reply_to_guid: "later-parent",
        reply_to_text: "later parent quote",
      },
      24: { attachments: latestAttachments },
    };
    const payloads = Array.from({ length: 25 }, (_, i) =>
      makePayload({
        text: `msg ${i}`,
        guid: `row-${i}`,
        created_at: new Date(Date.UTC(2025, 0, 1, 0, 0, i)).toISOString(),
        ...metadataByRow[i],
      }),
    );
    const combined = combineIMessagePayloads(payloads);
    expect(combined.attachments).toEqual([firstAttachment, ...latestAttachments.slice(0, 19)]);
    expect(combined).toMatchObject({
      guid: "row-0",
      text: "msg 0 msg 1 msg 2 msg 3 msg 4 msg 5 msg 6 msg 7 msg 8 msg 24",
      created_at: "2025-01-02T02:00:00+14:00",
      thread_originator_guid: "first-thread-parent",
      reply_to_guid: "first-reply-parent",
      ...quote,
    });
  });

  it.each([{ reply_to_guid: "reply-parent" }, { thread_originator_guid: "thread-parent" }])(
    "preserves the complete real provider reply tuple from a later row",
    (parent) => {
      const first = makePayload({
        text: "hello",
        guid: "row-1",
        reply_to_text: "unrelated stale quote",
        reply_to_sender: "+15555550001",
      });
      const reply = makePayload({ text: "follow-up", guid: "row-2", ...parent, ...quote });
      expect(combineIMessagePayloads([first, reply])).toMatchObject({ ...parent, ...quote });
    },
  );
});
