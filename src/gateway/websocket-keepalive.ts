import type { Socket } from "node:net";

export type WebSocketKeepaliveSocket = {
  readonly readyState: number;
  readonly bufferedAmount: number;
  ping(data?: Buffer, mask?: undefined, callback?: (error?: Error) => void): void;
  on(event: "pong" | "ping" | "message", listener: (data?: Buffer) => void): unknown;
  off(event: "pong" | "ping" | "message" | "close", listener: (data?: Buffer) => void): unknown;
  once(event: "close", listener: () => void): unknown;
  terminate(): void;
};

const KEEPALIVE_INTERVAL_MS = 25_000;
const DEFAULT_PONG_GRACE_MS = 25_000;
const CONTROL_UI_MIN_PONG_GRACE_MS = 80_000;
const CONTROL_UI_MAX_PONG_GRACE_MS = 100_000;
const PING_WRITE_TIMEOUT_MS = 25_000;

type PingWrite = { pingWriteState: "pending" | "completed" | "failed" };
type PingAttempt = PingWrite & { payload?: Buffer; flushedAt?: number };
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
  let awaitingPong: PingAttempt | undefined;
  let pingSequence = 0;
  let smoothedRttMs: number | undefined;
  let absoluteWriteTimer: ReturnType<typeof setTimeout> | undefined;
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
    clearTimeout(absoluteWriteTimer);
    absoluteWriteTimer = undefined;
    if (writeTimeoutActive) {
      writeTimeoutActive = false;
      transport?.off("timeout", reportMissedPong);
      transport?.setTimeout(previousTimeout);
    }
  };
  const reportMissedPong = () => {
    if (awaitingPong) {
      onMissedPong?.({
        pingWriteState: awaitingPong.pingWriteState,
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
  };
  const onPong = (data?: Buffer) => {
    const attempt = awaitingPong;
    if (options?.controlUiOperator) {
      lastInboundAt = performance.now();
    }
    // One ping is outstanding at a time. A hop that answers it without the
    // payload still answers it; a pong carrying different data does not.
    const echoed = !attempt?.payload || data?.equals(attempt.payload) === true;
    if (!echoed && data?.length) {
      return;
    }
    if (echoed && attempt?.flushedAt !== undefined) {
      const rtt = performance.now() - attempt.flushedAt;
      smoothedRttMs = smoothedRttMs === undefined ? rtt : 0.75 * smoothedRttMs + 0.25 * rtt;
    }
    clearHeartbeat();
    if (onMissedPong) {
      lastPongAt = performance.now();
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
      // partial write progress, or an absolute deadline for Control UI peers.
      // Inbound traffic does not satisfy the outstanding ping.
      if (
        writeTimeoutActive ||
        absoluteWriteTimer !== undefined ||
        controlUiPongTimer !== undefined ||
        (pongDeadline !== undefined && performance.now() < pongDeadline)
      ) {
        return;
      }
      reportMissedPong();
      return;
    }
    const attempt: PingAttempt = { pingWriteState: "pending" };
    if (options?.controlUiOperator && onMissedPong) {
      attempt.payload = Buffer.alloc(4);
      attempt.payload.writeUInt32BE(++pingSequence >>> 0);
      absoluteWriteTimer = setTimeout(() => {
        if (awaitingPong === attempt && socket.readyState === 1) {
          reportMissedPong();
        }
      }, PING_WRITE_TIMEOUT_MS);
    }
    awaitingPong = attempt;
    pongDeadline = undefined;
    if (onMissedPong && transport && !options?.controlUiOperator) {
      writeTimeoutActive = true;
      transport.on("timeout", reportMissedPong);
      transport.setTimeout(PING_WRITE_TIMEOUT_MS);
    }
    try {
      socket.ping(
        attempt.payload,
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
                // Allow loss recovery on browser links, bounded even on slow paths.
                // Only a pong for this ping clears the Control UI wait.
                if (options?.controlUiOperator) {
                  attempt.flushedAt = performance.now();
                  const graceMs = Math.min(
                    CONTROL_UI_MAX_PONG_GRACE_MS,
                    CONTROL_UI_MIN_PONG_GRACE_MS + 4 * (smoothedRttMs ?? 0),
                  );
                  controlUiPongTimer = setTimeout(() => {
                    if (awaitingPong === attempt && socket.readyState === 1 /* OPEN */) {
                      reportMissedPong();
                    }
                  }, graceMs);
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
