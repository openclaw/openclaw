import type { InteractionWebRTCConnection, InteractionWebRTCTransport } from "@google/genai";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { RealtimeVoiceCloseOptions } from "../../../../../src/talk/provider-types.js";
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

export class GoogleDuplexRealtimeTalkTransport implements RealtimeTalkTransport {
  private connection?: InteractionWebRTCConnection;
  private rtc?: InteractionWebRTCTransport;
  private audio?: HTMLAudioElement;
  private meter?: RealtimeTalkMediaStreamMeter;
  private readonly abort = new AbortController();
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
  private closing = false;
  private completed = false;
  private consumeTask?: Promise<void>;
  private closeTask?: Promise<void>;

  constructor(
    private readonly session: RealtimeTalkWebRtcSdpSessionResult,
    private readonly ctx: RealtimeTalkTransportContext,
  ) {
    this.camera = new RealtimeTalkCameraOwner({
      getDeviceId: () => ctx.videoDeviceId,
      setDeviceId: (id) => (ctx.videoDeviceId = id),
      isClosed: () => this.closing,
      onStream: (stream) => ctx.callbacks.onVideoStream?.(stream),
      onAcquired: () => this.frames.start(),
      onReleased: () => this.frames.stop(),
    });
    this.tools = new GoogleLiveToolOwner({
      ctx,
      isClosed: () => this.closing,
      failConnection: () => this.fail("Gemini Live Duplex could not deliver the tool result"),
      isDescribeViewActive: () => this.frames.hasSentFrame(),
      sendResult: (callId, name, result) => {
        if (this.connection && !this.closing) {
          void this.connection
            .send({
              event_type: "function_result",
              call_id: callId,
              name,
              result,
              ...(asOptionalRecord(result)?.error ? { is_error: true } : {}),
            })
            .catch(() => this.fail("Gemini Live Duplex could not deliver the tool result"));
        }
      },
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
    const rtc = new InteractionWebRTCTransport({ mediaStream: stream, audioElement: this.audio });
    this.rtc = rtc;
    const ai = new GoogleGenAI({ apiKey: this.session.clientSecret, apiVersion: "v1beta" });
    try {
      const connection = await ai.interactions.connect(
        id,
        { transport: rtc, api_version: "v1beta" },
        { timeout_ms: CONNECT_MS, fetch_options: { signal: this.abort.signal } },
      );
      if (this.closing) {
        connection.detach();
        return "cancelled";
      }
      this.connection = connection;
      this.consumeTask = this.consume(connection);
      return "ready";
    } catch {
      if (this.closing) {
        return "cancelled";
      }
      throw new Error(
        "Gemini Live Duplex could not open the browser media connection. Try again or select gateway-relay for audio.",
      );
    }
  }

  activate(): void {
    this.ctx.callbacks.onTalkEvent?.({ type: "session.ready" });
    this.ctx.callbacks.onStatus?.("listening");
  }

  setVideoEnabled(enabled: boolean): Promise<void> {
    return this.camera.setEnabled(enabled);
  }

  switchCamera(deviceId: string | undefined): Promise<void> {
    return this.camera.switchDevice(deviceId);
  }

  private async consume(connection: InteractionWebRTCConnection): Promise<void> {
    try {
      for await (const frame of connection.receive()) {
        const event = asOptionalRecord(frame);
        if (!event) {
          continue;
        }
        if (event.event_type === "interaction.completed") {
          this.completed = true;
          if (!this.closing) {
            void this.stop();
          }
          return;
        }
        if (
          event.event_type === "error" ||
          event.event_type === "interaction.cancelled" ||
          event.event_type === "interaction.requires_reconnection"
        ) {
          throw new Error("Gemini Live Duplex disconnected");
        }
        if (
          event.event_type === "function_call" &&
          !this.closing &&
          typeof event.call_id === "string" &&
          typeof event.name === "string"
        ) {
          void this.tools.handleCall({
            id: event.call_id,
            name: event.name,
            args: event.arguments,
          });
        } else {
          this.receiveTranscript(event);
        }
      }
      if (!this.closing) {
        this.fail("Gemini Live Duplex disconnected. Start Talk again.");
      }
    } catch {
      if (!this.closing) {
        this.fail("Gemini Live Duplex disconnected. Start Talk again.");
      }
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
      this.transcripts.set(id, { role: event.source === "user" ? "user" : "assistant", text: "" });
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
    if (text && (!this.closing || final)) {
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
    if (!this.closing) {
      this.ctx.callbacks.onStatus?.("error", detail);
      void this.stop({ disposition: "abort" });
    }
  }

  stop(options?: RealtimeVoiceCloseOptions & { emitClosed?: boolean }): Promise<void> {
    return (this.closeTask ??= this.finish(options));
  }

  private async finish(
    options?: RealtimeVoiceCloseOptions & { emitClosed?: boolean },
  ): Promise<void> {
    this.closing = true;
    this.ctx.input.stop();
    this.camera.release();
    this.meter?.stop();
    this.tools.release(options?.disposition);
    this.audio?.pause();
    this.audio?.remove();
    const connection = this.connection;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    try {
      if (connection && !this.completed) {
        if (options?.disposition === "abort") {
          await connection.cancel();
        } else {
          await connection.complete();
          // complete() sends a frame. Keep receiving final transcripts through the server acknowledgement.
          await Promise.race([
            this.consumeTask,
            new Promise<void>((resolve) => {
              timer = globalThis.setTimeout(resolve, CLOSE_MS);
            }),
          ]);
          if (!this.completed) {
            await connection.cancel();
          }
        }
      }
    } finally {
      globalThis.clearTimeout(timer);
      this.abort.abort();
      connection?.detach();
      this.rtc?.close();
      this.transcripts.clear();
      if (options?.emitClosed !== false) {
        this.ctx.callbacks.onTalkEvent?.({ type: "session.closed" });
      }
    }
  }
}
