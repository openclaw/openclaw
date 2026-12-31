import type { InputRichBlockButtons } from "grammy/types";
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

const TELEGRAM_RICH_MEDIA_LIMIT = 50;

type RichBlockBudget = { chars: number; blocks: number; media: number };
type RichBlockLimits = { textLimit: number; blockLimit: number };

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

function splitOversizedRichBlock(block: InputRichBlock, limits: RichBlockLimits): InputRichBlock[] {
  const { textLimit, blockLimit } = limits;
  if (!exceedsRichBlockLimits(measureInputRichBlocks([block]), limits)) {
    return [block];
  }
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
    if (
      block.blocks.length === 0 ||
      remainingText < 0 ||
      (remainingText === 0 && measureInputRichBlocks(block.blocks).chars > 0)
    ) {
      return [block];
    }
    const pieces = splitTelegramRichBlocks(block.blocks, {
      textLimit: Math.max(1, remainingText),
      blockLimit: Math.max(1, blockLimit - 1),
    });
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
    return groupRichBlockItems(
      block.items,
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

type RichBlockLimitOptions = { blockLimit?: number; textLimit?: number };

function resolveRichBlockLimits(options: RichBlockLimitOptions): RichBlockLimits {
  return {
    textLimit: Math.max(1, Math.floor(options.textLimit ?? 32_768)),
    blockLimit: Math.max(1, Math.floor(options.blockLimit ?? 500)),
  };
}

export function splitTelegramRichBlocks(
  blocks: readonly InputRichBlock[],
  options: RichBlockLimitOptions = {},
): InputRichBlock[][] {
  if (blocks.length === 0) {
    return [];
  }
  const limits = resolveRichBlockLimits(options);
  const expanded = normalizeInputRichBlocks(blocks).flatMap((block) =>
    splitOversizedRichBlock(block, limits),
  );
  return groupRichBlockItems(expanded, limits, (block) => measureInputRichBlocks([block]));
}

function withoutLeadingBlankLine(blocks: InputRichBlock[]): InputRichBlock[] {
  const [first, ...rest] = blocks;
  return first?.type === "paragraph" && Array.isArray(first.text) && first.text[0] === "\n"
    ? [{ type: "paragraph", text: first.text.slice(1) }, ...rest]
    : blocks;
}

/**
 * Split entries into pages, keeping an entry that has button rows whole. A page starts without the
 * blank line that separates it from the one before. Undefined when such an entry does not fit.
 */
export function splitTelegramRichBlocksWithRows(
  entries: ReadonlyArray<{
    blocks: readonly InputRichBlock[];
    rows: readonly InputRichBlockButtons[];
  }>,
  options: RichBlockLimitOptions,
): InputRichBlock[][] | undefined {
  const limits = resolveRichBlockLimits(options);
  const units: InputRichBlock[][] = [];
  for (const { blocks, rows } of entries) {
    const normalized = normalizeInputRichBlocks(blocks);
    if (rows.length === 0) {
      units.push(
        ...normalized.flatMap((block) =>
          splitOversizedRichBlock(block, limits).map((piece) => [piece]),
        ),
      );
      continue;
    }
    const unit = [...normalized, ...rows];
    if (exceedsRichBlockLimits(measureInputRichBlocks(withoutLeadingBlankLine(unit)), limits)) {
      return undefined;
    }
    units.push(unit);
  }
  return groupRichBlockItems(units, limits, measureInputRichBlocks).map((page) =>
    withoutLeadingBlankLine(page.flat()),
  );
}
