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
type RichBlockLimits = {
  textLimit: number;
  textCapacity: number;
  blockLimit: number;
  preserveText?: boolean;
};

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

type PageReservation = { last: boolean; reserved: RichBlockLimits };

function groupRichBlockItems<T>(
  items: readonly T[],
  limits: RichBlockLimits,
  measure: (item: T) => RichBlockBudget,
  containerBlocks = 0,
  edge?: PageReservation,
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let size: RichBlockBudget = { chars: 0, blocks: containerBlocks, media: 0 };
  for (const [index, item] of items.entries()) {
    const itemSize = measure(item);
    const pageLimits =
      edge && (edge.last ? index === items.length - 1 : chunks.length === 0)
        ? edge.reserved
        : limits;
    if (
      current.length > 0 &&
      exceedsRichBlockLimits(addRichBlockBudget(size, itemSize), pageLimits)
    ) {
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

type RichWrapper = Extract<
  InputRichBlock,
  { type: "blockquote" | "details" | "collage" | "slideshow" }
>;

function fragmentsChild(
  block: InputRichBlock,
  capacity: number,
  overhead: number,
  inItem = false,
): boolean {
  if (block.type === "list") {
    return block.items.some((item) =>
      item.blocks.some((child) => fragmentsChild(child, capacity, overhead, true)),
    );
  }
  if (block.type === "paragraph" || block.type === "heading" || block.type === "pre") {
    const chars = countRichTextChars(block.text);
    if (inItem) {
      return chars > capacity;
    }
    const pages = Math.ceil((chars + overhead) / (capacity + overhead));
    return chars > 2 * pages * capacity;
  }
  return false;
}

function splitWrapper(
  block: RichWrapper,
  limits: RichBlockLimits,
  size: RichBlockBudget,
): InputRichBlock[] | undefined {
  const overhead =
    block.type === "blockquote"
      ? countRichTextChars(block.credit ?? "")
      : block.type === "details"
        ? countRichTextChars(block.summary)
        : countRichTextChars(block.caption?.text ?? "") +
          countRichTextChars(block.caption?.credit ?? "");
  const capacity = limits.textCapacity - overhead;
  const bodyChars = size.chars - overhead;
  if (capacity < 0) {
    return undefined;
  }
  const overMedia = size.media > TELEGRAM_RICH_MEDIA_LIMIT;
  const body = {
    ...limits,
    preserveText: limits.preserveText || overMedia,
    blockLimit: Math.max(1, limits.blockLimit - 1),
  };
  const target = limits.textLimit - overhead;
  const reserved = {
    ...body,
    textCapacity: capacity,
    textLimit: target > 0 ? target : capacity,
  };
  if (block.type === "details") {
    const tight = overhead > capacity && bodyChars > capacity;
    if (
      tight &&
      (capacity <= 1 || block.blocks.some((child) => fragmentsChild(child, capacity, overhead)))
    ) {
      return undefined;
    }
    const pages = splitNormalizedRichBlocks(block.blocks, reserved);
    const captionCharsPerPhoto = Math.floor(capacity / TELEGRAM_RICH_MEDIA_LIMIT);
    if (
      tight &&
      overMedia &&
      captionCharsPerPhoto === 0 &&
      pages.length > Math.ceil(size.media / TELEGRAM_RICH_MEDIA_LIMIT)
    ) {
      return undefined;
    }
    const sections: InputRichBlock[] = [];
    for (const blocks of pages) {
      sections.push({ ...block, blocks });
    }
    return sections;
  }
  const last = block.type === "blockquote";
  const boundary = last ? block.blocks.at(-1) : block.blocks[0];
  if (capacity === 0 && boundary && measureInputRichBlocks([boundary]).chars > 0) {
    return undefined;
  }
  const pages = splitNormalizedRichBlocks(
    block.blocks,
    body,
    overhead ? { last, reserved } : undefined,
  );
  if (block.type === "blockquote") {
    return pages.map((blocks, index) =>
      index === pages.length - 1 && block.credit !== undefined
        ? { type: "blockquote", blocks, credit: block.credit }
        : { type: "blockquote", blocks },
    );
  }
  const { caption, ...album } = block;
  const albums: InputRichBlock[] = [];
  for (const [index, blocks] of pages.entries()) {
    albums.push(
      index === 0 && caption !== undefined ? { ...album, blocks, caption } : { ...album, blocks },
    );
  }
  return albums;
}

function splitOversizedRichBlock(block: InputRichBlock, limits: RichBlockLimits): InputRichBlock[] {
  const size = measureInputRichBlocks([block]);
  if (!exceedsRichBlockLimits(size, limits)) {
    return [block];
  }
  const { textLimit, blockLimit } = limits;
  const fragmentLimit = limits.preserveText ? limits.textCapacity : textLimit;
  if (block.type === "pre") {
    const language = block.language;
    return splitTelegramPlainTextChunks(block.text, fragmentLimit).map((piece) =>
      language ? { type: "pre", text: piece, language } : { type: "pre", text: piece },
    );
  }
  if (block.type === "paragraph" || block.type === "heading") {
    return splitRichTextByChars(block.text, fragmentLimit).map((piece) =>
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
    const pages = splitWrapper(block, limits, size);
    if (
      pages &&
      pages.every((page) => measureInputRichBlocks([page]).chars <= limits.textCapacity)
    ) {
      return pages.length > 0 ? pages : [block];
    }
    const unwrapped = [...block.blocks];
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
      caption === undefined
        ? undefined
        : {
            last: false,
            reserved: { ...limits, textLimit: textLimit - countRichTextChars(caption) },
          },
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
      const childLimits = {
        ...limits,
        preserveText: true,
        textLimit: itemSize.media > TELEGRAM_RICH_MEDIA_LIMIT ? textLimit : limits.textCapacity,
        blockLimit: Math.max(1, blockLimit - 2),
      };
      for (const blocks of splitNormalizedRichBlocks(item.blocks, childLimits)) {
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
  edge?: PageReservation,
): InputRichBlock[][] {
  const edgeIndex = edge?.last ? blocks.length - 1 : 0;
  const expanded = blocks.flatMap((block, index) =>
    splitOversizedRichBlock(block, edge && index === edgeIndex ? edge.reserved : limits),
  );
  const noTextFits =
    limits.preserveText &&
    limits.textLimit < limits.textCapacity &&
    expanded.every((child) => {
      const { chars } = measureInputRichBlocks([child]);
      return chars === 0 || chars > limits.textLimit;
    });
  return groupRichBlockItems(
    expanded,
    noTextFits ? { ...limits, textLimit: limits.textCapacity } : limits,
    (block) => measureInputRichBlocks([block]),
    0,
    edge,
  );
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
