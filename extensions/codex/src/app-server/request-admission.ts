import { coerceErrorMessage, toStringifiedError } from "openclaw/plugin-sdk/error-runtime";
import type { CodexRequestAttempt } from "./request-attempt.js";
import { CodexAppServerScopedRequestRejectedError } from "./rpc-error.js";

export function dispatchCodexRequestAttempt(
  attempt: CodexRequestAttempt,
  options: { assertCurrent?: () => void; withCurrent?: (write: () => void) => Promise<void> },
  assertTransportCurrent: () => void,
  writeMessage: () => void,
): void {
  let consumed = false;
  const write = () => {
    if (consumed) {
      return;
    }
    consumed = true;
    if (!attempt.pending) {
      return;
    }
    assertTransportCurrent();
    try {
      options.assertCurrent?.();
    } catch (cause) {
      throw cause instanceof CodexAppServerScopedRequestRejectedError
        ? cause
        : new CodexAppServerScopedRequestRejectedError(coerceErrorMessage(cause), { cause });
    }
    writeMessage();
  };
  const rejectAdmission = (cause: unknown) => {
    attempt.failLocal(
      !consumed && !(cause instanceof CodexAppServerScopedRequestRejectedError)
        ? new CodexAppServerScopedRequestRejectedError(coerceErrorMessage(cause), { cause })
        : toStringifiedError(cause),
    );
  };
  try {
    if (options.withCurrent) {
      void options
        .withCurrent(write)
        .then(() => {
          if (!consumed) {
            throw new Error("Codex request authority did not admit the wire write");
          }
        })
        .catch(rejectAdmission);
    } else {
      write();
    }
  } catch (error) {
    rejectAdmission(error);
  }
}
