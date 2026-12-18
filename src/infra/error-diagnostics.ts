import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { redactSensitiveText } from "../logging/redact.js";
import { collectNestedErrorCandidates } from "./error-graph-internal.js";
import { formatErrorMessage } from "./errors.js";

type ErrorDiagnostic = { diagnostic: string; userMessage?: string };
const diagnostics = new WeakMap<object, ErrorDiagnostic>();

export function attachErrorDiagnostic<T extends object>(
  error: T,
  diagnostic: string,
  options?: { userMessage?: true },
): T {
  const text = sliceUtf16Safe(redactSensitiveText(diagnostic, { mode: "tools" }), 0, 2_048).trim();
  diagnostics.set(error, {
    ...diagnostics.get(error),
    diagnostic: text,
    ...(options?.userMessage === true ? { userMessage: text } : {}),
  });
  return error;
}

function findErrorDiagnostic(error: unknown, field: keyof ErrorDiagnostic): string | undefined {
  for (const candidate of collectNestedErrorCandidates(error)) {
    const diagnostic =
      candidate && typeof candidate === "object" ? diagnostics.get(candidate)?.[field] : undefined;
    if (diagnostic) {
      return diagnostic;
    }
  }
  return undefined;
}

export function copyErrorDiagnostic(source: unknown, target: object): void {
  const diagnostic = findErrorDiagnostic(source, "diagnostic");
  const userMessage = readErrorUserMessage(source);
  if (diagnostic || userMessage) {
    diagnostics.set(target, { diagnostic: diagnostic ?? "", ...(userMessage && { userMessage }) });
  }
}

export function readErrorUserMessage(error: unknown): string | undefined {
  return findErrorDiagnostic(error, "userMessage");
}

export function formatErrorMessageForDisplay(
  error: unknown,
  message = formatErrorMessage(error),
): string {
  const diagnostic = findErrorDiagnostic(error, "diagnostic");
  return diagnostic ? `${message}\n${diagnostic}` : message;
}
