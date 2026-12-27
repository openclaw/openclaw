import { configuredUiTimeoutMs } from "./ui-timeouts.ts";

export class OperationRetryWindow {
  private deadline?: number | null;

  constructor(private readonly key: `ui.${string}`) {}

  admits(delayMs: number, defaultAdmission: boolean): boolean {
    const now = performance.now();
    if (this.deadline === undefined) {
      const budget = configuredUiTimeoutMs(this.key);
      this.deadline = budget === undefined ? null : now + budget;
    }
    return this.deadline === null ? defaultAdmission : now + delayMs <= this.deadline;
  }

  reset(): void {
    this.deadline = undefined;
  }
}
