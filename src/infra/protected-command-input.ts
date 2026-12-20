import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

const MAX_INPUT_BYTES = 4096;
const LINE_END = Buffer.from("\n");

export function isValidProtectedCommandInput(input: Buffer): boolean {
  return (
    input.length > 0 &&
    input.length <= MAX_INPUT_BYTES &&
    !input.includes(0) &&
    !input.includes(10) &&
    !input.includes(13)
  );
}

export type ProtectedCommandInputResult = "written" | "invalid" | "unconfirmed";

/**
 * Transport only. The caller must have consumed a current, requester-bound
 * approval and opened a dedicated stdin pipe with child output suppressed.
 * Takes ownership of the input buffer and clears it, including on failure.
 * "written" means pipe delivery, not child acceptance or command success.
 */
export async function writeProtectedCommandInput(
  stdin: Writable,
  input: Buffer,
  signal: AbortSignal,
): Promise<ProtectedCommandInputResult> {
  try {
    if (!isValidProtectedCommandInput(input)) {
      stdin.destroy();
      return "invalid";
    }
    if (signal.aborted) {
      stdin.destroy();
      return "unconfirmed";
    }
    await pipeline(Readable.from([input, LINE_END]), stdin, { signal });
    return "written";
  } catch {
    // A consumer or stream can include sensitive data in its error. Do not
    // forward it, and do not assume the consumer received no data.
    return "unconfirmed";
  } finally {
    input.fill(0);
  }
}
