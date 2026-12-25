import { CURSOR_MARKER, type Component, type Focusable } from "@earendil-works/pi-tui";

const SELECTED_ROW = /^→ /u;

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
