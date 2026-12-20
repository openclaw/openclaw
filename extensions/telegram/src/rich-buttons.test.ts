import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";
import { canonicalizeTelegramPresentationPayload } from "./interactive-fallback.js";
import type { InputRichBlock } from "./rich-block-model.js";
import { markdownToTelegramRichBlocks } from "./rich-blocks.js";
import {
  findTelegramRichButtonRow,
  greyOutTelegramKeyboard,
  greyOutTelegramRichButtonRow,
  renderTelegramButtonRowIslands,
  setTelegramButtonRowKeyForTests,
} from "./rich-button-rows.js";
import {
  claimTelegramButtonPress,
  resolveTelegramRichButtons,
  setTelegramButtonPressStoreForTests,
  telegramButtonPressKey,
} from "./rich-buttons.js";

const report = {
  blocks: [
    { type: "text" as const, text: "**TEST order A** · quote ready" },
    {
      type: "buttons" as const,
      buttons: [
        { label: "Approve A", value: "test approve a", style: "success" as const },
        { label: "Skip A", value: "test skip a" },
      ],
    },
    { type: "text" as const, text: "**TEST order B** · quote ready" },
    { type: "buttons" as const, buttons: [{ label: "Approve B", value: "test approve b" }] },
  ],
};

function richBlocks(text: string): InputRichBlock[] {
  return markdownToTelegramRichBlocks(text).blocks;
}

beforeEach(() => setTelegramButtonRowKeyForTests(Buffer.alloc(32, 7)));
afterEach(() => {
  setTelegramButtonRowKeyForTests();
  setTelegramButtonPressStoreForTests();
});

describe("buttons inside rich messages", () => {
  it("puts each control block under the text it follows, not in the keyboard", () => {
    const payload = canonicalizeTelegramPresentationPayload(
      { presentation: report },
      { richTables: true, richButtons: true },
    );
    expect(payload.channelData?.telegram).toBeUndefined();
    const blocks = richBlocks(payload.text ?? "");
    expect(blocks.map((block) => block.type)).toEqual([
      "paragraph",
      "buttons",
      "paragraph",
      "buttons",
    ]);
    const first = blocks[1];
    assert(first?.type === "buttons");
    expect(first.buttons.map((button) => button.text)).toEqual(["Approve A", "Skip A"]);
    expect(first.buttons[0]).toMatchObject({ callback_data: "test approve a" });
    // Telegram presentation capabilities drop styles, as they do for keyboard buttons.
    expect(first.buttons[0]?.style).toBeUndefined();
    const second = blocks[3];
    assert(second?.type === "buttons");
    expect(second.buttons).toEqual([{ text: "Approve B", callback_data: "test approve b" }]);
  });

  it("keeps the stock keyboard when richButtons is off or rich messages are off", () => {
    for (const options of [
      { richTables: true, richButtons: false },
      { richTables: false, richButtons: true },
    ]) {
      const payload = canonicalizeTelegramPresentationPayload({ presentation: report }, options);
      expect(payload.text).not.toContain("tg-button-row");
      const buttons = (payload.channelData?.telegram as { buttons?: unknown[][] }).buttons;
      expect(buttons?.flat()).toHaveLength(3);
    }
  });

  it("never turns authored or tampered rows into buttons", () => {
    const signed = renderTelegramButtonRowIslands([[{ text: "Pay", callback_data: "pay" }]]);
    const forged = signed.replace(
      Buffer.from('"pay"').toString("hex"),
      Buffer.from('"tgapr"').toString("hex"),
    );
    const authored = '<tg-button-row data-row="00" data-sig="00">\n[Pay]\n</tg-button-row>';
    for (const text of [forged, authored]) {
      expect(richBlocks(text)).toEqual([{ type: "paragraph", text: "[Pay]" }]);
    }
    setTelegramButtonRowKeyForTests(Buffer.alloc(32, 9));
    expect(richBlocks(signed)).toEqual([{ type: "paragraph", text: "[Pay]" }]);
  });

  it("splits rows past the Bot API's 8 buttons", () => {
    const row = Array.from({ length: 10 }, (_, index) => ({
      text: `B${index}`,
      callback_data: `b${index}`,
    }));
    const blocks = richBlocks(renderTelegramButtonRowIslands([row]));
    expect(blocks.map((block) => (block.type === "buttons" ? block.buttons.length : 0))).toEqual([
      8, 2,
    ]);
  });

  it("is on only with richButtons and richMessages, never for HTML text", () => {
    const cfg = { channels: { telegram: { richMessages: true, richButtons: true } } };
    expect(resolveTelegramRichButtons({ cfg })).toBe(true);
    expect(resolveTelegramRichButtons({ cfg, htmlTextMode: true })).toBe(false);
    expect(
      resolveTelegramRichButtons({ cfg: { channels: { telegram: { richButtons: true } } } }),
    ).toBe(false);
    expect(
      resolveTelegramRichButtons({ cfg: { channels: { telegram: { richMessages: true } } } }),
    ).toBe(false);
  });
});

describe("pressed buttons", () => {
  const received = [
    { type: "paragraph", text: "TEST order A" },
    {
      type: "buttons",
      buttons: [
        { text: "Approve A", callback_data: "a", style: "success" },
        { text: "Docs", url: "https://example.com" },
      ],
    },
    { type: "paragraph", text: "TEST order B" },
    { type: "buttons", buttons: [{ text: "Approve B", callback_data: "b" }] },
  ];

  it("greys out only the pressed row of a rich message", () => {
    const row = findTelegramRichButtonRow(received, "a");
    assert(row);
    expect(row.path).toEqual([1]);
    const edited = greyOutTelegramRichButtonRow(received, row, "a");
    expect(edited?.[1]).toEqual({
      type: "buttons",
      buttons: [
        { text: "✓ Approve A", style: "success", disabled: {} },
        { text: "Docs", url: "https://example.com" },
      ],
    });
    expect(edited?.[3]).toEqual(received[3]);
    expect(received[1]).toEqual({
      type: "buttons",
      buttons: [
        { text: "Approve A", callback_data: "a", style: "success" },
        { text: "Docs", url: "https://example.com" },
      ],
    });
  });

  it("finds rows inside nested blocks and leaves media messages to the claim", () => {
    const nested = [{ type: "details", summary: "x", blocks: received }];
    expect(findTelegramRichButtonRow(nested, "b")?.path).toEqual([0, 3]);
    const withPhoto = [...received, { type: "photo", photo: [{ file_id: "x" }] }];
    const row = findTelegramRichButtonRow(withPhoto, "b");
    assert(row);
    expect(greyOutTelegramRichButtonRow(withPhoto, row, "b")).toBeUndefined();
  });

  it("greys out a whole keyboard and marks the pressed button", () => {
    expect(
      greyOutTelegramKeyboard(
        [
          [
            { text: "Yes, pay", callback_data: "yes", style: "success" },
            { text: "No", callback_data: "no" },
          ],
          [{ text: "Open", url: "https://example.com" }],
        ],
        "yes",
      ),
    ).toEqual([
      [
        { text: "✓ Yes, pay", style: "success", disabled: {} },
        { text: "No", disabled: {} },
      ],
      [{ text: "Open", url: "https://example.com" }],
    ]);
  });

  it("claims a press once, whatever order the taps land in", async () => {
    const claimed = new Map<string, unknown>();
    setTelegramButtonPressStoreForTests({
      registerIfAbsent: async (key, value) => {
        if (claimed.has(key)) {
          return false;
        }
        claimed.set(key, value);
        return true;
      },
    });
    const rowA = telegramButtonPressKey({
      chatId: -100,
      messageKey: "42",
      rowCallbackData: ["a", "skip"],
    });
    const rowASameButtons = telegramButtonPressKey({
      chatId: -100,
      messageKey: "42",
      rowCallbackData: ["skip", "a"],
    });
    const rowB = telegramButtonPressKey({ chatId: -100, messageKey: "42", rowCallbackData: ["b"] });
    expect(rowA).toBe(rowASameButtons);
    const record = { pressedAt: 1, senderId: "1", callbackData: "a" };
    const taps = await Promise.all([
      claimTelegramButtonPress(rowA, record),
      claimTelegramButtonPress(rowASameButtons, record),
    ]);
    expect(taps.toSorted()).toEqual([false, true]);
    expect(await claimTelegramButtonPress(rowB, record)).toBe(true);
    expect(telegramButtonPressKey({ accountId: "default", chatId: -100, messageKey: "42" })).toBe(
      "default:-100:42:keyboard",
    );
  });
});
