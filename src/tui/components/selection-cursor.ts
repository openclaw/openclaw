import { CURSOR_MARKER, type Component, type Focusable } from "@earendil-works/pi-tui";

const SELECTED_ROW = /^→ /u;
const OPTION_ROW = /^ {2}\S/u;
const COLUMN_GAP = / {2,}(?=\S)/gu;

const gapEnds = (row: string) => [...row.matchAll(COLUMN_GAP)].map((m) => m.index + m[0].length);

function tidyColumns(rows: string[]): string[] {
  const ends = rows.map((row) => gapEnds(row.slice(2)));
  const split = ends
    .find((row) => row.length > 0)
    ?.find((end) => ends.every((row) => row.length === 0 || row.includes(end)));
  return rows.map((row, index) => {
    const at = split ?? ends[index]?.[0];
    if (at === undefined || !ends[index]?.includes(at)) {
      return row;
    }
    const body = row.slice(2);
    return `  ${body.slice(0, at).trimEnd()}, ${body.slice(at)}`;
  });
}

export class SelectionCursor implements Component, Focusable {
  handleMouse: Component["handleMouse"];

  constructor(private readonly inner: Component) {
    this.handleMouse = inner.handleMouse?.bind(inner);
  }

  private isFocused = false;

  get focused() {
    return this.isFocused;
  }

  set focused(value: boolean) {
    this.isFocused = value;
    if ("focused" in this.inner) {
      this.inner.focused = value;
    }
  }

  get wantsKeyRelease() {
    return this.inner.wantsKeyRelease;
  }

  render(width: number): string[] {
    const lines = this.inner.render(width);
    const selected = this.focused ? lines.findLastIndex((line) => SELECTED_ROW.test(line)) : -1;
    if (selected < 0) {
      return lines;
    }
    const rows = lines.map((line) => line.split(CURSOR_MARKER).join(""));
    rows[selected] = `  ${rows[selected]?.slice(2)}`;
    let start = selected;
    while (start > 0 && OPTION_ROW.test(rows[start - 1] ?? "")) {
      start -= 1;
    }
    let end = selected + 1;
    while (end < rows.length && OPTION_ROW.test(rows[end] ?? "")) {
      end += 1;
    }
    rows.splice(start, end - start, ...tidyColumns(rows.slice(start, end)));
    rows[selected] = `  ${CURSOR_MARKER}${rows[selected]?.slice(2)}`;
    return rows;
  }

  handleInput(data: string) {
    this.inner.handleInput?.(data);
  }

  invalidate() {
    this.inner.invalidate();
  }
}
