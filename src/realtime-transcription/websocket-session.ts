import { randomUUID } from "node:crypto";
import { toErrorObject, toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import type WebSocket from "ws";
import { RetrySupervisor } from "../../packages/retry/src/index.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { createNodeProxyAgent } from "../infra/net/node-proxy-agent.js";
import { createDebugProxyWebSocketAgent, resolveDebugProxySettings } from "../proxy-capture/env.js";
import { captureWsEventAsync } from "../proxy-capture/runtime.js";
import { createLazyRuntimeNamedExport } from "../shared/lazy-runtime.js";
import { copyOwnedBuffer } from "../shared/owned-buffer.js";
import type {
  RealtimeTranscriptionSession,
  RealtimeTranscriptionSessionCallbacks,
} from "./provider-types.js";

const loadWebSocket = createLazyRuntimeNamedExport(
  () => import("../../packages/gateway-client/src/websocket.js"),
  "WebSocket",
);
const WEBSOCKET_OPEN = 1;

// Generic websocket-backed realtime transcription session. Providers supply URL,
// protocol messages, and audio framing while core owns reconnection and queues.
export type RealtimeTranscriptionWebSocketTransport = {
  readonly callbacks: RealtimeTranscriptionSessionCallbacks;
  closeNow(): void;
  failConnect(error: Error): void;
  isOpen(): boolean;
  isReady(): boolean;
  markReady(): void;
  sendBinary(payload: Buffer): boolean;
  sendJson(payload: unknown): boolean;
};

/** Provider-specific hooks for creating a websocket transcription session. */
export type RealtimeTranscriptionWebSocketSessionOptions<Event = unknown> = {
  callbacks: RealtimeTranscriptionSessionCallbacks;
  connectClosedBeforeReadyMessage?: string;
  connectTimeoutMessage?: string;
  connectTimeoutMs?: number;
  closeTimeoutMs?: number;
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  maxQueuedBytes?: number;
  maxReconnectAttempts?: number;
  /** Finite audio must never be silently dropped or resumed on a new provider session. */
  lifecycle?: "continuous" | "utterance";
  /** Starts provider-specific shutdown when the caller requests close(). */
  onClose?: (transport: RealtimeTranscriptionWebSocketTransport) => void;
  onMessage?: (event: Event, transport: RealtimeTranscriptionWebSocketTransport) => void;
  onOpen?: (transport: RealtimeTranscriptionWebSocketTransport) => void;
  parseMessage?: (payload: Buffer) => Event;
  providerId: string;
  readyOnOpen?: boolean;
  reconnectDelayMs?: number;
  reconnectLimitMessage?: string;
  sendAudio: (audio: Buffer, transport: RealtimeTranscriptionWebSocketTransport) => void;
  url: string | (() => string | Promise<string>);
};

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
const DEFAULT_MAX_QUEUED_BYTES = 2 * 1024 * 1024;
// A raw WebSocket open is not recovery. Only a provider-ready connection
// that survives this window earns a fresh retry budget.
const RECONNECT_STABLE_RESET_MS = 30_000;
// Bound inbound messages before ws buffers them for JSON parsing. The 16 MiB cap
// matches realtime voice; ws rejects larger messages with close 1009 before
// they reach onMessage, replacing its 100 MiB client default.
const REALTIME_TRANSCRIPTION_WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
// ws retains outbound frames until the provider socket drains. Match the
// voice-call egress ceiling so a stalled provider cannot grow heap indefinitely.
const REALTIME_TRANSCRIPTION_WS_MAX_BUFFERED_BYTES = 1024 * 1024;

function defaultParseMessage(payload: Buffer): unknown {
  try {
    return JSON.parse(payload.toString()) as unknown;
  } catch {
    throw new Error("Realtime transcription websocket received malformed JSON.");
  }
}

class WebSocketRealtimeTranscriptionSession<Event> implements RealtimeTranscriptionSession {
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private closeNotified = false;
  private currentUrl = "";
  private queuedAudio: Array<Buffer | undefined> = [];
  private queuedAudioHead = 0;
  private queuedBytes = 0;
  private ready = false;
  private readySinceMs: number | undefined;
  private readonly reconnectSupervisor: RetrySupervisor;
  private reconnecting = false;
  private ws: WebSocket | null = null;
  private connectionGeneration = 0;
  private readonly flowId = randomUUID();
  private readonly options: RealtimeTranscriptionWebSocketSessionOptions<Event>;
  private transport: RealtimeTranscriptionWebSocketTransport | undefined;
  private cancelConnecting: (() => void) | undefined;

  constructor(options: RealtimeTranscriptionWebSocketSessionOptions<Event>) {
    this.options = options;
    this.reconnectSupervisor = new RetrySupervisor(
      {
        initialMs: options.reconnectDelayMs ?? 1000,
        maxMs: Number.MAX_SAFE_INTEGER,
        factor: 2,
        jitter: 0,
      },
      options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS,
    );
  }

  async connect(): Promise<void> {
    const previousSocket = this.ws;
    this.connectionGeneration += 1;
    this.cancelConnecting?.();
    this.forceClose(previousSocket);
    this.closed = false;
    this.closeNotified = false;
    this.readySinceMs = undefined;
    this.reconnecting = false;
    this.reconnectSupervisor.reset();
    await this.doConnect(this.connectionGeneration);
  }

  sendAudio(audio: Buffer): void {
    if (this.closed || audio.byteLength === 0) {
      return;
    }
    if (this.ws?.readyState === WEBSOCKET_OPEN && this.ready && this.transport) {
      this.options.sendAudio(audio, this.transport);
      return;
    }
    // Audio may arrive before provider-specific readiness. Queue bounded bytes
    // instead of dropping early microphone frames during connect/reconnect.
    this.queueAudio(audio);
  }

  close(): void {
    if (this.closed || !this.ensureCurrent()) {
      return;
    }
    this.closed = true;
    this.cancelConnecting?.();
    this.ready = false;
    this.readySinceMs = undefined;
    this.reconnectSupervisor.cancel();
    this.clearQueuedAudio();
    const socket = this.ws;
    const transport = this.transport;
    if (this.options.lifecycle === "utterance") {
      this.forceClose(socket);
      return;
    }
    if (!socket || socket.readyState !== WEBSOCKET_OPEN || !transport) {
      this.forceClose(socket);
      return;
    }
    try {
      this.options.onClose?.(transport);
    } catch (error) {
      this.emitError(error);
    }
    if (this.ws === socket) {
      // Keep the owning socket alive for provider final transcripts, but never
      // let its shutdown deadline terminate a later connection generation.
      this.closeTimer = setTimeout(
        () => this.forceClose(socket),
        this.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS,
      );
    }
  }

  isConnected(): boolean {
    return this.ready;
  }

  private async doConnect(generation: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      if (generation !== this.connectionGeneration || this.closed) {
        resolve();
        return;
      }
      this.ready = false;
      const debugProxy = resolveDebugProxySettings();
      const proxyAgent = createDebugProxyWebSocketAgent(debugProxy);
      let settled = false;
      let opened = false;
      let connectTimeout: ReturnType<typeof setTimeout> | undefined;
      let socket: WebSocket | undefined;

      const ownsGeneration = () => generation === this.connectionGeneration;
      const ownsSocket = () => ownsGeneration() && this.ws === socket;

      const clearConnectTimeout = () => {
        clearTimeout(connectTimeout);
        connectTimeout = undefined;
        if (this.cancelConnecting === finishClosedConnect) {
          this.cancelConnecting = undefined;
        }
      };

      const finishClosedConnect = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearConnectTimeout();
        resolve();
      };

      const finishConnect = () => {
        if (settled) {
          return;
        }
        if (!ownsSocket()) {
          finishClosedConnect();
          return;
        }
        this.ready = true;
        this.readySinceMs = Date.now();
        try {
          this.flushQueuedAudio(transport);
        } catch (error) {
          failConnect(toErrorObject(error, "Realtime audio send failed"));
          return;
        }
        settled = true;
        clearConnectTimeout();
        resolve();
      };

      const failConnect = (error: Error) => {
        if (settled) {
          return;
        }
        if (!ownsGeneration() || (socket && !ownsSocket())) {
          finishClosedConnect();
          return;
        }
        settled = true;
        clearConnectTimeout();
        this.emitError(error);
        this.forceClose(socket ?? this.ws);
        reject(error);
      };
      this.cancelConnecting = finishClosedConnect;

      const handleBackpressure = () => {
        const error = new Error(
          `${this.options.providerId} realtime transcription send buffer exceeded ${REALTIME_TRANSCRIPTION_WS_MAX_BUFFERED_BYTES} bytes; closing stalled connection`,
        );
        if (!settled) {
          failConnect(error);
          return;
        }
        if (socket && socket === this.ws) {
          const shouldReport = !this.closed;
          this.closed = true;
          this.cancelConnecting?.();
          this.reconnectSupervisor.cancel();
          this.clearQueuedAudio();
          this.forceClose(socket);
          if (shouldReport) {
            this.emitError(error);
          }
        }
      };

      const send = (payload: Buffer | string): boolean => {
        if (
          !socket ||
          !ownsSocket() ||
          socket.readyState !== WEBSOCKET_OPEN ||
          !this.ensureCurrent()
        ) {
          return false;
        }
        const payloadBytes =
          typeof payload === "string" ? Buffer.byteLength(payload) : payload.byteLength;
        if (socket.bufferedAmount + payloadBytes > REALTIME_TRANSCRIPTION_WS_MAX_BUFFERED_BYTES) {
          handleBackpressure();
          return false;
        }
        this.capture({ direction: "outbound", kind: "ws-frame", payload });
        socket.send(payload);
        return true;
      };

      const transport: RealtimeTranscriptionWebSocketTransport = {
        callbacks: this.options.callbacks,
        closeNow: () => {
          if (!ownsSocket()) {
            return;
          }
          const draining = this.closed;
          this.abortCurrent();
          if (draining) {
            this.notifyClose();
          }
        },
        failConnect: (error) => {
          if (ownsSocket()) {
            failConnect(error);
          }
        },
        isOpen: () => ownsSocket() && socket?.readyState === WEBSOCKET_OPEN,
        isReady: () => ownsSocket() && this.ready,
        markReady: () => {
          if (ownsSocket()) {
            finishConnect();
          }
        },
        sendBinary: send,
        sendJson: (payload) => send(JSON.stringify(payload)),
      };

      connectTimeout = setTimeout(() => {
        failConnect(
          new Error(
            this.options.connectTimeoutMessage ??
              `${this.options.providerId} realtime transcription connection timeout`,
          ),
        );
      }, this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);

      void (async () => {
        try {
          const [connection, NpmWebSocket] = await Promise.all([
            this.resolveConnection(),
            loadWebSocket(),
          ]);
          if (settled) {
            return;
          }
          if (!ownsGeneration() || this.closed || !this.ensureCurrent()) {
            finishClosedConnect();
            return;
          }

          this.currentUrl = connection.url;
          socket = new NpmWebSocket(this.currentUrl, {
            headers: connection.headers,
            maxPayload: REALTIME_TRANSCRIPTION_WS_MAX_PAYLOAD_BYTES,
            // Share CIDR bypass and managed proxy trust with other Node transports.
            agent: proxyAgent ?? createNodeProxyAgent({ mode: "env", targetUrl: connection.url }),
          });
          socket.binaryType = "nodebuffer";
          this.ws = socket;
          this.transport = transport;
        } catch (error) {
          failConnect(toStringifiedError(error));
          return;
        }

        socket.on("open", () => {
          if (!ownsSocket()) {
            return;
          }
          opened = true;
          this.capture({ direction: "local", kind: "ws-open" });
          try {
            this.options.onOpen?.(transport);
            if (this.options.readyOnOpen) {
              finishConnect();
            }
          } catch (error) {
            failConnect(toStringifiedError(error));
          }
        });

        socket.on("message", (data) => {
          if (!ownsSocket()) {
            return;
          }
          const payload = data as Buffer;
          this.capture({ direction: "inbound", kind: "ws-frame", payload });
          try {
            if (!this.options.onMessage) {
              return;
            }
            const parseMessage = this.options.parseMessage ?? defaultParseMessage;
            this.options.onMessage(parseMessage(payload) as Event, transport);
          } catch (error) {
            this.emitError(error);
          }
        });

        socket.on("error", (error) => {
          if (!ownsSocket()) {
            return;
          }
          const normalized = toStringifiedError(error);
          this.capture({ direction: "local", kind: "error", errorText: normalized.message });
          if (!opened || !settled) {
            failConnect(normalized);
            return;
          }
          this.emitError(normalized);
        });

        socket.on("close", (code, reasonBuffer) => {
          if (!ownsSocket()) {
            return;
          }
          clearConnectTimeout();
          this.capture({
            direction: "local",
            kind: "ws-close",
            closeCode: code,
            meta: { reason: reasonBuffer.length > 0 ? reasonBuffer.toString("utf8") : undefined },
          });
          const readyForMs = this.readySinceMs === undefined ? 0 : Date.now() - this.readySinceMs;
          this.ready = false;
          this.readySinceMs = undefined;
          if (readyForMs >= RECONNECT_STABLE_RESET_MS) {
            this.reconnectSupervisor.reset();
          }
          clearTimeout(this.closeTimer);
          this.closeTimer = undefined;
          if (this.closed) {
            this.forceClose(socket);
            // A completed close handshake may omit its status code (1005).
            if (code === 1000 || code === 1001 || code === 1005) {
              this.notifyClose();
            }
            return;
          }
          if (!opened || !settled) {
            failConnect(
              new Error(
                this.options.connectClosedBeforeReadyMessage ??
                  `${this.options.providerId} realtime transcription connection closed before ready`,
              ),
            );
            return;
          }
          if (this.options.lifecycle === "utterance") {
            this.closed = true;
            this.clearQueuedAudio();
            this.forceClose(socket);
            this.emitError(
              new Error(
                `${this.options.providerId} transcription connection lost before completion`,
              ),
            );
            return;
          }
          void this.attemptReconnect(generation);
        });
      })();
    });
  }

  private async resolveConnection(): Promise<{
    headers?: Record<string, string>;
    url: string;
  }> {
    const url = await (typeof this.options.url === "function"
      ? this.options.url()
      : this.options.url);
    const headers = await (typeof this.options.headers === "function"
      ? this.options.headers()
      : this.options.headers);
    return { url, headers };
  }

  private async attemptReconnect(generation: number): Promise<void> {
    if (generation !== this.connectionGeneration || this.closed || this.reconnecting) {
      return;
    }
    const retry = this.reconnectSupervisor.next();
    if (!retry) {
      this.emitError(
        new Error(
          this.options.reconnectLimitMessage ??
            `${this.options.providerId} realtime transcription reconnect limit reached`,
        ),
      );
      return;
    }
    this.reconnecting = true;
    try {
      await sleepWithAbort(retry.delayMs, retry.signal);
      if (generation === this.connectionGeneration && !this.closed) {
        await this.doConnect(generation);
      }
    } catch {
      if (generation === this.connectionGeneration && !this.closed) {
        this.reconnecting = false;
        await this.attemptReconnect(generation);
      }
    } finally {
      if (generation === this.connectionGeneration) {
        this.reconnecting = false;
      }
    }
  }

  private queueAudio(audio: Buffer): void {
    if (
      this.options.lifecycle === "utterance" &&
      this.queuedBytes + audio.byteLength >
        (this.options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES)
    ) {
      this.close();
      this.emitError(
        new Error(`${this.options.providerId} transcription audio queue exceeded its byte limit`),
      );
      return;
    }
    const queued = copyOwnedBuffer(audio);
    this.queuedAudio.push(queued);
    this.queuedBytes += queued.byteLength;
    while (
      this.queuedBytes > (this.options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES) &&
      this.queuedAudioHead < this.queuedAudio.length
    ) {
      // Keep the most recent audio when reconnects stall; old buffered audio is
      // less useful than avoiding unbounded memory growth. Advancing a head
      // index keeps sustained overflow amortized O(1) instead of shifting the queue.
      const dropped = this.queuedAudio[this.queuedAudioHead];
      this.queuedAudio[this.queuedAudioHead] = undefined;
      this.queuedAudioHead += 1;
      this.queuedBytes -= dropped?.byteLength ?? 0;
    }
    if (this.queuedAudioHead > 0 && this.queuedAudioHead * 2 >= this.queuedAudio.length) {
      this.queuedAudio = this.queuedAudio.slice(this.queuedAudioHead);
      this.queuedAudioHead = 0;
    }
  }

  private flushQueuedAudio(transport: RealtimeTranscriptionWebSocketTransport): void {
    while (this.queuedAudioHead < this.queuedAudio.length) {
      const audio = this.queuedAudio[this.queuedAudioHead];
      if (audio) {
        this.options.sendAudio(audio, transport);
        this.queuedBytes -= audio.byteLength;
      }
      this.queuedAudio[this.queuedAudioHead] = undefined;
      this.queuedAudioHead += 1;
    }
    this.clearQueuedAudio();
  }

  private clearQueuedAudio(): void {
    this.queuedAudio = [];
    this.queuedAudioHead = 0;
    this.queuedBytes = 0;
  }

  private ensureCurrent(): boolean {
    try {
      this.options.callbacks.assertCurrent?.();
      return true;
    } catch (error) {
      // Queued audio and reconnects can outlive the request that admitted them.
      this.abortCurrent();
      this.emitError(error);
      return false;
    }
  }

  private abortCurrent(): void {
    this.closed = true;
    this.cancelConnecting?.();
    this.reconnectSupervisor.cancel();
    this.clearQueuedAudio();
    this.forceClose();
  }

  private forceClose(socket: WebSocket | null | undefined = this.ws): void {
    if (socket !== this.ws) {
      return;
    }
    clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
    this.ready = false;
    this.readySinceMs = undefined;
    this.ws = null;
    this.transport = undefined;
    socket?.terminate();
  }

  private emitError(error: unknown): void {
    const normalized = toStringifiedError(error);
    try {
      this.options.callbacks.onError?.(normalized);
    } catch (callbackError) {
      this.capture({
        direction: "local",
        kind: "error",
        errorText: toStringifiedError(callbackError).message,
      });
    }
  }

  private notifyClose(): void {
    if (this.closeNotified) {
      return;
    }
    this.closeNotified = true;
    try {
      this.options.callbacks.onClose?.();
    } catch (error) {
      this.emitError(error);
    }
  }

  private capture(event: Omit<Parameters<typeof captureWsEventAsync>[0], "url" | "flowId">): void {
    // Finalization retains capture failures; callbacks only observe the returned Promise.
    void captureWsEventAsync({
      url: this.currentUrl,
      flowId: this.flowId,
      ...event,
      meta: {
        provider: this.options.providerId,
        capability: "realtime-transcription",
        ...event.meta,
      },
    }).catch(() => {});
  }
}

/** Creates a reusable websocket session wrapper for a provider implementation. */
export function createRealtimeTranscriptionWebSocketSession<Event = unknown>(
  options: RealtimeTranscriptionWebSocketSessionOptions<Event>,
): RealtimeTranscriptionSession {
  return new WebSocketRealtimeTranscriptionSession(options);
}
