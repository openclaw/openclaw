import {
  getMarkdownTableSource,
  type MarkdownTableMode,
} from "openclaw/plugin-sdk/markdown-table-runtime";
import { applyMarkdownTextEdits, markdownToIRWithMeta } from "openclaw/plugin-sdk/text-chunking";
import { parseHtmlFragment } from "./rich-blocks-html.js";

const PROBE = "\uE000";
const BOLD_LINE_INDENT = /(?<=[^\s\\][ \t\r]*\n)[ \t>]*(?=\*\*\S)/gu;
const TITLE_BREAK = /^.*\n[\s>|:=-]*\n|\n[\s>]*[=-]*[ \t]*\n/u;

export function separateTelegramTableProse(markdown: string, tableMode?: MarkdownTableMode) {
  if (!markdown.includes("|") || !tableMode || tableMode === "off") {
    return markdown;
  }
  const { tables } = markdownToIRWithMeta(markdown, { tableMode: "block" });
  let result = "";
  let cursor = 0;
  for (const table of tables) {
    const source = getMarkdownTableSource(table);
    if (!source || source.headers.length < 2) {
      continue;
    }
    const tail = markdown.indexOf("\n", markdown.lastIndexOf("|", source.end - 1)) + 1;
    if (
      !tail ||
      tail >= source.end ||
      /^[\s>]*\[[^\]]+\]:/u.test(markdown.slice(tail, source.end))
    ) {
      continue;
    }
    const blank = source.prefix.trimEnd();
    result +=
      markdown.slice(cursor, tail) + blank + "\n" + markdown.slice(tail, source.end) + "\n" + blank;
    cursor = source.end;
  }
  return result + markdown.slice(cursor);
}

export function separateTelegramListSections(
  markdown: string,
  parse: (markdown: string) => ReturnType<typeof markdownToIRWithMeta>,
) {
  let count = 0;
  const probed = markdown.replace(
    BOLD_LINE_INDENT,
    (indent) => `${indent}${PROBE}${count++}${PROBE}\n${indent}`,
  );
  if (count === 0 || markdown.includes(PROBE)) {
    return markdown;
  }
  const { ir } = parse(probed);
  const items = (ir.listItems ?? [])
    .map(({ start = 0, end = 0, listId, sourceIndent = 0, sourceMarker, sourceContent }) => {
      const marker = sourceMarker?.start ?? 0;
      return {
        start,
        end,
        listId,
        sourceIndent,
        sourceEnd: sourceContent?.end ?? 0,
        indent: probed.slice(probed.lastIndexOf("\n", marker) + 1, marker),
        number: Number.parseInt(probed.slice(marker, sourceMarker?.end), 10),
      };
    })
    .toSorted((left, right) => left.start - right.start);
  const blocks = [...items, ...(ir.blocks ?? [])];
  const inline = [
    ...ir.styles.filter((span) => span.style !== "blockquote"),
    ...ir.links,
    ...parseHtmlFragment(ir).filter((node) => node.kind === "element"),
  ];
  const edits = [...probed.matchAll(/([ \t>]*)(\uE000\d+\uE000\n)/gu)].flatMap((match) => {
    const [line, indent = "", probe = ""] = match;
    const start = match.index;
    const end = start + line.length;
    const at = ir.text.indexOf(probe);
    const title = at + probe.length;
    const bold = ir.styles.find((span) => span.style === "bold" && span.start === title);
    const covers = (span: { start: number; end: number }) => span.start <= at && at < span.end;
    const item = items.find((entry) => covers(entry) && indent.length < entry.sourceIndent);
    const next = items.find(
      (entry) => entry.start > at && entry.listId === item?.listId && entry.number >= 0,
    );
    // Split only standalone bold titles at the same quote level, outside spans, nested blocks and continuing steps.
    if (
      !item?.indent.startsWith(indent) ||
      item.indent.includes(">", indent.length) ||
      !bold ||
      !/^:?[ \t]*(?:\n|$)/u.test(ir.text.slice(bold.end)) ||
      inline.some(covers) ||
      blocks.some((entry) => entry.start > at && entry.start < item.end) ||
      TITLE_BREAK.test(probed.slice(end, item.sourceEnd).trimEnd() + "\n") ||
      (next && next.number >= item.number)
    ) {
      return [{ start, end, text: "" }];
    }
    const text = indent.trimEnd() + "\n";
    const before = { start, end, text };
    const after = { start: item.sourceEnd, end: item.sourceEnd, text };
    return after.end < probed.length ? [before, after] : [before];
  });
  return applyMarkdownTextEdits(probed, edits).text;
}
