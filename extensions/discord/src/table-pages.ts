import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { getMarkdownTableSource } from "openclaw/plugin-sdk/markdown-table-runtime";
import { markdownToIRWithMeta } from "openclaw/plugin-sdk/text-chunking";
import stringWidth from "string-width";
import { chunkDiscordTextWithMode, resolveDiscordChunkLimits } from "./chunk.js";

type Cell = { text: string; width: number };

function measureCell(text: string): Cell {
  const printable = text
    .replaceAll("\t", " ")
    .replace(/[\uD800-\uDFFF]/gu, "\uFFFD")
    .replaceAll("\u115F", "\u1100")
    .replaceAll("\u3164", "\u3131")
    .replaceAll("\uFFA0", "\uFF8A");
  return { text, width: stringWidth(printable) };
}

function renderPage(
  rows: Cell[][],
  widths: number[],
  header: boolean,
  ticks: number,
  prefix: string,
  opener: string,
) {
  const fence = "`".repeat(ticks);
  const lines = rows.map(
    (row) =>
      "|" +
      row
        .map(
          ({ text, width }, index) =>
            " " + text + " ".repeat((widths[index] ?? width) - width) + " |",
        )
        .join(""),
  );
  if (header) {
    lines.splice(1, 0, "|" + widths.map((width) => " " + "-".repeat(width) + " |").join(""));
  }
  return opener + fence + "\n" + prefix + lines.join("\n" + prefix) + "\n" + prefix + fence;
}

export function discordCodeTablePages(
  markdown: string,
  options: Parameters<typeof chunkDiscordTextWithMode>[1],
  prepareProse: (text: string) => string,
): string[] | undefined {
  const { tables } = markdownToIRWithMeta(markdown, {
    linkify: false,
    autolink: false,
    tableMode: "block",
  });
  if (!tables.length) {
    return undefined;
  }
  const { maxChars, maxLines } = resolveDiscordChunkLimits(options);
  const pages: string[] = [];
  let pending = "";
  const flush = (tablePrefix?: string) => {
    if (pending.trim()) {
      for (const chunk of chunkDiscordTextWithMode(pending, { ...options, tablePrefix })) {
        if (chunk.trim()) {
          pages.push(chunk);
        }
      }
    }
    pending = "";
  };
  const appendProse = (prose: string) => {
    if (!prose) {
      return;
    }
    if (pending) {
      const joined = prepareProse(pending + prose);
      if (joined.length <= maxChars && joined.split("\n").length <= maxLines) {
        pending = joined;
        return;
      }
      flush();
    }
    pending = prepareProse(prose);
  };
  let cursor = 0;
  for (const table of tables) {
    const source = expectDefined(getMarkdownTableSource(table), "Discord table source");
    const { prefix } = source;
    const start = source.start - prefix.length;
    appendProse(markdown.slice(cursor, start));
    const opener = markdown.slice(start, source.start);
    cursor = source.end;
    let priorLines = pending.split("\n").length - 1;
    let header = true;
    let rows: Cell[][] = [];
    let widths: number[] = [];
    let extra = 0;
    let ticks = 3;
    const finish = () => {
      pending += renderPage(rows, widths, header, ticks, prefix, header ? opener : prefix);
      if (pending.length > maxChars) {
        flush(prefix);
      }
      header = false;
      rows = [];
      widths = [];
      extra = 0;
      ticks = 3;
    };
    for (const cells of [table.headers, ...table.rows]) {
      const row = cells.map(measureCell);
      const delta = row.reduce((n, cell) => n + cell.text.length - cell.width, 0);
      let rowTicks = 3;
      for (const cell of row) {
        for (const match of cell.text.matchAll(/`+/gu)) {
          rowTicks = Math.max(rowTicks, match[0].length + 1);
        }
      }
      for (;;) {
        const next = row.map((cell, col) => Math.max(widths[col] ?? 3, cell.width));
        const lines = rows.length + 1 + Number(header);
        const rowChars = next.reduce((size, width) => size + width + 3, 1);
        const size =
          pending.length +
          (lines + 2) * prefix.length +
          2 * Math.max(ticks, rowTicks) +
          lines +
          1 +
          lines * rowChars +
          extra +
          delta;
        if (
          (size <= maxChars && priorLines + lines + 2 <= maxLines) ||
          (!rows.length && !pending)
        ) {
          widths = next;
          rows.push(row);
          extra += delta;
          ticks = Math.max(ticks, rowTicks);
          break;
        }
        if (rows.length && !(header && rows.length === 1 && pending)) {
          finish();
        }
        flush();
        priorLines = 0;
      }
    }
    finish();
  }
  appendProse(markdown.slice(cursor));
  flush();
  return pages;
}
