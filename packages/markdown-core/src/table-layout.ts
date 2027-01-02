import { visibleWidth } from "../../terminal-core/src/ansi.js";

export function renderMarkdownTableBullets<T extends { text: string }>(
  headers: readonly T[],
  rows: readonly (readonly T[])[],
  writeText: (text: string) => void,
  writeCell: (cell: T, rowLabel: boolean) => void,
) {
  const headerOnly = rows.length === 0;
  if (headerOnly && !headers.some((cell) => cell.text)) {
    return;
  }
  const labeled = !headerOnly && headers.length > 1;
  for (const row of headerOnly ? [headers] : rows) {
    if (labeled && row[0]?.text) {
      writeCell(row[0], true);
      writeText("\n");
    }
    for (let index = labeled ? 1 : 0; index < row.length; index += 1) {
      const value = row[index];
      if (!value?.text) {
        continue;
      }
      writeText("• ");
      const header = headerOnly ? undefined : headers[index];
      if (header?.text) {
        writeCell(header, false);
        writeText(": ");
      } else if (labeled) {
        writeText(`Column ${index + 1}: `);
      }
      writeCell(value, false);
      writeText("\n");
    }
    writeText("\n");
  }
}

export function renderMarkdownCodeTable(headers: readonly string[], rows: readonly string[][]) {
  const measured = [headers, ...rows].map((row) =>
    row.map((text) => ({ text, width: visibleWidth(text) })),
  );
  const widths: number[] = [];
  for (const row of measured) {
    for (const [index, cell] of row.entries()) {
      widths[index] = Math.max(widths[index] ?? 3, cell.width);
    }
  }
  if (widths.length === 0) {
    return "";
  }
  const renderRow = (row: (typeof measured)[number]) =>
    `|${widths.map((width, index) => ` ${row[index]?.text ?? ""}${" ".repeat(width - (row[index]?.width ?? 0))} |`).join("")}`;
  const divider = widths.map((width) => ({ text: "-".repeat(width), width }));
  measured.splice(1, 0, divider);
  return [...measured.map(renderRow), ""].join("\n");
}
