export class WorkboardReadRetry {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private delayMs: number;

  constructor(private readonly initialDelayMs = 2_000) {
    this.delayMs = initialDelayMs;
  }

  get pending(): boolean {
    return this.timer !== undefined;
  }

  schedule(run: () => void): void {
    if (this.pending) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      run();
    }, this.delayMs);
    this.delayMs = Math.min(this.delayMs * 2, 30_000);
  }

  reset(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.delayMs = this.initialDelayMs;
  }
}
