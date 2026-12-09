import { performance } from "node:perf_hooks";
import type { SubsystemLogger } from "../../logging/subsystem.js";
import type {
  GatewayConnectionTransport,
  GatewayFrameWriteObserver,
} from "./connection-transport.js";

/** A write completion is a local socket receipt, never a peer acknowledgement. */
export function createWorkerFrameWriteObserver(
  socket: Pick<GatewayConnectionTransport, "bufferedAmount" | "bytesWritten">,
  log: Pick<SubsystemLogger, "debug" | "isEnabled">,
  message: string,
  meta: Record<string, unknown>,
): GatewayFrameWriteObserver | undefined {
  if (!log.isEnabled("debug")) {
    return undefined;
  }
  return (frameBytes) => {
    const started = performance.now();
    const before = socket.bytesWritten;
    const bufferedAmountAtSend = socket.bufferedAmount;
    let lastTick = started;
    let eventLoopDelayMs = 0;
    let sampling = true;
    const sample = () => {
      const now = performance.now();
      eventLoopDelayMs = Math.max(eventLoopDelayMs, now - lastTick - 10, 0);
      lastTick = now;
      return now;
    };
    // One unref'ed timer per debug send, bounded even if a transport never settles.
    const timer = setInterval(() => {
      if (sample() - started >= 10_000) {
        sampling = false;
        clearInterval(timer);
      }
    }, 10).unref();
    return (error) => {
      const elapsedMs = (sampling ? sample() : performance.now()) - started;
      clearInterval(timer);
      log.debug(message, {
        ...meta,
        phase: "frame-written",
        atMs: Date.now(),
        elapsedMs,
        frameBytes,
        // A connection-window delta can include other writes on this socket.
        socketBytesWritten: before === undefined ? undefined : socket.bytesWritten! - before,
        bufferedAmountAtSend,
        eventLoopDelayMs,
        eventLoopSampledMs: lastTick - started,
        outcome: error ? "error" : "written",
      });
    };
  };
}
