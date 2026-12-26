import { stripVTControlCharacters } from "node:util";
import { type Component, Container, CURSOR_MARKER } from "@earendil-works/pi-tui";

type ComposerLayoutOptions = {
  composerStart: Component;
  suggestionRowsAbove: () => number;
  terminalRows: () => number;
};

const KITTY_IMAGE_PREFIX = "\u001b_G";

function fitSuggestionRows(rows: string[], available: number): string[] {
  if (rows.length <= available) {
    return rows;
  }
  const selected = rows.findIndex(
    (row) => row.includes(CURSOR_MARKER) || stripVTControlCharacters(row).startsWith("→ "),
  );
  const start = Math.max(0, selected - available + 1);
  return rows.slice(start, start + available);
}

function hideKittyImageReaching(lines: string[], coveredRow: number): void {
  let row = coveredRow - 1;
  while (row > 0 && lines[row]?.trim() === "") {
    row -= 1;
  }
  const imageHeader = lines[row]?.split(KITTY_IMAGE_PREFIX)[1]?.split(";")[0] ?? "";
  const imageRows = Number(/(?:^|,)r=(\d+)/u.exec(imageHeader)?.[1] ?? 0);
  if (row + imageRows > coveredRow) {
    lines[row] = "";
  }
}

export class ComposerLayout extends Container {
  constructor(private readonly options: ComposerLayoutOptions) {
    super();
  }

  override render(width: number): string[] {
    const lines: string[] = [];
    let composerRow = 0;
    for (const child of this.children) {
      if (child === this.options.composerStart) {
        composerRow = lines.length;
      }
      for (const line of child.render(width)) {
        lines.push(line);
      }
    }
    const suggestionRows = this.options.suggestionRowsAbove();
    if (suggestionRows === 0) {
      return lines;
    }
    const composerHeight = lines.length - composerRow - suggestionRows;
    const available = Math.min(composerRow, this.options.terminalRows() - composerHeight);
    if (available <= 0) {
      return lines;
    }
    const rows = fitSuggestionRows(lines.splice(-suggestionRows), available);
    const firstRow = composerRow - rows.length;
    hideKittyImageReaching(lines, firstRow);
    lines.splice(firstRow, rows.length, ...rows);
    return lines;
  }
}
