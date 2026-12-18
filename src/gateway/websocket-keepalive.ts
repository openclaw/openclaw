import type { Socket } from "node:net";

export type WebSocketKeepaliveSocket = {
  readonly readyState: number;
  readonly bufferedAmount: number;
  ping(data?: undefined, mask?: undefined, callback?: (error?: Error) => void): void;
  on(event: "pong", listener: () => void): unknown;
  off(event: "pong" | "close", listener: () => void): unknown;
  once(event: "close", listener: () => void): unknown;
  terminate(): void;
};

type ControlUiKeepaliveSocket = Omit<WebSocketKeepaliveSocket, "ping" | "on" | "off"> & {
  ping: (data?: Buffer, mask?: undefined, callback?: (error?: Error) => void) => void;
  on: (event: "pong" | "ping" | "message", listener: (data?: Buffer) => void) => unknown;
  off: (event: "pong" | "ping" | "message" | "close", listener: (data?: Buffer) => void) => unknown;
};

const KEEPALIVE_INTERVAL_MS = 25_000;
const DEFAULT_PONG_GRACE_MS = 25_000;
const CONTROL_UI_PONG_GRACE_MS = 90_000;
const PING_WRITE_TIMEOUT_MS = 25_000;
// A pong queues behind an inbound frame in the TCP stream, so a peer that is
// still streaming a large frame cannot answer the ping in time. Extend the
// deadline while the transport keeps receiving bytes, bounded so a half-open
// peer that stalls mid-frame still trips the heartbeat.
const FRAME_PROGRESS_GRACE_MS = 25_000;
const MAX_FRAME_PROGRESS_GRACE_MS = 120_000;

type PingWrite = { pingWriteState: "pending" | "completed" | "failed" };
type PingAttempt = PingWrite & { payload?: Buffer };
export type WebSocketHeartbeatDiagnostics = PingWrite & {
  lastPongAgeMs: number | undefined;
  lastInboundAgeMs?: number;
  bufferedBytes: number;
};

type MissedPongHandler = (diagnostics: WebSocketHeartbeatDiagnostics) => void;
type KeepaliveTransport = Pick<Socket, "setTimeout" | "on" | "off" | "timeout"> & {
  readonly bytesRead?: number;
};

export function startWebSocketKeepalive(
  socket: ControlUiKeepaliveSocket,
  onMissedPong: MissedPongHandler | undefined,
  transport: KeepaliveTransport | undefined,
  options: { controlUiOperator?: boolean },
): () => void;
export function startWebSocketKeepalive(
  socket: WebSocketKeepaliveSocket,
  onMissedPong?: MissedPongHandler,
  transport?: KeepaliveTransport,
  options?: { controlUiOperator?: false },
): () => void;
export function startWebSocketKeepalive(
  socket: WebSocketKeepaliveSocket,
  onMissedPong?: MissedPongHandler,
  transport?: KeepaliveTransport,
  options?: { controlUiOperator?: boolean },
): () => void {
  const controlUiSocket = options?.controlUiOperator
    ? (socket as ControlUiKeepaliveSocket) // SAFETY: Only the wider socket overload permits a true opt-in.
    : undefined;
  const ping: ControlUiKeepaliveSocket["ping"] = controlUiSocket
    ? (data, mask, callback) => controlUiSocket.ping(data, mask, callback)
    : (_data, mask, callback) => socket.ping(undefined, mask, callback);
  let awaitingPong: PingAttempt | undefined;
  let pingSequence = 0;
  let lastInboundAt: number | undefined;
  let lastPongAt: number | undefined;
  let pongDeadline: number | undefined;
  let frameProgressDeadline: number | undefined;
  let inboundBytesAtPingFlush: number | undefined;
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
    frameProgressDeadline = undefined;
    inboundBytesAtPingFlush = undefined;
    clearControlUiPongTimer();
    clearWriteTimeout();
  };
  const onInbound = () => {
    lastInboundAt = performance.now();
  };
  const onPong = (data?: Buffer) => {
    const attempt = awaitingPong;
    if (controlUiSocket) {
      lastInboundAt = performance.now();
    }
    const echoed = !attempt?.payload || data?.equals(attempt.payload) === true;
    if (!echoed && data?.length) {
      return;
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
    controlUiSocket?.off("message", onInbound);
    controlUiSocket?.off("ping", onInbound);
    socket.off("close", stop);
  };
  socket.on("pong", onPong);
  controlUiSocket?.on("message", onInbound);
  controlUiSocket?.on("ping", onInbound);
  socket.once("close", stop);
  const extendDeadlineForFrameProgress = () => {
    if (pongDeadline === undefined || frameProgressDeadline === undefined) {
      return false;
    }
    const received = transport?.bytesRead;
    if (received === undefined || inboundBytesAtPingFlush === undefined) {
      return false;
    }
    if (received <= inboundBytesAtPingFlush) {
      return false;
    }
    inboundBytesAtPingFlush = received;
    pongDeadline = Math.min(performance.now() + FRAME_PROGRESS_GRACE_MS, frameProgressDeadline);
    return performance.now() < pongDeadline;
  };
  const timer = setInterval(() => {
    if (socket.readyState !== 1) {
      stop();
      return;
    }
    if (awaitingPong && onMissedPong) {
      if (
        writeTimeoutActive ||
        (controlUiSocket && awaitingPong.pingWriteState === "completed") ||
        (pongDeadline !== undefined && performance.now() < pongDeadline)
      ) {
        return;
      }
      if (extendDeadlineForFrameProgress()) {
        return;
      }
      reportMissedPong();
      return;
    }
    const attempt: PingAttempt = { pingWriteState: "pending" };
    if (controlUiSocket && onMissedPong) {
      attempt.payload = Buffer.alloc(4);
      attempt.payload.writeUInt32BE(++pingSequence >>> 0);
    }
    awaitingPong = attempt;
    pongDeadline = undefined;
    if (onMissedPong && transport) {
      writeTimeoutActive = true;
      transport.on("timeout", reportMissedPong);
      transport.setTimeout(PING_WRITE_TIMEOUT_MS);
    }
    try {
      ping(
        attempt.payload,
        undefined,
        onMissedPong
          ? (error) => {
              if (awaitingPong !== attempt) {
                return;
              }
              attempt.pingWriteState = error ? "failed" : "completed";
              clearWriteTimeout();
              if (!error) {
                if (controlUiSocket) {
                  controlUiPongTimer = setTimeout(() => {
                    controlUiPongTimer = undefined;
                    if (awaitingPong === attempt && socket.readyState === 1) {
                      reportMissedPong();
                    }
                  }, CONTROL_UI_PONG_GRACE_MS);
                } else {
                  pongDeadline = performance.now() + DEFAULT_PONG_GRACE_MS;
                  frameProgressDeadline = performance.now() + MAX_FRAME_PROGRESS_GRACE_MS;
                  inboundBytesAtPingFlush = transport?.bytesRead;
                }
              }
            }
          : undefined,
      );
    } catch {
      attempt.pingWriteState = "failed";
      clearWriteTimeout();
    }
  }, KEEPALIVE_INTERVAL_MS);
  return stop;
}
