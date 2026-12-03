import { LOCAL_SERVICE_ERROR_CODE } from "@openclaw/ai/diagnostics";

export type LocalServiceExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

/** Only the service owner creates this error; stderr is redacted before construction. */
export class LocalServiceError extends Error {
  readonly code = LOCAL_SERVICE_ERROR_CODE;
  readonly providerId: string;
  readonly exit?: LocalServiceExit;
  readonly stderrTail: string;

  constructor(
    providerId: string,
    detail: string,
    options: { exit?: LocalServiceExit; stderrTail: string; cause?: unknown },
  ) {
    super(`${providerId} local service ${detail}${options.stderrTail}`, { cause: options.cause });
    this.name = "LocalServiceError";
    this.providerId = providerId;
    this.exit = options.exit;
    this.stderrTail = options.stderrTail;
  }
}
