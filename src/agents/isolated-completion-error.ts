import type { FailoverSignal } from "./failover/signal.js";

type IsolatedCompletionErrorCode =
  | "unsupported"
  | "runtime-unavailable"
  | "input-rejected"
  | "output-rejected";

export class IsolatedCompletionError extends Error {
  declare readonly cause?: FailoverSignal;
  readonly code: IsolatedCompletionErrorCode;
  readonly retryableRateLimit: boolean;

  constructor(
    code: IsolatedCompletionErrorCode,
    message: string,
    options?: { cause: FailoverSignal; retryableRateLimit?: boolean },
  ) {
    super(message, options);
    this.name = "IsolatedCompletionError";
    this.code = code;
    this.retryableRateLimit = options?.retryableRateLimit === true;
  }
}

export class CheckedModelNotConfirmedError extends IsolatedCompletionError {
  constructor() {
    super("output-rejected", "The provider did not confirm the checked model.");
  }
}
