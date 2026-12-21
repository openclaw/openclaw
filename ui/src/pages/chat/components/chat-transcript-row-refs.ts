import type { Virtualizer } from "@tanstack/virtual-core";

export class TranscriptRowRefs {
  private readonly mountedRows = new Map<HTMLElement, string>();
  private readonly elementsByKey = new Map<string, HTMLElement>();
  private updateQueued = false;
  private pruneQueued = false;

  constructor(
    private readonly virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
    private readonly callbacks: {
      isCurrentRow: (element: HTMLElement, key: string) => boolean;
      beforeMeasure: () => void;
      onMount: (key: string) => void;
      rows?: Pick<ResizeObserver, "observe" | "unobserve">;
    },
  ) {}

  get elements(): ReadonlySet<HTMLElement> {
    return new Set(this.mountedRows.keys());
  }

  elementForKey(key: string): HTMLElement | undefined {
    return this.elementsByKey.get(key);
  }

  observeConnected(): void {
    if (!this.virtualizer.targetWindow) {
      return;
    }
    let prepared = false;
    for (const [row, key] of this.mountedRows) {
      if (
        row.isConnected &&
        row.dataset.virtualRowKey === key &&
        this.callbacks.isCurrentRow(row, key) &&
        this.virtualizer.elementsCache.get(key) !== row
      ) {
        if (!prepared && !this.virtualizer.targetWindow?.ResizeObserver) {
          this.callbacks.beforeMeasure();
          prepared = true;
        }
        this.virtualizer.measureElement(row);
      }
    }
  }

  forKey(key: string): (element?: Element) => void {
    let mounted: HTMLElement | undefined;
    return (element?: Element) => {
      if (mounted) {
        this.mountedRows.delete(mounted);
        if (this.elementsByKey.get(key) === mounted) {
          this.elementsByKey.delete(key);
        }
        this.callbacks.rows?.unobserve(mounted);
      }
      mounted = element instanceof HTMLElement ? element : undefined;
      if (element instanceof HTMLElement) {
        this.callbacks.onMount(key);
        this.callbacks.rows?.observe(element);
        this.mountedRows.set(element, key);
        this.elementsByKey.set(key, element);
      } else {
        this.pruneQueued = true;
      }
      if (this.updateQueued) {
        return;
      }
      this.updateQueued = true;
      queueMicrotask(() => {
        this.updateQueued = false;
        this.observeConnected();
        if (this.pruneQueued) {
          this.pruneQueued = false;
          this.virtualizer.measureElement(null);
        }
      });
    };
  }

  clear(): void {
    this.mountedRows.clear();
    this.elementsByKey.clear();
  }
}
