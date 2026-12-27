import { resolveTimeoutMs } from "../config/timeout-defaults.js";
const OUTPUT_DRAIN_TIMEOUT_MS = 5_000;

export function drainProcessOutput(exit: () => void): void {
  let pendingStreams = 2;

  const fallback = setTimeout(
    exit,
    resolveTimeoutMs("process.output-drain", OUTPUT_DRAIN_TIMEOUT_MS),
  );
  fallback.unref();

  const drain = (stream: NodeJS.WriteStream) => {
    stream.write("", () => {
      pendingStreams -= 1;
      if (pendingStreams === 0) {
        clearTimeout(fallback);
        setImmediate(exit);
      }
    });
  };

  drain(process.stdout);
  drain(process.stderr);
}
