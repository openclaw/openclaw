import type { Socket } from "node:net";

export type WebSocketKeepaliveSocket = {
  readonly readyState: number;
  readonly bufferedAmount: number;
  ping(data?: undefined, mask?: undefined, callback?: (error?: Error) => void): void;
  on(event: "pong" | "ping" | "message", listener: () => void): unknown;
  off(event: "pong" | "ping" | "message" | "close", listener: () => void): unknown;
  once(event: "close", listener: () => void): unknown;
  terminate(): void;
};

const KEEPALIVE_INTERVAL_MS = 25_000;
const DEFAULT_PONG_GRACE_MS = 25_000;
const CONTROL_UI_PONG_GRACE_MS = 50_000;

type PingWrite = { pingWriteState: "pending" | "completed" | "failed" };
export type WebSocketHeartbeatDiagnostics = PingWrite & {
  lastPongAgeMs: number | undefined;
  lastInboundAgeMs?: number;
  bufferedBytes: number;
};

/** Keep idle transports active; only the connection owner may impose a pong deadline. */
export function startWebSocketKeepalive(
  socket: WebSocketKeepaliveSocket,
  onMissedPong?: (diagnostics: WebSocketHeartbeatDiagnostics) => void,
  transport?: Pick<Socket, "setTimeout" | "on" | "off" | "timeout">,
  options?: { controlUiOperator?: boolean },
): () => void {
  let awaitingPong: PingWrite | undefined;
  let lastInboundAt: number | undefined;
  let lastPongAt: number | undefined;
  let pongDeadline: number | undefined;
  let controlUiPongTimer: ReturnType<typeof setTimeout> | undefined;
  const clearControlUiPongTimer = () => {
    clearTimeout(controlUiPongTimer);
    controlUiPongTimer = undefined;
  };
  let writeTimeoutActive = false;
  const previousTimeout = transport?.timeout ?? 0;
  const clearWriteTimeout = () => {
    if (writeTimeoutActive) {
      writeTimeoutActive = false;
      transport?.off("timeout", reportMissedPong);
      transport?.setTimeout(previousTimeout);
    }
  };
  const reportMissedPong = () => {
    if (awaitingPong) {
      onMissedPong?.({
        ...awaitingPong,
        lastPongAgeMs: lastPongAt === undefined ? undefined : performance.now() - lastPongAt,
        ...(lastInboundAt === undefined
          ? {}
          : { lastInboundAgeMs: performance.now() - lastInboundAt }),
        bufferedBytes: socket.bufferedAmount,
      });
    }
  };
  const clearHeartbeat = () => {
    awaitingPong = undefined;
    pongDeadline = undefined;
    clearControlUiPongTimer();
    clearWriteTimeout();
  };
  const onInbound = () => {
    lastInboundAt = performance.now();
    clearHeartbeat();
  };
  const onPong = () => {
    clearHeartbeat();
    if (onMissedPong) {
      lastPongAt = performance.now();
      if (options?.controlUiOperator) {
        lastInboundAt = lastPongAt;
      }
    }
  };
  const stop = () => {
    clearInterval(timer);
    clearControlUiPongTimer();
    awaitingPong = undefined;
    clearWriteTimeout();
    socket.off("pong", onPong);
    if (options?.controlUiOperator) {
      socket.off("message", onInbound);
      socket.off("ping", onInbound);
    }
    socket.off("close", stop);
  };
  socket.on("pong", onPong);
  if (options?.controlUiOperator) {
    socket.on("message", onInbound);
    socket.on("ping", onInbound);
  }
  socket.once("close", stop);
  const timer = setInterval(() => {
    if (socket.readyState !== 1 /* OPEN */) {
      stop();
      return;
    }
    // Stream peers can pause reads for backpressure, delaying automatic pongs.
    // Their existing control connection and stream owner still govern revocation.
    if (awaitingPong && onMissedPong) {
      // A queued write is governed by transport inactivity, which accounts for
      // partial write progress. Incoming traffic also proves transport liveness;
      // slow-consumer volume limits remain owned by the Gateway send paths.
      // Other peers still require a pong after a flushed ping.
      if (
        writeTimeoutActive ||
        controlUiPongTimer !== undefined ||
        (pongDeadline !== undefined && performance.now() < pongDeadline)
      ) {
        return;
      }
      reportMissedPong();
      return;
    }
    const attempt: PingWrite = { pingWriteState: "pending" };
    awaitingPong = attempt;
    pongDeadline = undefined;
    if (onMissedPong && transport) {
      writeTimeoutActive = true;
      transport.on("timeout", reportMissedPong);
      transport.setTimeout(25_000);
    }
    try {
      socket.ping(
        undefined,
        undefined,
        onMissedPong
          ? (error) => {
              // A late completion belongs to this attempt, never a later ping.
              if (awaitingPong !== attempt) {
                return;
              }
              attempt.pingWriteState = error ? "failed" : "completed";
              clearWriteTimeout();
              if (!error) {
                // Give regular Control UI operators a fixed 50 seconds from flush.
                // Any subsequent inbound message, ping, or pong clears the wait.
                if (options?.controlUiOperator) {
                  controlUiPongTimer = setTimeout(() => {
                    if (awaitingPong === attempt && socket.readyState === 1 /* OPEN */) {
                      reportMissedPong();
                    }
                  }, CONTROL_UI_PONG_GRACE_MS);
                } else {
                  pongDeadline = performance.now() + DEFAULT_PONG_GRACE_MS;
                }
              }
            }
          : undefined,
      );
    } catch {
      attempt.pingWriteState = "failed";
      clearWriteTimeout();
      // The socket owner handles transport failure and closes the connection.
    }
  }, KEEPALIVE_INTERVAL_MS);
  return stop;
}
