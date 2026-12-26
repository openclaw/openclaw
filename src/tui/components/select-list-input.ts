import { Input, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export function renderScreenReaderOption(
  width: number,
  selected: boolean,
  position: number,
  label: string,
  description?: string,
): string {
  const prefix = selected ? "→ " : "  ";
  const room = width - 2;
  const labelWidth = visibleWidth(label);
  if (labelWidth > room) {
    const number = `${position}. `;
    const keep = room - number.length - 1;
    if (keep < 2) {
      return truncateToWidth(prefix + String(position), width, "");
    }
    const tail = Math.floor(keep / 2);
    const head = sliceByColumn(label, 0, keep - tail, true);
    return `${prefix}${number}${head}…${sliceByColumn(label, labelWidth - tail, Infinity)}`;
  }
  const row = prefix + label;
  const detail = truncateToWidth(description ?? "", room - labelWidth - 2, "");
  return visibleWidth(detail) > 0 ? `${row}, ${detail}` : row;
}

export class SelectListInput {
  protected readonly input = new Input();

  constructor(public screenReaderRows?: () => number) {}

  protected get screenReader() {
    return this.screenReaderRows !== undefined;
  }

  protected fitOptionWindow(header: string[], limit: number) {
    if (!this.screenReaderRows) {
      return limit;
    }
    const height = Math.max(1, this.screenReaderRows());
    header.length = Math.min(header.length, height - 1);
    return Math.min(limit, height - header.length);
  }

  get focused(): boolean {
    return this.input.focused;
  }

  set focused(value: boolean) {
    this.input.focused = value;
  }

  invalidate(): void {
    this.input.invalidate();
  }

  protected updateInput(data: string): boolean {
    const previous = this.input.getValue();
    this.input.handleInput(data);
    return previous !== this.input.getValue();
  }

  protected renderInput(width: number, label: string, style?: (text: string) => string): string {
    const text = this.input.render(Math.max(0, width - visibleWidth(label)))[0] ?? "";
    return truncateToWidth(label + (style ? style(text) : text), width, "");
  }
}
