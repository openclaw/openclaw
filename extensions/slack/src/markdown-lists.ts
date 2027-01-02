import { randomUUID } from "node:crypto";
import type {
  KnownBlock,
  RichTextBlock,
  RichTextElement,
  RichTextLink,
  RichTextList,
} from "@slack/types";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { MarkdownIR, MarkdownLinkSpan } from "openclaw/plugin-sdk/text-chunking";
import { isAllowedSlackAngleToken } from "./angle-tokens.js";
import { SLACK_MAX_BLOCKS } from "./blocks-input.js";
import { SLACK_SECTION_TEXT_MAX } from "./presentation.js";

const SLACK_INLINE_TOKEN =
  /<([^>\n]+)>|((?<![\w/])(?:https?:\/\/|www\.)[^\s<>]+|(?<![\w.+-])[\w.+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+)|:([a-z0-9_+-]+):(?!\/\/)/giu;

const SLACK_NATIVE_LIST_BLOCK_ID_PREFIX = "openclaw_text_";

export function markSlackNativeLists(blocks: readonly KnownBlock[]): KnownBlock[] {
  const blockId = `${SLACK_NATIVE_LIST_BLOCK_ID_PREFIX}${randomUUID()}`;
  return blocks.map((block, index) => (index === 0 ? { ...block, block_id: blockId } : block));
}

export function readSlackNativeListMarker(
  blocks: readonly unknown[] | undefined,
): string | undefined {
  const blockId = asOptionalRecord(blocks?.[0])?.block_id;
  return typeof blockId === "string" && blockId.startsWith(SLACK_NATIVE_LIST_BLOCK_ID_PREFIX)
    ? blockId
    : undefined;
}

export function isSameSlackNativeList(
  sent: readonly unknown[] | undefined,
  returned: readonly unknown[] | undefined,
): boolean {
  const marker = readSlackNativeListMarker(sent);
  return marker !== undefined && marker === readSlackNativeListMarker(returned);
}

export type SlackNativeListProjection = {
  text: string;
  excludedRanges: Array<{ start: number; end: number }>;
};

type SlackProseRenderer = (
  source: MarkdownIR,
  start: number,
  end: number,
  bareLinks: readonly MarkdownLinkSpan[],
) => string;

export function isSlackRichTextUrl(url: string): boolean {
  return /^(?:https?:\/\/|slack:\/\/|mailto:|tel:)/iu.test(url);
}

function trimBareLink(raw: string): string {
  let link = raw;
  for (;;) {
    const last = link.at(-1);
    if (last && ".,;:!?'\"".includes(last)) {
      link = link.slice(0, -1);
    } else if (last === ")" && link.split(")").length > link.split("(").length) {
      link = link.slice(0, -1);
    } else {
      return link;
    }
  }
}

function bareLinkElement(link: string, style?: RichTextElement["style"]): RichTextLink | undefined {
  if (/^https?:\/\//iu.test(link)) {
    return /^https?:\/\/[^/?#]*[\p{L}\p{N}]/iu.test(link)
      ? { type: "link", url: link, style }
      : undefined;
  }
  if (/^www\./iu.test(link)) {
    return /^www\.[\p{L}\p{N}_-]+\.[\p{L}\p{N}]/iu.test(link)
      ? { type: "link", url: `http://${link}`, text: link, style }
      : undefined;
  }
  return { type: "link", url: `mailto:${link}`, text: link, style };
}

function slackInlineToken(
  body: string,
  style: RichTextElement["style"],
): RichTextElement | undefined {
  const pipe = body.indexOf("|");
  const target = pipe < 0 ? body : body.slice(0, pipe);
  const label = pipe < 0 ? undefined : body.slice(pipe + 1);
  if (/^@[UW][A-Z0-9]+$/u.test(target)) {
    return { type: "user", user_id: target.slice(1), style };
  }
  if (/^#[CG][A-Z0-9]+$/u.test(target)) {
    return { type: "channel", channel_id: target.slice(1), style };
  }
  if (/^!subteam\^S[A-Z0-9]+$/u.test(target)) {
    return { type: "usergroup", usergroup_id: target.slice("!subteam^".length), style };
  }
  const range = target.slice(1);
  if (target.startsWith("!") && (range === "here" || range === "channel" || range === "everyone")) {
    return { type: "broadcast", range, style };
  }
  if (isSlackRichTextUrl(target)) {
    return { type: "link", url: target, ...(label ? { text: label } : {}), style };
  }
  return undefined;
}

function pushInlineText(
  elements: RichTextElement[],
  text: string,
  style: RichTextElement["style"],
): boolean {
  let cursor = 0;
  for (const match of text.matchAll(SLACK_INLINE_TOKEN)) {
    let tokenText = match[0];
    let token: RichTextElement | undefined;
    if (match[3]) {
      token = { type: "emoji", name: match[3], style };
    } else if (match[2]) {
      tokenText = trimBareLink(match[2]);
      token = bareLinkElement(tokenText, style);
    } else {
      if (!isAllowedSlackAngleToken(match[0])) {
        return false;
      }
      token = slackInlineToken(match[1] ?? "", style);
      if (!token) {
        return false;
      }
    }
    if (!token) {
      continue;
    }
    if (cursor < match.index) {
      elements.push({ type: "text", text: text.slice(cursor, match.index), style });
    }
    elements.push(token);
    cursor = match.index + tokenText.length;
  }
  if (cursor < text.length) {
    elements.push({ type: "text", text: text.slice(cursor), style });
  }
  return true;
}

function bareLinkCrossesBoundary(
  text: string,
  offset: number,
  boundaries: ReadonlySet<number>,
): boolean {
  return [...text.matchAll(SLACK_INLINE_TOKEN)].some((match) => {
    if (!match[2]) {
      return false;
    }
    const start = offset + match.index;
    const end = start + trimBareLink(match[2]).length;
    return [...boundaries].some((boundary) => boundary > start && boundary < end);
  });
}

function resolveProseBareLinks(
  ir: MarkdownIR,
  proseStart: number,
  proseEnd: number,
): MarkdownLinkSpan[] | undefined {
  const resolved: MarkdownLinkSpan[] = [];
  for (const match of ir.text.slice(proseStart, proseEnd).matchAll(SLACK_INLINE_TOKEN)) {
    const start = proseStart + match.index;
    const tokenEnd = start + match[0].length;
    if (
      ir.styles.some(
        (span) => isCodeStyle(span.style) && span.start <= start && span.end >= tokenEnd,
      )
    ) {
      continue;
    }
    if (match[1] && !isAllowedSlackAngleToken(match[0]) && /:\/\/|www\.|@/iu.test(match[1])) {
      return undefined;
    }
    if (!match[2]) {
      continue;
    }
    const label = trimBareLink(match[2]);
    const end = start + label.length;
    const link = bareLinkElement(label);
    const owned = (span: { start: number; end: number }) => span.start <= start && span.end >= end;
    if (
      !link ||
      ir.links.some(owned) ||
      ir.styles.some((span) => isCodeStyle(span.style) && owned(span))
    ) {
      continue;
    }
    if (
      [...ir.styles, ...ir.links].some((span) =>
        [span.start, span.end].some((boundary) => boundary > start && boundary < end),
      )
    ) {
      return undefined;
    }
    resolved.push({ start, end, href: link.url });
  }
  return resolved;
}

function renderListItem(
  ir: MarkdownIR,
  itemStart: number,
  itemEnd: number,
): RichTextElement[] | undefined {
  const styles = ir.styles.filter(({ start, end }) => start < itemEnd && end > itemStart);
  const links = ir.links.filter(({ start, end }) => start < itemEnd && end > itemStart);
  const boundaries = new Set([itemStart, itemEnd]);
  for (const { start, end } of [...styles, ...links]) {
    boundaries.add(Math.max(start, itemStart));
    boundaries.add(Math.min(end, itemEnd));
  }
  if (bareLinkCrossesBoundary(ir.text.slice(itemStart, itemEnd), itemStart, boundaries)) {
    return undefined;
  }
  const elements: RichTextElement[] = [];
  let start = itemStart;
  for (const end of [...boundaries].toSorted((a, b) => a - b).slice(1)) {
    const text = ir.text.slice(start, end);
    const style: NonNullable<RichTextElement["style"]> = {};
    for (const span of styles) {
      if (span.start > start || span.end < end) {
        continue;
      }
      switch (span.style) {
        case "bold":
          style.bold = true;
          break;
        case "italic":
          style.italic = true;
          break;
        case "strikethrough":
          style.strike = true;
          break;
        case "underline":
          style.underline = true;
          break;
        case "code":
          style.code = true;
          break;
        default:
          break;
      }
    }
    const elementStyle = Object.keys(style).length ? style : undefined;
    const link = links.find((span) => span.start <= start && span.end >= end);
    start = end;
    if (link && !isSlackRichTextUrl(link.href)) {
      return undefined;
    }
    if (link) {
      elements.push({ type: "link", url: link.href, text, style: elementStyle });
    } else if (style.code) {
      elements.push({ type: "text", text, style: elementStyle });
    } else if (!pushInlineText(elements, text, elementStyle)) {
      return undefined;
    }
  }
  return elements;
}

const MAX_PROVEN_LIST_DEPTH = 2;
const NATIVE_LIST_STYLES = new Set(["bold", "italic", "strikethrough", "underline", "code"]);

function isCodeStyle(style: string): boolean {
  return style === "code" || style === "code_block";
}

function resolveItemContentEnd(ir: MarkdownIR, contentStart: number, itemEnd: number): number {
  const codeSpans = ir.styles.filter(
    ({ start, end, style }) => isCodeStyle(style) && start < itemEnd && end > contentStart,
  );
  let end = itemEnd;
  while (
    end > contentStart &&
    /\s/u.test(ir.text[end - 1] ?? "") &&
    !codeSpans.some((span) => span.start < end && span.end >= end)
  ) {
    end -= 1;
  }
  return end;
}

function richTextElementVisibleText(element: RichTextElement): string {
  switch (element.type) {
    case "text":
      return element.text;
    case "link":
      return element.text ?? element.url;
    case "emoji":
      return `:${element.name}:`;
    case "user":
    case "usergroup":
    case "broadcast":
      return "@";
    case "channel":
      return "#";
    default:
      return "";
  }
}

export function projectSlackNativeListText(
  blocks: readonly KnownBlock[],
): SlackNativeListProjection {
  const projection: SlackNativeListProjection = { text: "", excludedRanges: [] };
  for (const block of blocks) {
    if (block.type !== "rich_text") {
      continue;
    }
    for (const list of block.elements) {
      if (list.type !== "rich_text_list") {
        continue;
      }
      for (const item of list.elements) {
        projection.text += projection.text ? "\n" : "";
        for (const element of item.elements) {
          const visible = richTextElementVisibleText(element);
          const start = projection.text.length;
          projection.text += visible;
          if (visible && element.type === "text" && element.style?.code) {
            projection.excludedRanges.push({ start, end: projection.text.length });
          }
        }
      }
    }
  }
  return projection;
}

type SlackListItem = NonNullable<MarkdownIR["listItems"]>[number] & {
  listMarker: { start: number; end: number };
  start: number;
  end: number;
};

function resolveSlackListItems(ir: Pick<MarkdownIR, "listItems">): SlackListItem[] {
  return (ir.listItems ?? [])
    .filter(
      (item): item is SlackListItem =>
        item.listMarker !== undefined && item.start !== undefined && item.end !== undefined,
    )
    .toSorted((a, b) => a.start - b.start);
}

function hasTextAfterNestedItems(ir: MarkdownIR, items: readonly SlackListItem[]): boolean {
  let ownedEnd = 0;
  return items.some((item, index) => {
    const nextStart = items[index + 1]?.start ?? ir.text.length;
    ownedEnd = Math.max(ownedEnd, item.end);
    return Boolean(ir.text.slice(item.end, Math.min(ownedEnd, nextStart)).trim());
  });
}

export function isListMisrenderedBySlackMarkdown(ir: MarkdownIR): boolean {
  const items = resolveSlackListItems(ir);
  if (hasTextAfterNestedItems(ir, items)) {
    return true;
  }
  return items.some(
    (item, index) =>
      item.kind === "ordered" &&
      ((item.depth ?? 0) > 0 ||
        ((items[index - 1]?.depth ?? 0) > 0 &&
          items.slice(0, index).some(({ listId }) => listId === item.listId))),
  );
}

function hasProvenSlackListShape(ir: MarkdownIR, items: readonly SlackListItem[]): boolean {
  if (hasTextAfterNestedItems(ir, items)) {
    return false;
  }
  return items.every((item, index) => {
    const depth = item.depth ?? 0;
    const end = Math.min(item.end, items[index + 1]?.start ?? ir.text.length);
    const content = ir.text.slice(item.listMarker.end, end).trim();
    return (
      depth <= MAX_PROVEN_LIST_DEPTH &&
      (item.kind === "bullet" || (depth === 0 && /^[1-9]/u.test(ir.text.slice(item.start)))) &&
      content !== "" &&
      !content.includes("\n") &&
      !ir.styles.some(
        (span) => !NATIVE_LIST_STYLES.has(span.style) && span.start < end && span.end > item.start,
      )
    );
  });
}

function renderSlackProse(
  ir: MarkdownIR,
  start: number,
  end: number,
  renderMrkdwn: SlackProseRenderer,
): string | undefined {
  const bareLinks = resolveProseBareLinks(ir, start, end);
  if (!bareLinks) {
    return undefined;
  }
  return renderMrkdwn(ir, start, end, bareLinks).trim();
}

export function renderSlackMarkdownTextBlock(
  ir: MarkdownIR,
  renderMrkdwn: SlackProseRenderer,
): KnownBlock[] | undefined {
  const text = renderSlackProse(ir, 0, ir.text.length, renderMrkdwn);
  return text && text.length <= SLACK_SECTION_TEXT_MAX
    ? [{ type: "section", text: { type: "mrkdwn", text, verbatim: true }, expand: true }]
    : undefined;
}

export function renderSlackMarkdownLists(
  ir: MarkdownIR,
  renderMrkdwn: SlackProseRenderer,
): KnownBlock[] | undefined {
  const items = resolveSlackListItems(ir);
  if (!items.length || ir.annotations?.length || !hasProvenSlackListShape(ir, items)) {
    return undefined;
  }
  const blocks: KnownBlock[] = [];
  let richText: RichTextBlock | undefined;
  let list: RichTextList | undefined;
  let listId: number | undefined;
  let cursor = 0;
  const appendProse = (end: number) => {
    if (!ir.text.slice(cursor, end).trim()) {
      return true;
    }
    const text = renderSlackProse(ir, cursor, end, renderMrkdwn);
    if (text === undefined) {
      return false;
    }
    if (text) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text, verbatim: true } });
      richText = undefined;
      list = undefined;
    }
    return true;
  };
  for (const [index, item] of items.entries()) {
    const { start } = item;
    const markerEnd = item.listMarker.end;
    const end = Math.min(item.end, items[index + 1]?.start ?? ir.text.length);
    if (!appendProse(start)) {
      return undefined;
    }
    if (!richText) {
      richText = { type: "rich_text", elements: [] };
      blocks.push(richText);
    }
    if (!list || listId !== item.listId) {
      const offset =
        item.kind === "ordered"
          ? Number.parseInt(ir.text.slice(item.listMarker.start, markerEnd), 10) - 1
          : 0;
      list = {
        type: "rich_text_list",
        style: item.kind,
        indent: item.depth ?? 0,
        ...(offset > 0 ? { offset } : {}),
        elements: [],
      };
      listId = item.listId;
      richText.elements.push(list);
    }
    const elements = renderListItem(ir, markerEnd, resolveItemContentEnd(ir, markerEnd, end));
    if (!elements) {
      return undefined;
    }
    list.elements.push({ type: "rich_text_section", elements });
    cursor = end;
  }
  if (!appendProse(ir.text.length)) {
    return undefined;
  }
  return blocks.length > SLACK_MAX_BLOCKS ||
    blocks.some(
      (block) =>
        block.type === "section" && (block.text?.text.length ?? 0) > SLACK_SECTION_TEXT_MAX,
    )
    ? undefined
    : blocks;
}
