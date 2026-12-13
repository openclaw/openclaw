type TablePan = { before: number; preview: number };
const viewports = (bubble: Element) => bubble.getElementsByClassName("markdown-table__viewport");

/** A Find projection can replace a table without changing its message or table order. */
export class SearchTablePans {
  readonly #positions = new Map<string, TablePan[]>();

  clear(): void {
    this.#positions.clear();
  }

  capture(bubbles: Iterable<HTMLElement>, remaining?: Pick<ReadonlySet<string>, "has">): void {
    for (const bubble of bubbles) {
      const key = bubble.dataset.messageId;
      if (key && !remaining?.has(key)) {
        Array.from(viewports(bubble)).forEach((table, index) => {
          this.#remember(key, index, table.scrollLeft, 0);
        });
      }
    }
  }

  preview(viewport: Element, before: number): void {
    const bubble = viewport.closest<HTMLElement>(".chat-bubble");
    const key = bubble?.dataset.messageId;
    if (bubble && key && viewport.scrollLeft !== before) {
      this.#remember(
        key,
        Array.from(viewports(bubble)).indexOf(viewport),
        before,
        viewport.scrollLeft,
      );
    }
  }

  #remember(key: string, index: number, before: number, preview: number): void {
    const pans = this.#positions.get(key) ?? [];
    const last = pans[index];
    if (last || before !== preview) {
      pans[index] = { before: last?.preview === before ? last.before : before, preview };
      this.#positions.set(key, pans);
    }
  }

  restore(bubbles: ReadonlyMap<string, HTMLElement>): void {
    // Bubble refs commit before a recreated bubble's Markdown island installs its tables.
    queueMicrotask(() => {
      for (const bubble of bubbles.values()) {
        const key = bubble.dataset.messageId;
        const pans = key && this.#positions.get(key);
        if (pans && bubble.isConnected) {
          const tables = viewports(bubble);
          pans.forEach(({ before }, index) => {
            const table = tables[index];
            if (table) {
              table.scrollLeft = before;
            }
          });
        }
      }
      this.clear();
    });
  }
}
