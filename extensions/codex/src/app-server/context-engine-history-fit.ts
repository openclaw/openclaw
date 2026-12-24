import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { type Frame, findFrames } from "./context-engine-history-frames.js";
import { HISTORY_ROW_SEPARATOR, renderCodexHistoryRow } from "./context-engine-history-items.js";

type TextBlock = { type: "text"; text: string };
type RowText = { text: string; frames: Frame[] };
type RowShape = { textChars: number; images: number };

const SHORTEST_USEFUL_EXCERPT_CHARS = 200;

function isTextBlock(block: { type: string }): block is TextBlock {
  return block.type === "text";
}

function readBlocks(row: AgentMessage) {
  if (row.role !== "user" && row.role !== "assistant" && row.role !== "custom") {
    return [];
  }
  return typeof row.content === "string"
    ? [{ type: "text" as const, text: row.content }]
    : row.content;
}

function isToolWork(row: AgentMessage) {
  return row.role === "toolResult" || readBlocks(row).some((block) => block.type === "toolCall");
}

function countImages(row: AgentMessage) {
  return readBlocks(row).filter((block) => block.type === "image").length;
}

function readText(row: AgentMessage) {
  return readBlocks(row)
    .map((block) => (isTextBlock(block) ? block.text.trim() : ""))
    .filter(Boolean)
    .join("\n");
}

function readRowText(row: AgentMessage): RowText {
  const text = readText(row);
  const atomic = row.role === "user" && row.synthetic === true;
  return { text, frames: atomic ? [{ start: 0, end: text.length }] : findFrames(text) };
}

function hasMessage(row: AgentMessage) {
  return countImages(row) > 0 || readText(row).length > 0;
}

function countFirstExcerptChars({ text, frames }: RowText) {
  const [first] = frames;
  const openingFrameChars = first?.start === 0 ? first.end : 0;
  return Math.min(text.length, Math.max(SHORTEST_USEFUL_EXCERPT_CHARS, openingFrameChars));
}

function countKeptChars({ text, frames }: RowText, maxChars: number) {
  const end = truncateUtf16Safe(text, maxChars).length;
  const cutFrame = frames.find((frame) => frame.start < end && end < frame.end);
  return text.slice(0, cutFrame?.start ?? end).trimEnd().length;
}

function limitBlocks<Block extends { type: string }>(
  blocks: ReadonlyArray<Block | TextBlock>,
  rowText: RowText,
  { textChars, images }: RowShape,
): Array<Block | TextBlock> {
  const keptChars = countKeptChars(rowText, textChars);
  const cutChars = rowText.text.length - keptChars;
  const limited: Array<Block | TextBlock> = [];
  let imagesLeft = images;
  let start = 0;
  for (const block of blocks) {
    if (block.type === "image") {
      if (imagesLeft > 0) {
        limited.push(block);
      }
      imagesLeft -= 1;
      continue;
    }
    if (!isTextBlock(block)) {
      limited.push(block);
      continue;
    }
    const text = block.text.trim();
    if (!text) {
      continue;
    }
    const end = start + text.length;
    if (start < keptChars) {
      const marker = cutChars > 0 && keptChars <= end ? `\n[truncated ${cutChars} chars]` : "";
      limited.push({ type: "text", text: `${text.slice(0, keptChars - start)}${marker}` });
    }
    start = end + 1;
  }
  return limited;
}

function limitRow(row: AgentMessage, rowText: RowText, shape: RowShape): AgentMessage {
  if (row.role === "assistant") {
    const blocks = row.content.filter((block) => block.type !== "thinking");
    return { ...row, content: limitBlocks(blocks, rowText, shape) };
  }
  if (row.role === "user" || row.role === "custom") {
    const blocks =
      typeof row.content === "string"
        ? [{ type: "text" as const, text: row.content }]
        : row.content;
    return { ...row, content: limitBlocks(blocks, rowText, shape) };
  }
  return row;
}

function measureRow(row: AgentMessage) {
  const { label, body } = renderCodexHistoryRow(row);
  return body ? HISTORY_ROW_SEPARATOR.length + label.length + body.length : 0;
}

function shapeRow(row: AgentMessage, rowText: RowText, shape: RowShape) {
  const complete = limitRow(row, rowText, { ...shape, textChars: Infinity });
  const shortened = limitRow(row, rowText, shape);
  return shape.textChars > 0 && measureRow(shortened) >= measureRow(complete)
    ? complete
    : shortened;
}

export function fitCodexMissedHistory(rows: readonly AgentMessage[], maxChars: number) {
  const rowTexts = rows.map(readRowText);
  const shapes = new Map<number, RowShape>();
  let room = maxChars + HISTORY_ROW_SEPARATOR.length;
  const measure = (index: number, shape: RowShape | undefined) =>
    shape ? measureRow(shapeRow(rows[index]!, rowTexts[index]!, shape)) : 0;
  const shaped = (index: number) => shapeRow(rows[index]!, rowTexts[index]!, shapes.get(index)!);
  const place = (index: number, shape: RowShape) => {
    room += measure(index, shapes.get(index)) - measure(index, shape);
    shapes.set(index, shape);
  };
  const grow = (index: number, key: keyof RowShape, limit: number) => {
    const shape = shapes.get(index)!;
    const available = room + measure(index, shape);
    let low = shape[key];
    let high = limit;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (measure(index, { ...shape, [key]: middle }) <= available) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    place(index, { ...shape, [key]: low });
  };

  const newestFirst = [...rows.keys()].toReversed();
  const toolWork = newestFirst.filter((index) => isToolWork(rows[index]!));
  const messages = newestFirst.filter((index) => !isToolWork(rows[index]!));
  for (const index of toolWork) {
    place(index, { textChars: 0, images: 0 });
  }
  if (room < 0) {
    return undefined;
  }

  let newestLeftOut = -1;
  for (const index of messages) {
    const textChars = countFirstExcerptChars(rowTexts[index]!);
    const excerpt = { textChars, images: textChars > 0 ? 0 : 1 };
    if (measure(index, excerpt) > room) {
      newestLeftOut = index;
      break;
    }
    place(index, excerpt);
  }
  const keptMessages = messages.filter((index) => index > newestLeftOut);
  const keptToolText: number[] = [];
  for (const index of toolWork) {
    const textChars = countFirstExcerptChars(rowTexts[index]!);
    if (index < newestLeftOut || textChars === 0) {
      continue;
    }
    grow(index, "textChars", textChars);
    if (!hasMessage(shaped(index))) {
      break;
    }
    keptToolText.push(index);
  }
  for (const index of [...keptMessages, ...keptToolText]) {
    grow(index, "textChars", rowTexts[index]!.text.length);
  }
  for (const index of keptMessages) {
    grow(index, "images", countImages(rows[index]!));
  }

  const fitted = [...rows.keys()].filter((index) => shapes.has(index)).map(shaped);
  const omittedMessages = rows.filter(hasMessage).length - fitted.filter(hasMessage).length;
  const notice: AgentMessage = {
    role: "user",
    content: `${omittedMessages} earlier ${omittedMessages === 1 ? "message was" : "messages were"} left out and can be read in the session history.`,
    timestamp: 0,
  };
  return {
    omittedMessages,
    rows: omittedMessages > 0 && measureRow(notice) <= room ? [notice, ...fitted] : fitted,
  };
}
