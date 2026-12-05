import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";
import type { InputRichBlock, RichText } from "./rich-block-model.js";
import { splitTelegramPlainTextChunks } from "./rich-plain-fallback.js";
import type { TelegramTextDeliveryPage } from "./telegram-text-delivery.js";

// This is transport data, not a queue handle. Decode only Telegram's text
// renderings, never media, controls, routing, authority, or callable members.
const flag = z.literal(true).optional();
const dateFormat = z.custom<
  NonNullable<Extract<RichText, { type: "date_time" }>["date_time_format"]>
>((value) => typeof value === "string" && /^(?:r|w?[dD]?[tT]?)$/u.test(value));
const inline: z.ZodType<RichText> = z.lazy(() =>
  z.union([
    z.string(),
    z.array(inline),
    z.strictObject({
      type: z.enum([
        "bold",
        "italic",
        "underline",
        "strikethrough",
        "code",
        "spoiler",
        "marked",
        "subscript",
        "superscript",
      ]),
      text: inline,
    }),
    z.strictObject({ type: z.literal("url"), text: inline, url: z.string() }),
    z.strictObject({
      type: z.literal("text_mention"),
      text: inline,
      user: z.strictObject({ id: z.int(), is_bot: z.boolean(), first_name: z.string() }),
    }),
    z.strictObject({ type: z.literal("anchor_link"), text: inline, anchor_name: z.string() }),
    z.strictObject({
      type: z.literal("date_time"),
      text: inline,
      unix_time: z.int(),
      date_time_format: dateFormat,
    }),
    z.strictObject({ type: z.literal("mathematical_expression"), expression: z.string() }),
    z.strictObject({
      type: z.literal("custom_emoji"),
      custom_emoji_id: z.string(),
      alternative_text: z.string(),
    }),
  ]),
);
const textBlock: z.ZodType<InputRichBlock> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("paragraph"), text: inline }),
    z.strictObject({ type: z.literal("footer"), text: inline }),
    z.strictObject({
      type: z.literal("heading"),
      text: inline,
      size: z.literal([1, 2, 3, 4, 5, 6]),
    }),
    z.strictObject({ type: z.literal("pre"), text: z.string(), language: z.string().optional() }),
    z.strictObject({
      type: z.literal("blockquote"),
      blocks: z.array(textBlock),
      credit: inline.optional(),
    }),
    z.strictObject({ type: z.literal("pullquote"), text: inline, credit: inline.optional() }),
    z.strictObject({
      type: z.literal("details"),
      blocks: z.array(textBlock),
      summary: inline,
      is_open: flag,
    }),
    z.strictObject({
      type: z.literal("list"),
      items: z.array(
        z.strictObject({
          blocks: z.array(textBlock),
          value: z.int().optional(),
          type: z.enum(["a", "A", "i", "I", "1"]).optional(),
        }),
      ),
    }),
    z.strictObject({
      type: z.literal("table"),
      cells: z.array(
        z.array(
          z.strictObject({
            text: inline.optional(),
            is_header: flag,
            colspan: z.int().optional(),
            rowspan: z.int().optional(),
            align: z.enum(["left", "center", "right"]).optional(),
            valign: z.enum(["top", "middle", "bottom"]).optional(),
          }),
        ),
      ),
      is_bordered: flag,
      is_striped: flag,
      caption: inline.optional(),
    }),
    z.strictObject({ type: z.literal("divider") }),
    z.strictObject({ type: z.literal("anchor"), name: z.string() }),
    z.strictObject({ type: z.literal("mathematical_expression"), expression: z.string() }),
  ]),
);
const richMessage = z.strictObject({ blocks: z.array(textBlock), skip_entity_detection: flag });

export function freezeTelegramCommandPages(
  pages: readonly TelegramTextDeliveryPage[],
): TelegramTextDeliveryPage[] {
  if (
    pages.some(
      (p) =>
        !p.plainText.trim() || (p.richMessage && !richMessage.safeParse(p.richMessage).success),
    )
  ) {
    return [];
  }
  return pages.map(({ fullSourceText: _draftSource, ...page }) => {
    const chunks = page.richMessage ? splitTelegramPlainTextChunks(page.plainText) : [];
    return chunks.length <= 1
      ? page
      : {
          ...page,
          fallback: chunks.map((text): TelegramTextDeliveryPage => ({
            plainText: text,
            sourceText: text,
            sourceTextMode: "markdown",
            literalOnly: page.literalOnly,
          })),
        };
  });
}

const plain = z.strictObject({
  plainText: z.string(),
  sourceText: z.string(),
  sourceTextMode: z.literal("markdown"),
  literalOnly: flag,
});
const page: z.ZodType<TelegramTextDeliveryPage> = z.strictObject({
  ...plain.shape,
  sourceTextMode: z.enum(["markdown", "html"]),
  htmlText: z.string().optional(),
  richMessage: richMessage.optional(),
  degradationReasons: z.array(z.enum(["list-limit", "table-ascii", "nesting-limit"])).optional(),
  fallback: z.array(plain).optional(),
});
const plan = z.strictObject({
  deliveryId: z.string(),
  remaining: z.array(page).nonempty(),
  accepted: z.int().nonnegative(),
  transcriptMessageId: z.string().optional(),
});
export type TelegramCommandText = {
  remaining: readonly TelegramTextDeliveryPage[];
  accepted: number;
  transcriptMessageId?: string;
};

export function readTelegramCommandText(
  payload: ReplyPayload,
  deliveryId: string,
): TelegramCommandText | undefined {
  const telegram = payload.channelData?.telegram;
  if (!isRecord(telegram) || telegram.preparedCommand === undefined) {
    return undefined;
  }
  const candidate = telegram.preparedCommand;
  if (
    !isRecord(candidate) ||
    candidate.deliveryId !== deliveryId ||
    !Array.isArray(candidate.remaining) ||
    candidate.remaining.length > (payload.text?.length ?? 0)
  ) {
    throw new Error("Invalid Telegram prepared command envelope");
  }
  const decoded = plan.safeParse(candidate);
  if (
    !decoded.success ||
    decoded.data.remaining.map((p) => p.plainText).join("\n") !== payload.text ||
    decoded.data.remaining.some(
      (p) => p.fallback && p.fallback.map((part) => part.plainText).join("") !== p.plainText,
    )
  ) {
    throw new Error("Telegram prepared command text does not match this delivery");
  }
  return decoded.data;
}
