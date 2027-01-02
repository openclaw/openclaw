import { createGraphemeChunkEndFinder } from "openclaw/plugin-sdk/text-grapheme";
import {
  countRichTextChars,
  measureInputRichBlocks,
  normalizeInputRichBlocks,
  normalizeRichText,
  richTextToPlainString,
  type InputRichBlock,
  type RichText,
} from "./rich-block-model.js";
import { splitTelegramPlainTextChunks } from "./rich-plain-fallback.js";

export const TELEGRAM_RICH_MEDIA_LIMIT = 20;
export const TELEGRAM_RICH_TEXT_LIMIT = 32_768;

type RichBlockBudget = { chars: number; blocks: number; media: number };
type RichBlockLimits = { textLimit: number; textCapacity: number; blockLimit: number };

function addRichBlockBudget(left: RichBlockBudget, right: RichBlockBudget): RichBlockBudget {
  return {
    chars: left.chars + right.chars,
    blocks: left.blocks + right.blocks,
    media: left.media + right.media,
  };
}

function exceedsRichBlockLimits(size: RichBlockBudget, limits: RichBlockLimits): boolean {
  return (
    size.chars > limits.textLimit ||
    size.blocks > limits.blockLimit ||
    size.media > TELEGRAM_RICH_MEDIA_LIMIT
  );
}

type RichTextWrapper = Extract<RichText, { text: RichText }>;

function groupRichBlockItems<T>(
  items: readonly T[],
  limits: RichBlockLimits,
  measure: (item: T) => RichBlockBudget,
  containerBlocks = 0,
  firstChunkChars = 0,
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let size: RichBlockBudget = { chars: firstChunkChars, blocks: containerBlocks, media: 0 };
  for (const item of items) {
    const itemSize = measure(item);
    if (current.length > 0 && exceedsRichBlockLimits(addRichBlockBudget(size, itemSize), limits)) {
      chunks.push(current);
      current = [];
      size = { chars: 0, blocks: containerBlocks, media: 0 };
    }
    current.push(item);
    size = addRichBlockBudget(size, itemSize);
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function wrapRichTextFragment(fragment: RichText, wrappers: readonly RichTextWrapper[]): RichText {
  let node = fragment;
  for (let index = wrappers.length - 1; index >= 0; index -= 1) {
    node = { ...wrappers[index]!, text: node };
  }
  return node;
}

function splitRichTextByChars(text: RichText, limit: number): RichText[] {
  const pieces: RichText[] = [];
  let current: RichText[] = [];
  const findEnd = createGraphemeChunkEndFinder(richTextToPlainString(text));
  let start = 0;
  let capacity = findEnd(start, limit);
  let chars = 0;
  const flush = () => {
    if (current.length > 0) {
      pieces.push(normalizeRichText(current));
      current = [];
      start += chars;
      capacity = findEnd(start, start + limit) - start;
      chars = 0;
    }
  };
  const visit = (node: RichText, wrappers: readonly RichTextWrapper[]) => {
    if (typeof node === "string") {
      let offset = 0;
      while (offset < node.length) {
        if (chars >= capacity) {
          flush();
        }
        const end = Math.min(node.length, offset + capacity - chars);
        const fragment = node.slice(offset, end);
        current.push(wrapRichTextFragment(fragment, wrappers));
        chars += fragment.length;
        offset = end;
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) {
        visit(child, wrappers);
      }
      return;
    }
    if (
      node.type === "mathematical_expression" ||
      node.type === "custom_emoji" ||
      node.type === "date_time"
    ) {
      const atomicChars = countRichTextChars(node);
      if (chars > 0 && chars + atomicChars > capacity) {
        flush();
      }
      current.push(wrapRichTextFragment(node, wrappers));
      chars += atomicChars;
      return;
    }
    visit(node.text, [...wrappers, node]);
  };
  visit(text, []);
  flush();
  return pieces;
}

function wouldSplitListItem(block: InputRichBlock, textCapacity: number): boolean {
  return (
    block.type === "list" &&
    block.items.some((item) => measureInputRichBlocks(item.blocks).chars > textCapacity)
  );
}

function splitOversizedRichBlock(block: InputRichBlock, target: RichBlockLimits): InputRichBlock[] {
  const size = measureInputRichBlocks([block]);
  if (!exceedsRichBlockLimits(size, target)) {
    return [block];
  }
  const limits =
    size.media > TELEGRAM_RICH_MEDIA_LIMIT ? { ...target, textLimit: target.textCapacity } : target;
  const { textLimit, blockLimit } = limits;
  if (block.type === "pre") {
    const language = block.language;
    return splitTelegramPlainTextChunks(block.text, textLimit).map((piece) =>
      language ? { type: "pre", text: piece, language } : { type: "pre", text: piece },
    );
  }
  if (block.type === "paragraph" || block.type === "heading") {
    return splitRichTextByChars(block.text, textLimit).map((piece) =>
      block.type === "heading"
        ? { type: "heading", text: piece, size: block.size }
        : { type: "paragraph", text: piece },
    );
  }
  if (
    block.type === "blockquote" ||
    block.type === "details" ||
    block.type === "collage" ||
    block.type === "slideshow"
  ) {
    const wrapperChars =
      block.type === "blockquote"
        ? countRichTextChars(block.credit ?? "")
        : block.type === "details"
          ? countRichTextChars(block.summary)
          : countRichTextChars(block.caption?.text ?? "") +
            countRichTextChars(block.caption?.credit ?? "");
    const remainingText = textLimit - wrapperChars;
    const textCapacity = limits.textCapacity - wrapperChars;
    const minimumPages = Math.max(1, Math.ceil(size.media / TELEGRAM_RICH_MEDIA_LIMIT));
    const bodyChars = size.chars - wrapperChars;
    const fragmentsBody =
      block.type === "details" &&
      wrapperChars > textCapacity &&
      bodyChars > minimumPages * textCapacity &&
      (bodyChars > 2 * Math.ceil(size.chars / limits.textCapacity) * textCapacity ||
        (wrapperChars > 2 * bodyChars &&
          (minimumPages > 1 ||
            block.blocks.some((child) => wouldSplitListItem(child, textCapacity)))));
    const pieces =
      textCapacity > 0 && !fragmentsBody
        ? splitNormalizedRichBlocks(block.blocks, {
            textLimit: remainingText > 0 ? remainingText : textCapacity,
            textCapacity,
            blockLimit: Math.max(1, blockLimit - 1),
          })
        : undefined;
    if (
      !pieces ||
      (wrapperChars > 0 &&
        size.chars > limits.textCapacity &&
        pieces.some((inner) => measureInputRichBlocks(inner).chars > textCapacity))
    ) {
      const unwrapped: InputRichBlock[] = [...block.blocks];
      if (block.type === "details") {
        unwrapped.unshift({ type: "paragraph", text: block.summary });
      } else {
        if (block.type !== "blockquote" && block.caption) {
          unwrapped.push({ type: "paragraph", text: block.caption.text });
        }
        const credit = block.type === "blockquote" ? block.credit : block.caption?.credit;
        if (credit !== undefined) {
          unwrapped.push({ type: "paragraph", text: credit });
        }
      }
      return unwrapped.flatMap((child) => splitOversizedRichBlock(child, limits));
    }
    if (pieces.length === 0) {
      return [block];
    }
    if (block.type === "blockquote") {
      return pieces.map((inner, index) =>
        index === pieces.length - 1 && block.credit !== undefined
          ? { type: "blockquote", blocks: inner, credit: block.credit }
          : { type: "blockquote", blocks: inner },
      );
    }
    if (block.type === "details") {
      return pieces.map((inner) => ({ ...block, blocks: inner }));
    }
    const { caption, ...album } = block;
    const albumPieces: InputRichBlock[] = [];
    for (const [index, inner] of pieces.entries()) {
      albumPieces.push(
        index === 0 && caption !== undefined
          ? { ...album, blocks: inner, caption }
          : { ...album, blocks: inner },
      );
    }
    return albumPieces;
  }
  if (block.type === "table") {
    if (block.cells.some((row) => row.some((cell) => (cell.rowspan ?? 1) > 1))) {
      return [block];
    }
    const { caption, ...tableRest } = block;
    const pieces: InputRichBlock[] = [];
    const groups = groupRichBlockItems(
      block.cells,
      limits,
      (row) => ({
        chars: row.reduce((total, cell) => total + countRichTextChars(cell.text ?? ""), 0),
        blocks: 1,
        media: 0,
      }),
      1,
      countRichTextChars(caption ?? ""),
    );
    for (const cells of groups) {
      pieces.push(
        pieces.length === 0 && caption !== undefined
          ? { ...tableRest, cells, caption }
          : { ...tableRest, cells },
      );
    }
    return pieces;
  }
  if (block.type === "list") {
    const expandedItems: typeof block.items = [];
    for (const item of block.items) {
      const itemSize = measureInputRichBlocks(item.blocks);
      if (itemSize.media <= TELEGRAM_RICH_MEDIA_LIMIT && itemSize.chars <= limits.textCapacity) {
        expandedItems.push(item);
        continue;
      }
      for (const blocks of splitNormalizedRichBlocks(item.blocks, {
        ...limits,
        textLimit: limits.textCapacity,
        blockLimit: Math.max(1, blockLimit - 2),
      })) {
        expandedItems.push({ ...item, blocks });
      }
    }
    return groupRichBlockItems(
      expandedItems,
      limits,
      (item) => {
        const measured = measureInputRichBlocks(item.blocks);
        return { ...measured, blocks: measured.blocks + 1 };
      },
      1,
    ).map((items) => ({ type: "list", items }));
  }
  return [block];
}

function splitNormalizedRichBlocks(
  blocks: readonly InputRichBlock[],
  limits: RichBlockLimits,
): InputRichBlock[][] {
  const expanded = blocks.flatMap((block) => splitOversizedRichBlock(block, limits));
  return groupRichBlockItems(expanded, limits, (block) => measureInputRichBlocks([block]));
}

export function splitTelegramRichBlocks(
  blocks: readonly InputRichBlock[],
  options: { blockLimit?: number; textLimit?: number } = {},
): InputRichBlock[][] {
  return splitNormalizedRichBlocks(normalizeInputRichBlocks(blocks), {
    blockLimit: Math.max(1, Math.floor(options.blockLimit ?? 500)),
    textLimit: Math.max(
      1,
      Math.min(TELEGRAM_RICH_TEXT_LIMIT, Math.floor(options.textLimit ?? TELEGRAM_RICH_TEXT_LIMIT)),
    ),
    textCapacity: TELEGRAM_RICH_TEXT_LIMIT,
  });
}
