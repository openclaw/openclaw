import { Input, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export function renderScreenReaderOption(
  width: number,
  selected: boolean,
  label: string,
  description?: string,
): string {
  const prefix = selected ? "→ " : "  ";
  if (!description || width <= 4) {
    return truncateToWidth(prefix + label, width, "");
  }
  const room = width - 4;
  const reserved = Math.min(visibleWidth(description), Math.floor(room / 2), 12);
  const name = truncateToWidth(label, room - reserved, "");
  return truncateToWidth(`${prefix}${name}, ${description}`, width, "");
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
