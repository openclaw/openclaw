import { CLI_OUTPUT_DRAIN_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";

export function drainProcessOutput(exit: () => void, unconfirmed = exit): void {
  let pendingStreams = 2;
  let failed = false;
  let settled = false;
  const finish = (callback: () => void) => {
    if (!settled) {
      settled = true;
      clearTimeout(fallback);
      setImmediate(callback);
    }
  };
  const fallback = setTimeout(() => finish(unconfirmed), CLI_OUTPUT_DRAIN_TIMEOUT_MS);
  fallback.unref();

  const drain = (stream: NodeJS.WriteStream) => {
    stream.write("", (error) => {
      if (error) {
        // A broken stdout does not settle a still-writable stderr or its diagnostics.
        failed = true;
      }
      pendingStreams -= 1;
      if (pendingStreams === 0) {
        finish(failed ? unconfirmed : exit);
      }
    });
  };

  drain(process.stdout);
  drain(process.stderr);
}
