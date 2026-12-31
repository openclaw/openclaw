import { resolveScrollBehavior } from "../../../lib/scroll-behavior.ts";

const TIMING = { duration: 116, easing: "cubic-bezier(0.24, 0.48, 0.36, 1)" };
const HELD_INDICATOR = ".chat-virtual-row[data-streaming-row] .chat-agent-run-body > :last-child";

function contentAbove(indicator: HTMLElement): HTMLElement | undefined {
  let element = indicator.previousElementSibling;
  while (element instanceof HTMLElement && !element.offsetHeight) {
    element = element.previousElementSibling;
  }
  return element instanceof HTMLElement ? element : undefined;
}

export class TranscriptGrowth {
  #tail: { row: Element; height: number; streaming: boolean } | null = null;
  #column: Animation | undefined;
  #companions: Animation[] = [];
  #offset = 0;
  readonly #above = new WeakMap<HTMLElement, HTMLElement | undefined>();

  constructor(
    private readonly indicators: Iterable<HTMLElement>,
    private readonly arriving: { readonly size: number },
  ) {}

  get running(): boolean {
    return this.#column?.playState === "running";
  }

  offset(element: Element): number {
    return this.running ? Number.parseFloat(getComputedStyle(element).top) || 0 : 0;
  }

  forget(): void {
    this.#tail = null;
  }

  cancel(): void {
    for (const animation of [this.#column, ...this.#companions]) {
      animation?.cancel();
    }
    this.#column = undefined;
    this.#companions = [];
  }

  follow(content: HTMLElement, screen: number, travel: number): void {
    const appeared = this.#appeared();
    const { bottom } = content.getBoundingClientRect();
    const heightFrom = (row: Element) => bottom - row.getBoundingClientRect().top;
    const previous = this.#tail;
    const reply = [...content.children].find((child) => child.matches("[data-streaming-row]"));
    const row = reply ?? content.lastElementChild;
    this.#tail = row ? { row, height: heightFrom(row), streaming: Boolean(reply) } : null;
    const grown = previous?.row.isConnected ? heightFrom(previous.row) - previous.height : 0;
    if (grown !== 0 && grown < 8) {
      this.cancel();
    }
    if (
      grown >= 8 &&
      grown < screen &&
      travel > 0 &&
      (previous?.streaming || this.arriving.size > 0) &&
      resolveScrollBehavior() === "smooth" &&
      document.getSelection()?.isCollapsed
    ) {
      this.#ease(content, Math.min(grown, travel), appeared);
    }
  }

  hold(indicator: HTMLElement): void {
    if (this.#column && this.running) {
      const { startTime } = this.#column;
      const hold = this.#slide(indicator);
      if (startTime !== null) {
        hold.startTime = startTime;
      }
      this.#companions.push(hold);
    }
  }

  #appeared(): ReadonlySet<HTMLElement> {
    const appeared = new Set<HTMLElement>();
    for (const indicator of this.indicators) {
      const previous = this.#above.get(indicator);
      const current = contentAbove(indicator);
      this.#above.set(indicator, current);
      if (current && previous?.isConnected && previous !== current) {
        appeared.add(current);
      }
    }
    return appeared;
  }

  #ease(content: HTMLElement, grown: number, appeared: ReadonlySet<HTMLElement>): void {
    let offset = Math.min(120, this.offset(content) + grown * 0.85);
    this.cancel();
    const revealed: HTMLElement[] = [];
    for (const indicator of this.indicators) {
      const row = indicator.closest(".chat-virtual-row");
      if (!row || !indicator.matches(HELD_INDICATOR)) {
        continue;
      }
      const above = this.#above.get(indicator);
      const added = above !== undefined && appeared.has(above);
      const edge = above
        ? above.getBoundingClientRect()[added ? "top" : "bottom"]
        : row.getBoundingClientRect().top;
      offset = Math.min(offset, Math.max(0, indicator.getBoundingClientRect().top - edge));
      if (added) {
        revealed.push(above);
      }
    }
    this.#offset = offset;
    this.#column = this.#slide(content);
    this.#companions = [
      ...revealed.map((element) =>
        element.animate({ clipPath: [`inset(0 0 ${offset}px)`, "inset(0 0 0px)"] }, TIMING),
      ),
      ...Array.from(this.indicators, (indicator) => this.#slide(indicator)),
    ];
  }

  #slide(element: HTMLElement): Animation {
    return element.animate({ "--chat-follow-offset": [`${this.#offset}px`, "0px"] }, TIMING);
  }
}
