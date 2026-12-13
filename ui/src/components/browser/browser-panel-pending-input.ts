/** Owns cancellable refreshes and input that must not outlive its browser document. */
export class BrowserPanelPendingInput {
  private refreshTimer: number | undefined;
  private wheelTimer: number | undefined;
  private wheelFlight: Promise<boolean> | undefined;
  private inspectTimer: number | undefined;
  private wheelDeltaX = 0;
  private wheelDeltaY = 0;
  private lastInspectAt = 0;

  clear(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.clearInput();
  }

  clearInput(): void {
    clearTimeout(this.wheelTimer);
    clearTimeout(this.inspectTimer);
    this.wheelTimer = undefined;
    this.wheelFlight = undefined;
    this.inspectTimer = undefined;
    this.wheelDeltaX = 0;
    this.wheelDeltaY = 0;
    this.lastInspectAt = 0;
  }

  scheduleRefresh(delayMs: number, refresh: () => void, ready: () => boolean = () => true): void {
    if (this.refreshTimer !== undefined) {
      // Keep the first deadline: sustained typing or scrolling must not starve feedback.
      return;
    }
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = undefined;
      if (ready()) {
        refresh();
      } else {
        // Preserve trailing feedback without replacing a capture that is still in flight.
        this.scheduleRefresh(delayMs, refresh, ready);
      }
    }, delayMs);
  }

  queueWheel(
    deltaX: number,
    deltaY: number,
    delayMs: number,
    flush: (deltaX: number, deltaY: number) => Promise<boolean> | undefined,
  ): void {
    this.wheelDeltaX += deltaX;
    this.wheelDeltaY += deltaY;
    if (this.wheelTimer !== undefined) {
      return;
    }
    const timer = window.setTimeout(async () => {
      // Keep collecting deltas while a slow live scroll is in flight.
      if (this.wheelFlight) {
        await this.wheelFlight;
        if (this.wheelTimer !== timer) {
          return;
        }
      }
      this.wheelTimer = undefined;
      const pendingDeltaX = this.wheelDeltaX;
      const pendingDeltaY = this.wheelDeltaY;
      this.wheelDeltaX = 0;
      this.wheelDeltaY = 0;
      if (pendingDeltaX !== 0 || pendingDeltaY !== 0) {
        this.wheelFlight = flush(pendingDeltaX, pendingDeltaY);
      }
    }, delayMs);
    this.wheelTimer = timer;
  }

  queueInspection(delayMs: number, current: () => boolean, inspect: () => void): void {
    const run = () => {
      if (!current()) {
        return;
      }
      this.lastInspectAt = Date.now();
      inspect();
    };
    if (Date.now() - this.lastInspectAt >= delayMs) {
      run();
      return;
    }
    clearTimeout(this.inspectTimer);
    this.inspectTimer = window.setTimeout(() => {
      this.inspectTimer = undefined;
      run();
    }, delayMs);
  }
}
