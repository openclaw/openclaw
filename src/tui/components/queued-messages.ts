import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { tuiTheme as theme } from "../theme/theme.js";
import { sanitizeRenderableLine } from "../tui-formatters.js";
import type { TuiQueuedEntry } from "../tui-message-queue.js";
import type { TuiReferences } from "../tui-references.js";

const MAX_VISIBLE_QUEUED_ENTRIES = 3;
const MAX_PREVIEW_SOURCE_CHARS = 1_000;

function formatPreview({ text, attachments }: TuiQueuedEntry): string {
  const preview = sanitizeRenderableLine(sliceUtf16Safe(text, 0, MAX_PREVIEW_SOURCE_CHARS));
  const images = attachments.map((item) => `[${sanitizeRenderableLine(item.fileName)}]`).join(" ");
  return [preview, images].filter(Boolean).join(" ");
}

export class QueuedMessages implements Component {
  private rows: readonly string[] = [];
  private references?: TuiReferences;

  setReferences(references: TuiReferences) {
    this.references = references;
    this.invalidate();
  }
  private rendered: { width: number; rows: string[] } | undefined;

  setEntries(entries: readonly TuiQueuedEntry[], paused = false): boolean {
    const hadRows = this.rows.length > 0;
    this.rendered = undefined;
    if (entries.length === 0) {
      this.rows = [];
      return hadRows;
    }
    const hidden = entries.length - MAX_VISIBLE_QUEUED_ENTRIES;
    this.rows = [
      `Queued (${entries.length})${paused ? " · Paused" : ""} · Up to edit · Ctrl+Enter or Ctrl+X Ctrl+S to send now`,
      ...entries.slice(0, MAX_VISIBLE_QUEUED_ENTRIES).map((entry) => `› ${formatPreview(entry)}`),
      ...(hidden > 0 ? [`… +${hidden} more`] : []),
    ];
    return true;
  }

  invalidate(): void {
    this.rendered = undefined;
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }
    if (this.rendered?.width !== width) {
      const rowWidth = Math.max(1, width - 2);
      this.rendered = {
        width,
        rows: this.rows.map((row) => {
          const text =
            this.references && row.startsWith("› ")
              ? `› ${this.references.highlight(row.slice(2))}`
              : row;
          return ` ${theme.dim(truncateToWidth(text, rowWidth))}`;
        }),
      };
    }
    return this.rendered.rows;
  }
}
