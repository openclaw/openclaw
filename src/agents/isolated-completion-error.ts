import type { FailoverSignal } from "./failover/signal.js";

type IsolatedCompletionErrorCode =
  | "unsupported"
  | "runtime-unavailable"
  | "input-rejected"
  | "output-rejected";

export class IsolatedCompletionError extends Error {
  declare readonly cause?: FailoverSignal;
  readonly code: IsolatedCompletionErrorCode;

  constructor(
    code: IsolatedCompletionErrorCode,
    message: string,
    options?: { cause: FailoverSignal },
  ) {
    super(message, options);
    this.name = "IsolatedCompletionError";
    this.code = code;
  }
}
