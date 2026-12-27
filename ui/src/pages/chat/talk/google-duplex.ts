import type { InteractionWebRTCConnection, InteractionWebRTCTransport } from "@google/genai";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { RealtimeVoiceCloseOptions } from "../../../../../src/talk/provider-types.js";
import { resolveUiTimeoutMs } from "../../../lib/ui-timeouts.ts";
import { RealtimeTalkMediaStreamMeter } from "./audio.ts";
import { RealtimeTalkCameraFramePublisher } from "./camera-frames.ts";
import { RealtimeTalkCameraOwner } from "./camera-owner.ts";
import { GoogleLiveToolOwner } from "./google-live-tools.ts";
import type {
  RealtimeTalkTransport,
  RealtimeTalkTransportContext,
  RealtimeTalkTransportStartResult,
  RealtimeTalkWebRtcSdpSessionResult,
} from "./shared.ts";
import type { RealtimeTalkVideoFrame } from "./video.ts";
import { realtimeTalkDataChannelMaxMessageSize } from "./webrtc-support.ts";

const CONNECT_MS = 30_000;
const CLOSE_MS = 5_000;

function videoMessage(frame: RealtimeTalkVideoFrame) {
  return { event_type: "input.video.append", data: frame.data, mime_type: frame.mimeType } as const;
}

class DuplexBrowserError extends Error {}

function admissionError(cause: unknown): Error {
  const record = asOptionalRecord(cause);
  const code = record?.httpStatus ?? record?.status;
  const http =
    typeof code === "number" && Number.isInteger(code) && code >= 100 && code < 600
      ? code
      : undefined;
  const hint =
    http === 401 || http === 403
      ? "Check your Google credentials."
      : http === 429
        ? "Try again later."
        : "Try again or select gateway-relay for audio.";
  return new DuplexBrowserError(
    `Gemini Live Duplex could not open the browser media connection${http ? ` (HTTP ${http})` : ""}. ${hint}`,
  );
}

export class GoogleDuplexRealtimeTalkTransport implements RealtimeTalkTransport {
  readonly drainsTranscriptsOnStop = true;
  private readonly firstReady = Promise.withResolvers<RealtimeTalkTransportStartResult>();
  private readonly terminal = Promise.withResolvers<void>();
  private attach?: () => Promise<InteractionWebRTCConnection>;
  private nextConnection?: PromiseWithResolvers<InteractionWebRTCConnection | undefined>;
  private lastTranscriptId: string | null = null;
  private active = false;
  private failure?: Error;
  private connection?: InteractionWebRTCConnection;
  private rtc?: InteractionWebRTCTransport;
  private audio?: HTMLAudioElement;
  private meter?: RealtimeTalkMediaStreamMeter;
  private ackTimer?: ReturnType<typeof globalThis.setTimeout>;
  private readonly camera: RealtimeTalkCameraOwner;
  private readonly tools: GoogleLiveToolOwner;
  private readonly frames = new RealtimeTalkCameraFramePublisher({
    camera: () => this.camera,
    bounds: { width: 640, height: 360 },
    maxBytes: () => realtimeTalkDataChannelMaxMessageSize(this.rtc?.peerConnection ?? null),
    message: videoMessage,
    send: (message) => {
      if (!this.connection) {
        throw new Error("Gemini Live Duplex camera connection closed");
      }
      return this.connection.send(message);
    },
    onError: (error) => {
      this.camera.release();
      this.ctx.callbacks.onVideoError?.(error);
    },
  });
  private readonly transcripts = new Map<string, { role: "assistant" | "user"; text: string }>();
  private aborting = false;
  private completed = false;
  private closeTask?: Promise<void>;

  private get closing(): boolean {
    return this.closeTask !== undefined;
  }

  constructor(
    private readonly session: RealtimeTalkWebRtcSdpSessionResult,
    private readonly ctx: RealtimeTalkTransportContext,
  ) {
    this.camera = new RealtimeTalkCameraOwner({
      getDeviceId: () => ctx.videoDeviceId,
      setDeviceId: (id) => (ctx.videoDeviceId = id),
      isClosed: () => this.closing,
      onStream: (stream) => ctx.callbacks.onVideoStream?.(stream),
      onAcquired: () => {
        if (this.connection && !this.nextConnection) {
          this.frames.start();
        }
      },
      onReleased: () => this.frames.stop(),
    });
    this.tools = new GoogleLiveToolOwner({
      ctx,
      isClosed: () => this.closing,
      failConnection: () => this.fail("Gemini Live Duplex could not deliver the tool result"),
      isDescribeViewActive: () => this.frames.hasSentFrame(),
      sendResult: (callId, name, result) => {
        void this.sendToolResult(callId, name, result).catch(() =>
          this.fail("Gemini Live Duplex could not deliver the tool result"),
        );
      },
    });
  }

  private async sendToolResult(callId: string, name: string, result: unknown): Promise<void> {
    const connection = this.nextConnection ? await this.nextConnection.promise : this.connection;
    if (!connection || this.closing) {
      return;
    }
    await connection.send({
      event_type: "function_result",
      call_id: callId,
      name,
      result,
      ...(asOptionalRecord(result)?.error ? { is_error: true } : {}),
    });
  }

  async start(): Promise<RealtimeTalkTransportStartResult> {
    const id = this.session.providerSessionId;
    if (!id) {
      throw new Error("Gemini Live Duplex did not return a browser interaction ID");
    }
    const { GoogleGenAI, InteractionWebRTCTransport } = await import("@google/genai");
    if (this.closing) {
      return "cancelled";
    }
    const stream = this.ctx.input.adopt((reason) => this.fail(reason));
    if (this.ctx.callbacks.onInputLevel) {
      this.meter = new RealtimeTalkMediaStreamMeter(this.ctx.callbacks.onInputLevel);
      this.meter.start(stream);
    }
    this.audio = document.createElement("audio");
    this.audio.autoplay = true;
    this.audio.setAttribute("playsinline", "");
    this.audio.hidden = true;
    document.body.append(this.audio);
    const ai = new GoogleGenAI({ apiKey: this.session.clientSecret, apiVersion: "v1beta" });
    this.attach = async () => {
      const rtc = new InteractionWebRTCTransport({ mediaStream: stream, audioElement: this.audio });
      this.rtc = rtc;
      return ai.interactions.connect(
        id,
        { transport: rtc, api_version: "v1beta" },
        { timeout_ms: resolveUiTimeoutMs("ui.talk.duplex-connect", CONNECT_MS) },
      );
    };
    void this.consume();
    return this.firstReady.promise;
  }

  activate(): void {
    if (this.active || this.closing) {
      return;
    }
    this.active = true;
    this.ctx.callbacks.onTalkEvent?.({ type: "session.ready" });
    this.ctx.callbacks.onStatus?.("listening");
  }

  setVideoEnabled(enabled: boolean): Promise<void> {
    return this.camera.setEnabled(enabled);
  }

  switchCamera(deviceId: string | undefined): Promise<void> {
    return this.camera.switchDevice(deviceId);
  }

  private async consume(): Promise<void> {
    try {
      while (!this.closing && this.attach) {
        let connection: InteractionWebRTCConnection;
        try {
          connection = await this.attach();
        } catch (cause) {
          if (this.closing) {
            return;
          }
          throw admissionError(cause);
        }
        if (this.closing) {
          connection.detach();
          return;
        }
        this.connection = connection;
        this.ackTimer = globalThis.setTimeout(
          () => this.fail("Gemini Live Duplex did not acknowledge the browser connection"),
          resolveUiTimeoutMs("ui.talk.duplex-ack", CONNECT_MS),
        );
        let reconnect = false;
        let drainTimeout: ReturnType<typeof globalThis.setTimeout> | undefined;
        try {
          for await (const frame of connection.receive()) {
            const event = asOptionalRecord(frame);
            if (!event) {
              continue;
            }
            switch (event.event_type) {
              case "interaction.connected":
                globalThis.clearTimeout(this.ackTimer);
                if (!this.closing) {
                  this.firstReady.resolve("ready");
                  this.nextConnection?.resolve(connection);
                  this.nextConnection = undefined;
                  if (this.camera.hasLiveTrack()) {
                    this.frames.start();
                  }
                }
                break;
              case "interaction.requires_reconnection":
                if (this.closing) {
                  throw new DuplexBrowserError(
                    "Gemini Live Duplex disconnected before acknowledging completion",
                  );
                }
                // Drain the current peer. Reattach the same interaction and local tracks using a fresh SDP offer.
                this.nextConnection ??= Promise.withResolvers<
                  InteractionWebRTCConnection | undefined
                >();
                this.frames.stop();
                reconnect = true;
                drainTimeout ??= globalThis.setTimeout(
                  () => connection.detach(),
                  resolveUiTimeoutMs("ui.talk.duplex-drain", CLOSE_MS),
                );
                break;
              case "interaction.completed": {
                const code = asOptionalRecord(event.status)?.code;
                if (typeof code === "number" && code !== 0) {
                  throw new DuplexBrowserError(`Gemini Live Duplex ended with status ${code}`);
                }
                this.completed = true;
                this.terminal.resolve();
                if (!this.closing) {
                  this.firstReady.resolve("cancelled");
                  void this.stop().catch(() => undefined);
                }
                return;
              }
              case "error":
              case "interaction.cancelled":
                if (this.aborting && event.event_type === "interaction.cancelled") {
                  return;
                }
                throw new DuplexBrowserError("Gemini Live Duplex disconnected. Start Talk again.");
              case "function_call":
                if (
                  !this.closing &&
                  typeof event.call_id === "string" &&
                  typeof event.name === "string"
                ) {
                  void this.tools
                    .handleCall({ id: event.call_id, name: event.name, args: event.arguments })
                    .catch(() => this.fail("Gemini Live Duplex could not run the requested tool"));
                }
                break;
              default:
                this.receiveTranscript(event);
            }
          }
        } finally {
          globalThis.clearTimeout(this.ackTimer);
          globalThis.clearTimeout(drainTimeout);
          if (reconnect && !this.closing) {
            connection.detach();
          }
        }
        this.connection = undefined;
        if (this.aborting) {
          return;
        }
        if (!reconnect || this.closing) {
          throw new DuplexBrowserError(
            "Gemini Live Duplex disconnected before acknowledging completion",
          );
        }
      }
    } catch (cause) {
      const reason =
        cause instanceof DuplexBrowserError
          ? cause.message
          : "Gemini Live Duplex disconnected. Start Talk again.";
      this.fail(reason);
    } finally {
      this.nextConnection?.resolve(undefined);
      this.terminal.resolve();
    }
  }

  private receiveTranscript(event: Record<string, unknown>): void {
    const id = event.transcript_id;
    if (typeof id !== "string") {
      return;
    }
    if (event.event_type === "output.transcript.start") {
      if (this.transcripts.size >= 16) {
        throw new Error("Too many open Gemini Live Duplex transcripts");
      }
      if (this.transcripts.has(id)) {
        return;
      }
      const role = event.source === "user" ? "user" : "assistant";
      this.transcripts.set(id, { role, text: "" });
      this.ctx.callbacks.onTranscriptItem?.({
        type: "created",
        itemId: id,
        previousItemId: this.lastTranscriptId,
        role,
      });
      this.lastTranscriptId = id;
      return;
    }
    const track = this.transcripts.get(id);
    if (!track) {
      return;
    }
    const final = event.event_type === "output.transcript.stop";
    let text = track.text;
    if (final) {
      this.transcripts.delete(id);
    } else if (event.event_type === "output.transcript.delta" && typeof event.text === "string") {
      text += event.text;
      if (text.length > 256 * 1024) {
        throw new Error("Gemini Live Duplex transcript exceeded the session limit");
      }
      if (event.transcription_type !== "interim") {
        track.text = text;
      }
    } else {
      return;
    }
    // An empty final withdraws a prior interim caption and settles its persistence reservation.
    if (final || (text && !this.closing)) {
      this.ctx.callbacks.onTranscript?.({
        role: track.role,
        text,
        final,
        textMode: "snapshot",
        itemId: id,
      });
    }
  }

  private fail(detail: string): void {
    this.failure ??= new Error(detail);
    this.firstReady.reject(this.failure);
    if (!this.closing) {
      void this.stop().catch(() => undefined);
    }
  }

  stop(options?: RealtimeVoiceCloseOptions & { emitClosed?: boolean }): Promise<void> {
    if (!this.closeTask) {
      // session.closed may synchronously ask this same transport to retire.
      const close = Promise.withResolvers<void>();
      this.closeTask = close.promise;
      void this.finish(options).then(close.resolve, close.reject);
    }
    return this.closeTask;
  }

  private async finish(
    options?: RealtimeVoiceCloseOptions & { emitClosed?: boolean },
  ): Promise<void> {
    // A transport fault aborts Google inference. Only an explicit operator abort cancels accepted agent work.
    this.aborting = options?.disposition === "abort" || this.failure !== undefined;
    this.firstReady.resolve("cancelled");
    this.nextConnection?.resolve(undefined);
    globalThis.clearTimeout(this.ackTimer);
    this.ctx.input.stop();
    this.camera.release();
    this.meter?.stop();
    this.tools.release(options?.disposition);
    this.audio?.pause();
    this.audio?.remove();
    // An attached peer can still acknowledge completion while draining or before its attach event.
    // When SDP is in flight, stop it immediately and let the Gateway revoke the interaction token.
    const connection = this.connection;
    if (this.nextConnection && !connection && options?.disposition !== "abort") {
      this.failure ??= new Error(
        "Gemini Live Duplex stopped during reconnection before acknowledging completion",
      );
    }
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    try {
      if (connection && !this.completed) {
        if (this.aborting) {
          await connection.cancel();
        } else {
          await connection.complete();
          // complete() sends a frame. Keep receiving final transcripts through the server acknowledgement.
          await Promise.race([
            this.terminal.promise,
            new Promise<void>((resolve) => {
              timer = globalThis.setTimeout(
                resolve,
                resolveUiTimeoutMs("ui.talk.duplex-close", CLOSE_MS),
              );
            }),
          ]);
          if (!this.completed) {
            this.failure ??= new Error("Gemini Live Duplex did not acknowledge completion");
            await connection.cancel();
          }
        }
      }
    } catch {
      this.failure ??= new Error("Gemini Live Duplex could not confirm shutdown");
    } finally {
      globalThis.clearTimeout(timer);
      connection?.detach();
      this.rtc?.close();
      this.transcripts.clear();
      if (this.failure) {
        this.ctx.callbacks.onStatus?.("error", this.failure.message);
      }
      if (options?.emitClosed !== false) {
        this.ctx.callbacks.onTalkEvent?.({
          type: "session.closed",
          ...(this.completed ? { outcome: "completed" as const } : {}),
        });
      }
    }
    if (this.failure) {
      throw this.failure;
    }
  }
}
