import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import { tuiTheme as theme } from "../theme/theme.js";
import { sanitizeRenderableLine } from "../tui-formatters.js";
import type { TuiQueuedEntry } from "../tui-message-queue.js";

const MAX_VISIBLE_QUEUED_ENTRIES = 3;

export class QueuedMessages implements Component {
  private entries: readonly TuiQueuedEntry[] = [];

  setEntries(entries: readonly TuiQueuedEntry[]): void {
    this.entries = entries.length > 0 ? [...entries] : [];
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (this.entries.length === 0 || width <= 0) {
      return [];
    }
    const maxLineWidth = Math.max(1, width - 2);
    const header = theme.dim(
      truncateToWidth(
        `Queued (${this.entries.length}) · Up to edit · Ctrl+Enter or Ctrl+X Ctrl+S to send now`,
        maxLineWidth,
      ),
    );
    const lines = [` ${header}`];
    const visible = this.entries.slice(0, MAX_VISIBLE_QUEUED_ENTRIES);
    for (const entry of visible) {
      const preview = sanitizeRenderableLine(entry.text) || "(empty)";
      lines.push(` ${theme.dim(truncateToWidth(`› ${preview}`, maxLineWidth))}`);
    }
    const hiddenCount = this.entries.length - visible.length;
    if (hiddenCount > 0) {
      lines.push(` ${theme.dim(truncateToWidth(`… +${hiddenCount} more`, maxLineWidth))}`);
    }
    return lines;
  }
}
