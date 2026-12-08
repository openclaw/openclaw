import type { KnownBlock, RichTextBlock, RichTextElement, RichTextList } from "@slack/types";
import type { MarkdownIR } from "openclaw/plugin-sdk/text-chunking";
import { isAllowedSlackAngleToken } from "./angle-tokens.js";
import { SLACK_MAX_BLOCKS } from "./blocks-input.js";
import { SLACK_SECTION_TEXT_MAX } from "./presentation.js";

// Match Slack's inline tokens and the bare links Slack linkifies in mrkdwn text.
// Code and Markdown links already have their own spans and take precedence.
// Leftmost-first scanning lets a link consume colons that would otherwise look like emoji,
// and an emoji never ends at a URL scheme separator such as "Docs:https://".
const SLACK_INLINE_TOKEN =
  /<([^<>\n]+)>|((?<![\w/])(?:https?:\/\/|www\.)[^\s<>]+|(?<![\w.+-])[\w.+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+)|:([a-z0-9_+-]+):(?!\/\/)/giu;

/** The plain-text view of native list items, with code-styled ranges marked inert. */
export type SlackNativeListProjection = {
  text: string;
  excludedRanges: Array<{ start: number; end: number }>;
};

function isSlackRichTextUrl(url: string): boolean {
  return /^(?:https?:\/\/|slack:\/\/|mailto:|tel:)/iu.test(url);
}

// Trailing sentence punctuation and unbalanced closing parentheses belong to the prose.
function trimBareLink(raw: string): string {
  let link = raw;
  for (;;) {
    const last = link.at(-1);
    if (last && ".,;:!?'\"*_~".includes(last)) {
      link = link.slice(0, -1);
    } else if (last === ")" && link.split(")").length > link.split("(").length) {
      link = link.slice(0, -1);
    } else {
      return link;
    }
  }
}

function bareLinkElement(
  link: string,
  style: RichTextElement["style"],
): RichTextElement | undefined {
  if (/^https?:\/\//iu.test(link)) {
    return /^https?:\/\/[^/?#]*\w/iu.test(link) ? { type: "link", url: link, style } : undefined;
  }
  if (/^www\./iu.test(link)) {
    return /^www\.[\w-]+\.\w/iu.test(link)
      ? { type: "link", url: `http://${link}`, text: link, style }
      : undefined;
  }
  return { type: "link", url: `mailto:${link}`, text: link, style };
}

function slackInlineToken(
  body: string,
  style: RichTextElement["style"],
): RichTextElement | undefined {
  const [target = "", label] = body.split("|", 2);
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

// Returns false when the text holds a Slack token that native elements cannot carry.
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
      token = slackInlineToken(match[1] ?? "", style);
      // Slack renders tokens such as <!date^...> in mrkdwn; plain native text would show raw syntax.
      if (!token && isAllowedSlackAngleToken(match[0])) {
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
    if (link && !style.code) {
      elements.push(
        isSlackRichTextUrl(link.href)
          ? { type: "link", url: link.href, text, style: elementStyle }
          : { type: "text", text, style: elementStyle },
      );
    } else if (style.code) {
      elements.push({ type: "text", text, style });
    } else if (!pushInlineText(elements, text, elementStyle)) {
      return undefined;
    }
  }
  return elements;
}

// Inline styles a native rich_text element can carry; any other style keeps the mrkdwn path.
const NATIVE_LIST_STYLES = new Set(["bold", "italic", "strikethrough", "underline", "code"]);

function isCodeStyle(style: string): boolean {
  return style === "code" || style === "code_block";
}

// Drop the separator after an item without removing whitespace that a code span owns.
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

/** Project native list items as visible lines so callers can apply text-only guards. */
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
        // Each native item starts a visual line, independent of the separator used here.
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

/**
 * Render Markdown lists as native Slack blocks, or return undefined when native
 * output cannot carry the same text, numbering, links, and authorship cues as
 * the mrkdwn fallback.
 */
export function renderSlackMarkdownLists(
  ir: MarkdownIR,
  renderMrkdwn: (start: number, end: number) => string,
): KnownBlock[] | undefined {
  // Native lists have no inert-code marker for assistant transcript-role headers.
  if (ir.annotations?.length) {
    return undefined;
  }
  const items = (ir.listItems ?? [])
    .filter((item) => item.listMarker && item.start !== undefined && item.end !== undefined)
    .toSorted((a, b) => (a.start ?? 0) - (b.start ?? 0));
  const blocks: KnownBlock[] = [];
  let richText: RichTextBlock | undefined;
  let list: RichTextList | undefined;
  let listId: number | undefined;
  let cursor = 0;
  const appendProse = (end: number) => {
    if (!ir.text.slice(cursor, end).trim()) {
      return;
    }
    const text = renderMrkdwn(cursor, end).trim();
    if (text) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text } });
      richText = undefined;
      list = undefined;
    }
  };
  for (const [index, item] of items.entries()) {
    const start = item.start ?? 0;
    const markerEnd = item.listMarker?.end ?? start;
    const end = Math.min(item.end ?? start, items[index + 1]?.start ?? ir.text.length);
    if (markerEnd >= end) {
      continue;
    }
    const contentEnd = resolveItemContentEnd(ir, markerEnd, end);
    // A native list item holds inline text only. Quotes, headings, spoilers, and fenced
    // code inside or around it keep the mrkdwn layout.
    if (
      ir.styles.some(
        (span) =>
          !NATIVE_LIST_STYLES.has(span.style) && span.start < contentEnd && span.end > start,
      )
    ) {
      return undefined;
    }
    appendProse(start);
    if (!richText) {
      richText = { type: "rich_text", elements: [] };
      blocks.push(richText);
    }
    if (!list || listId !== item.listId) {
      const indent = item.depth ?? 0;
      let offset = 0;
      if (item.kind === "ordered") {
        const number = Number.parseInt(ir.text.slice(item.listMarker?.start, markerEnd), 10);
        // Slack numbers native lists from 1 and has no negative offset.
        if (!Number.isSafeInteger(number) || number < 1) {
          return undefined;
        }
        offset = number - 1;
      }
      list = {
        type: "rich_text_list",
        style: item.kind,
        indent,
        ...(offset > 0 ? { offset } : {}),
        elements: [],
      };
      listId = item.listId;
      richText.elements.push(list);
    }
    const elements = renderListItem(ir, markerEnd, contentEnd);
    if (!elements) {
      return undefined;
    }
    list.elements.push({
      type: "rich_text_section",
      elements: elements.length ? elements : [{ type: "text", text: " " }],
    });
    cursor = end;
  }
  if (blocks.length === 0) {
    return undefined;
  }
  appendProse(ir.text.length);
  return blocks.length > SLACK_MAX_BLOCKS ||
    blocks.some(
      (block) =>
        block.type === "section" && (block.text?.text.length ?? 0) > SLACK_SECTION_TEXT_MAX,
    )
    ? undefined
    : blocks;
}
