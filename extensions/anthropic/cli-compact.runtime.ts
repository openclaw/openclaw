import { once } from "node:events";
import { addAbortSignal, PassThrough } from "node:stream";
import type { CliBackendExecuteContextV2 } from "openclaw/plugin-sdk/cli-backend";
import {
  closeOwnedStdioProcess,
  createBoundedLineFramer,
} from "openclaw/plugin-sdk/process-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createClaudeCliProcessOwner, type ClaudeCliSecretInput } from "./cli-process.js";

const MAX_LINE_BYTES = 8 * 1024 * 1024;

function parseRecord(line: Buffer): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    // Native CLI diagnostics are not acknowledgements; the host validates successful compact.
    return undefined;
  }
}

/** A one-shot native command, not a turn submitted to the warm bidirectional protocol. */
export async function* executeClaudeCliCompact(
  context: CliBackendExecuteContextV2,
  secretInput?: ClaudeCliSecretInput,
): AsyncGenerator<Record<string, unknown>> {
  using owner = createClaudeCliProcessOwner(() => context, secretInput);
  const child = await owner.spawn({ ...context, signal: context.abortSignal });
  const output = new PassThrough();
  if (context.abortSignal) {
    addAbortSignal(context.abortSignal, output);
  }
  const lifetime = new AbortController();
  const framer = createBoundedLineFramer(MAX_LINE_BYTES, "Claude compact JSONL line is too large.");
  let completed = false;
  // Joined below even when the consumer stops early; backpressure never retains unbounded output.
  const pump = child.consumeStdout(async (chunk) => {
    if (!output.write(chunk)) {
      await once(output, "drain", { signal: lifetime.signal });
    }
  });
  void pump.then(
    () => output.end(),
    (error: unknown) =>
      output.destroy(error instanceof Error ? error : new Error("Claude compact output failed.")),
  );
  try {
    child.stdin?.end();
    for await (const chunk of output) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      for (const line of framer.push(bytes)) {
        const record = parseRecord(line);
        if (record) {
          yield record;
        }
      }
    }
    // Native print mode may end with an unterminated last record.
    if (framer.pendingByteLength > 0) {
      for (const line of framer.push(Buffer.from("\n"))) {
        const record = parseRecord(line);
        if (record) {
          yield record;
        }
      }
    }
    await pump;
    const result = await child.wait();
    context.abortSignal?.throwIfAborted();
    if (result.code !== 0 || result.signal) {
      throw new Error(
        `Claude compact process exited with code ${result.code} (signal ${result.signal ?? "none"}).`,
      );
    }
    completed = true;
  } catch (error) {
    throw await owner.withDiagnostics(error);
  } finally {
    lifetime.abort();
    output.destroy();
    try {
      await closeOwnedStdioProcess(child, { force: !completed });
    } finally {
      await pump.catch(() => {});
    }
  }
}
