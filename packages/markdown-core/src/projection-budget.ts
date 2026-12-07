export class MarkdownProjectionLimitError extends Error {
  constructor() {
    super("Markdown exceeds the speech projection work limit");
    this.name = "MarkdownProjectionLimitError";
  }
}

/** Request-local accounting; never stored on the cached parser. */
export class MarkdownProjectionBudget {
  private remaining: number;

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError("Expected a finite nonnegative Markdown projection budget");
    }
    this.remaining = limit;
  }

  check(units: number): void {
    if (units > this.remaining) {
      throw new MarkdownProjectionLimitError();
    }
  }

  charge(units: number): void {
    this.check(units);
    this.remaining -= units;
  }
}
