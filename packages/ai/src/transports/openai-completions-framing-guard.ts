/**
 * Route-internal entry for the chat-completions framing guard (issue #238596).
 * NOT exported from the package surface (packages/ai/src/transports.ts); the
 * generic validation helpers keep their original signatures for bundled
 * providers.
 */
import {
  assertNoLeakedFramingFragments,
  finalizeTerminalToolCallArguments,
  parseTerminalToolCallArguments,
  MALFORMED_TOOL_CALL_TERMINAL_ERROR_MESSAGE,
} from "./transport-stream-shared.js";

export function parseTerminalToolCallArgumentsWithFramingGuard(
  value: unknown,
  errorMessage = MALFORMED_TOOL_CALL_TERMINAL_ERROR_MESSAGE,
): Record<string, unknown> {
  const parsed = parseTerminalToolCallArguments(value, errorMessage);
  assertNoLeakedFramingFragments(parsed, typeof value === "string" ? value : undefined, false);
  return parsed;
}

/**
 * Guarded batch finalizer: delegates to the single shared
 * parse-all-then-assign implementation with the framing check as the parsed
 * validator, so sibling validation stays atomic and the check completes before
 * any completion event publishes.
 */
export function finalizeTerminalToolCallArgumentsWithFramingGuard<
  T extends { arguments: Record<string, unknown> },
>(calls: readonly T[], readArguments: (call: T) => unknown, errorMessage?: string): void {
  finalizeTerminalToolCallArguments(calls, readArguments, errorMessage, undefined, (parsed) =>
    assertNoLeakedFramingFragments(parsed, undefined, false),
  );
}
