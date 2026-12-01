import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { redactSensitiveText } from "../logging/redact.js";
import { collectNestedErrorCandidates } from "./error-graph-internal.js";
import { formatErrorMessage } from "./errors.js";

// Supplemental process output is display-only: message/cause/code feed retry and auth policy.
// Weak ownership also preserves frozen errors without retaining completed runs.
const diagnostics = new WeakMap<object, string>();
// Opt-in caller-visible diagnostics, kept apart from the display channel above: an owner that
// attaches a stack trace for a terminal log must not thereby leak it into a tool/HTTP/RPC
// failure response. Only `formatErrorMessageForCaller` reads this map.
const callerDiagnostics = new WeakMap<object, string>();

/** Owner-supplied text is masked for opaque credentials and bounded before either channel keeps it. */
function sanitizeDiagnostic(diagnostic: string): string {
  return sliceUtf16Safe(redactSensitiveText(diagnostic, { mode: "tools" }), 0, 2_048).trim();
}

/** Attach operator diagnostics; callers must mask opaque credentials before attachment. */
export function attachErrorDiagnostic<T extends object>(error: T, diagnostic: string): T {
  diagnostics.set(error, sanitizeDiagnostic(diagnostic));
  return error;
}

/**
 * Attach a diagnostic the owner explicitly intends the *caller* to read, e.g. the reason a tool
 * halted on purpose in a response that is otherwise a fixed generic message. This is a deliberate
 * opt-in, separate from `attachErrorDiagnostic`, which stays terminal display only.
 */
export function attachCallerErrorDiagnostic<T extends object>(error: T, diagnostic: string): T {
  callerDiagnostics.set(error, sanitizeDiagnostic(diagnostic));
  return error;
}

function findDiagnostic(channel: WeakMap<object, string>, error: unknown): string | undefined {
  for (const candidate of collectNestedErrorCandidates(error)) {
    const diagnostic =
      candidate && typeof candidate === "object" ? channel.get(candidate) : undefined;
    if (diagnostic) {
      return diagnostic;
    }
  }
  return undefined;
}

/** Preserve display metadata when an owner must clone a typed failure. */
export function copyErrorDiagnostic(source: unknown, target: object): void {
  const diagnostic = findDiagnostic(diagnostics, source);
  if (diagnostic) {
    diagnostics.set(target, diagnostic);
  }
}

/** Terminal display only. Never classify this text or use it to decide retries. */
export function formatErrorMessageForDisplay(
  error: unknown,
  message = formatErrorMessage(error),
): string {
  const diagnostic = findDiagnostic(diagnostics, error);
  return diagnostic ? `${message}\n${diagnostic}` : message;
}

/**
 * Format a failure message for a caller-visible surface (tool/HTTP/RPC response). Appends only a
 * diagnostic attached with `attachCallerErrorDiagnostic`; a display-only diagnostic or none keeps
 * the message exactly as given.
 */
export function formatErrorMessageForCaller(
  error: unknown,
  message = formatErrorMessage(error),
): string {
  const diagnostic = findDiagnostic(callerDiagnostics, error);
  return diagnostic ? `${message}\n${diagnostic}` : message;
}
