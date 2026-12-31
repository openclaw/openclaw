import { isDeepStrictEqual } from "node:util";
import type { InlineKeyboardMarkup, InputRichBlockButtons } from "grammy/types";
import type { MarkdownTableMode } from "openclaw/plugin-sdk/config-contracts";
import {
  agentControlText,
  isMessagePresentationInteractiveBlock,
  resolveMessagePresentationButtonAction,
  type MessagePresentation,
} from "openclaw/plugin-sdk/interactive-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import {
  inputRichBlocksToPlainText,
  normalizeRichText,
  type InputRichBlock,
} from "./rich-block-model.js";
import { splitTelegramRichBlocksWithRows } from "./rich-block-split.js";
import {
  buildTelegramRichBlocksPlan,
  buildTelegramRichMarkdownPlan,
  TELEGRAM_RICH_TEXT_LIMIT,
  type TelegramRichMessagePlan,
} from "./rich-message.js";

const TEXT_SEPARATOR = "\n\n";

/**
 * Where keyboard rows sit inside a rich message: its text in order, each entry followed by that
 * many rows. It travels beside the unchanged text and keyboard. A message whose text or keyboard
 * it no longer matches is sent with the keyboard.
 */
export type TelegramButtonPlacement = ReadonlyArray<{ text: string; rows: number }>;

type KeyboardRows = InlineKeyboardMarkup["inline_keyboard"];

/**
 * Whether every control of a payload may sit inside the message: links and the agent's own
 * callbacks. Questions, approvals and commands have handlers that edit the keyboard, and a
 * caption has no rows, so those payloads keep all of their controls in the keyboard.
 */
export function canPlaceTelegramButtonRows(
  payload: ReplyPayload,
  presentation: MessagePresentation,
): boolean {
  if (
    payload.mediaUrl?.trim() ||
    payload.mediaUrls?.some((url) => url.trim()) ||
    payload.channelData?.askUser !== undefined
  ) {
    return false;
  }
  return presentation.blocks.filter(isMessagePresentationInteractiveBlock).every((block) =>
    (block.type === "buttons" ? block.buttons : block.options).every((control) => {
      const action = resolveMessagePresentationButtonAction(control);
      return (
        action?.type === "url" ||
        action?.type === "web-app" ||
        (action?.type === "callback" && agentControlText(action.value) !== undefined)
      );
    }),
  );
}

/**
 * Place each control block's rows under the presentation text since the previous rows.
 * Undefined when some rows would have no text of their own above them.
 */
export function placeTelegramButtonRows(params: {
  text: string;
  blockTexts: readonly string[];
  controls: ReadonlyArray<{ textBlocks: number; rows: number }>;
}): TelegramButtonPlacement | undefined {
  const join = (texts: readonly string[]) =>
    texts.filter((text) => text.trim()).join(TEXT_SEPARATOR);
  const lead = params.text.slice(0, params.text.length - join(params.blockTexts).length).trimEnd();
  const placement: Array<{ text: string; rows: number }> = lead ? [{ text: lead, rows: 0 }] : [];
  let start = 0;
  for (const { textBlocks, rows } of params.controls) {
    if (rows === 0) {
      continue;
    }
    const text = join(params.blockTexts.slice(start, textBlocks));
    const previous = placement.at(-1);
    if (text) {
      placement.push({ text, rows });
    } else if (previous?.rows) {
      previous.rows += rows;
    } else {
      return undefined;
    }
    start = textBlocks;
  }
  const rest = join(params.blockTexts.slice(start));
  if (rest) {
    placement.push({ text: rest, rows: 0 });
  }
  return start > 0 ? placement : undefined;
}

/**
 * Plan the pages of a rich message with the keyboard's rows inside it, each on one page with its
 * text. Without its rows, the message is the one `plan` sends. Undefined, so that the keyboard
 * carries all of the buttons, when it would not be (Markdown that spans two items, such as a link
 * definition) or when a page cannot hold an item and its rows.
 */
export function planTelegramButtonRowPages(params: {
  plan: TelegramRichMessagePlan;
  keyboard: KeyboardRows;
  placement: TelegramButtonPlacement;
  textLimit: number;
  tableMode?: MarkdownTableMode;
}): TelegramRichMessagePlan[] | undefined {
  const { plan, keyboard, placement, tableMode } = params;
  if (placement.reduce((total, { rows }) => total + rows, 0) !== keyboard.length) {
    return undefined;
  }
  const { blocks: planned, skip_entity_detection: skipEntityDetection } = plan.richMessage;
  const pending = keyboard.map(toButtonRowBlock);
  const entries = placement.map(({ text, rows }) => ({
    blocks: buildTelegramRichMarkdownPlan(text, { tableMode, skipEntityDetection }).richMessage
      .blocks,
    rows: pending.splice(0, rows),
  }));
  for (const [index, { blocks }] of entries.entries()) {
    const [first] = blocks;
    if (first?.type === "paragraph" && entries[index - 1]?.blocks.at(-1)?.type === "paragraph") {
      first.text = normalizeRichText(["\n", first.text]);
    }
  }
  if (
    !isDeepStrictEqual(
      joinAdjacentLists(entries.flatMap(({ blocks }) => blocks)),
      joinAdjacentLists(planned),
    ) ||
    entries.some(({ blocks, rows }) => rows.length && !inputRichBlocksToPlainText(blocks).trim())
  ) {
    return undefined;
  }
  const labelChars = keyboard.flat().reduce((total, button) => total + button.text.length, 0);
  return splitTelegramRichBlocksWithRows(entries, {
    textLimit: Math.min(params.textLimit, TELEGRAM_RICH_TEXT_LIMIT - labelChars),
  })?.map((blocks, index) => {
    const keyboardRows = blocks.flatMap((block) =>
      block.type === "buttons" ? [toKeyboardRow(block)] : [],
    );
    return Object.assign(buildTelegramRichBlocksPlan(blocks, { skipEntityDetection }), {
      degradationReasons: index === 0 ? plan.degradationReasons : [],
      ...(keyboardRows.length > 0 ? { keyboardRows } : {}),
    });
  });
}

function joinAdjacentLists(blocks: readonly InputRichBlock[]): InputRichBlock[] {
  const joined: InputRichBlock[] = [];
  for (const block of blocks) {
    const last = joined.at(-1);
    if (block.type === "list" && last?.type === "list") {
      joined[joined.length - 1] = { type: "list", items: [...last.items, ...block.items] };
    } else {
      joined.push(block);
    }
  }
  return joined;
}

function toButtonRowBlock(row: KeyboardRows[number]): InputRichBlockButtons {
  // SAFETY: buildInlineKeyboard makes link, callback, web-app and disabled buttons, which rows take unchanged.
  return { type: "buttons", buttons: row as InputRichBlockButtons["buttons"] };
}

function toKeyboardRow(block: InputRichBlockButtons): KeyboardRows[number] {
  // SAFETY: only toButtonRowBlock makes these blocks, from keyboard buttons.
  return block.buttons as KeyboardRows[number];
}
