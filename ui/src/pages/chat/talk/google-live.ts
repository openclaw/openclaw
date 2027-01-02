import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { RealtimeVoiceCloseOptions } from "../../../../../src/talk/provider-types.js";
import { bytesToBase64 } from "../../../lib/bytes-base64.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import {
  floatToPcm16,
  RealtimeTalkMediaStreamMeter,
  RealtimeTalkPcmInputPump,
  RealtimeTalkPcmOutputQueue,
} from "./audio.ts";
import { RealtimeTalkCameraFramePublisher } from "./camera-frames.ts";
import { RealtimeTalkCameraOwner } from "./camera-owner.ts";
import { buildGoogleLiveUrl, GOOGLE_LIVE_SETUP_TIMEOUT_MS } from "./google-live-lifecycle.ts";
import { GoogleLiveToolOwner, type GoogleLiveFunctionCall } from "./google-live-tools.ts";
import {
  type RealtimeTalkJsonPcmWebSocketSessionResult,
  steerRealtimeTalkActiveConsult,
  shouldAutoControlRealtimeVoiceAgentText,
  shouldInterruptRealtimeTalkControlResponse,
  type RealtimeTalkTransport,
  type RealtimeTalkTransportContext,
  type RealtimeTalkTransportStartResult,
} from "./shared.ts";
import type { RealtimeTalkVideoFrame } from "./video.ts";

type GoogleLiveMessage = {
  setupComplete?: unknown;
  sessionResumptionUpdate?: { resumable?: boolean; newHandle?: string };
  goAway?: { timeLeft?: string };
  serverContent?: {
    interrupted?: boolean;
    interactionStatus?: "IN_PROGRESS" | "IDLE";
    inputTranscription?: { text?: string; finished?: boolean };
    outputTranscription?: { text?: string; finished?: boolean };
    modelTurn?: {
      parts?: Array<{
        inlineData?: { data?: string; mimeType?: string };
      }>;
    };
    generationComplete?: boolean;
    turnComplete?: boolean;
  };
  toolCall?: {
    functionCalls?: GoogleLiveFunctionCall[];
  };
  toolCallCancellation?: {
    ids?: string[];
  };
};

const GOOGLE_LIVE_VIDEO_MESSAGE_MAX_BYTES = 512 * 1024;
const GOOGLE_LIVE_MAX_TRANSCRIPT_BYTES = 256 * 1024;
const utf8Encoder = new TextEncoder();
function googleLiveVideoMessage(frame: RealtimeTalkVideoFrame): unknown {
  return {
    realtimeInput: {
      video: frame,
    },
  };
}

function usesLiveBackgroundReasoning(initialMessage: unknown): boolean {
  const setup = asOptionalObjectRecord(asOptionalObjectRecord(initialMessage)?.setup);
  const generation = asOptionalObjectRecord(setup?.generationConfig);
  const level = asOptionalObjectRecord(generation?.thinkingConfig)?.thinkingLevel;
  return level === "LOW" || level === "MEDIUM" || level === "HIGH";
}

export class GoogleLiveRealtimeTalkTransport implements RealtimeTalkTransport {
  private readonly gemini31LiveModel: boolean;
  private readonly completeInputTranscripts: boolean;
  private readonly backgroundReasoning: boolean;
  private readonly scheduleToolResponses: boolean;
  readonly setVideoEnabled?: (enabled: boolean) => Promise<void>;
  readonly switchCamera?: (videoDeviceId: string | undefined) => Promise<void>;
  private ws: WebSocket | null = null;
  private socketListeners = new AbortController();
  private readonly resumptionEnabled: boolean;
  private resumptionHandle?: string;
  private resumeRequested = false;
  private readonly pendingMessages: unknown[] = [];
  private setupTimeout: ReturnType<typeof globalThis.setTimeout> | null = null;
  private readonly input = this.ctx.input;
  private inputContext: AudioContext | null = null;
  private inputMeter: RealtimeTalkMediaStreamMeter | null = null;
  private readonly inputPump = new RealtimeTalkPcmInputPump();
  private closed = false;
  private readonly camera?: RealtimeTalkCameraOwner;
  private active = false;
  private readonly startup = Promise.withResolvers<RealtimeTalkTransportStartResult>();
  private cameraPublished = false;
  private readonly frames = new RealtimeTalkCameraFramePublisher({
    camera: () => this.camera,
    maxBytes: () => GOOGLE_LIVE_VIDEO_MESSAGE_MAX_BYTES,
    message: googleLiveVideoMessage,
    send: (message) => {
      if (!this.send(message)) {
        throw new Error("Google Live socket is not open");
      }
    },
    onError: (error) => this.reportToolResultSubmissionError(error),
  });
  private readonly outputQueue = new RealtimeTalkPcmOutputQueue();
  private readonly toolOwner?: GoogleLiveToolOwner;
  private readonly pendingTranscripts = {
    user: { text: "", byteCount: 0 },
    assistant: { text: "", byteCount: 0 },
  };

  constructor(
    private readonly session: RealtimeTalkJsonPcmWebSocketSessionResult,
    private readonly ctx: RealtimeTalkTransportContext,
  ) {
    const modelId = session.model?.replace(/^models\//, "") ?? "";
    const setup = asOptionalObjectRecord(asOptionalObjectRecord(session.initialMessage)?.setup);
    this.resumptionEnabled = Boolean(asOptionalObjectRecord(setup?.sessionResumption));
    this.gemini31LiveModel =
      !session.model || (modelId.startsWith("gemini-3.1-") && modelId.includes("-live"));
    const supportsBackgroundReasoning = modelId === "gemini-4-live" || modelId === "gemini-live-1";
    this.completeInputTranscripts =
      this.gemini31LiveModel ||
      modelId.startsWith("gemini-3.8-live") ||
      supportsBackgroundReasoning;
    this.backgroundReasoning =
      supportsBackgroundReasoning && usesLiveBackgroundReasoning(session.initialMessage);
    this.scheduleToolResponses =
      !this.gemini31LiveModel &&
      !this.backgroundReasoning &&
      !(modelId.startsWith("gemini-3.8-live") && modelId.includes("extended-thinking"));
    if (modelId === "gemini-4-live-translate") {
      return;
    }
    this.toolOwner = new GoogleLiveToolOwner({
      ctx: {
        ...ctx,
        callbacks: {
          ...ctx.callbacks,
          onStatus: this.backgroundReasoning
            ? undefined
            : (...args) => {
                if (this.setupTimeout === null) {
                  ctx.callbacks.onStatus?.(...args);
                }
              },
        },
      },
      isClosed: () => this.closed,
      failConnection: (detail) => this.failConnection(this.ws, detail),
      isDescribeViewActive: () => this.frames.hasSentFrame(),
      sendResult: (callId, name, result) => this.sendToolResult(callId, name, result),
    });
    const camera = new RealtimeTalkCameraOwner({
      getDeviceId: () => this.ctx.videoDeviceId,
      setDeviceId: (deviceId) => (this.ctx.videoDeviceId = deviceId),
      isClosed: () => this.closed,
      onStream: (stream) => {
        if (stream) {
          if (!this.active) {
            return;
          }
          this.cameraPublished = true;
          this.ctx.callbacks.onVideoStream?.(stream);
        } else if (this.cameraPublished) {
          this.cameraPublished = false;
          this.ctx.callbacks.onVideoStream?.(null);
        }
      },
      onAcquired: () => {
        if (this.active && this.setupTimeout === null) {
          this.frames.start();
        }
      },
      onReleased: () => this.frames.stop(),
    });
    this.camera = camera;
    this.setVideoEnabled = (enabled) => camera.setEnabled(enabled);
    this.switchCamera = (deviceId) => camera.switchDevice(deviceId);
  }

  async start(): Promise<RealtimeTalkTransportStartResult> {
    if (typeof WebSocket === "undefined") {
      throw new Error("Realtime Talk requires browser WebSocket and microphone access");
    }
    if (this.session.protocol !== "google-live-bidi") {
      throw new Error(`Unsupported realtime WebSocket protocol: ${this.session.protocol}`);
    }
    const wsUrl = buildGoogleLiveUrl(this.session);
    this.input.adopt((detail) => this.failConnection(this.ws, detail));
    this.inputContext = new AudioContext({ sampleRate: this.session.audio.inputSampleRateHz });
    this.outputQueue.open(this.session.audio.outputSampleRateHz);
    this.openSocket(wsUrl);
    const result = await this.startup.promise;
    return this.closed ? "cancelled" : result;
  }

  private openSocket(wsUrl: string, resumptionHandle?: string): void {
    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    this.setupTimeout = globalThis.setTimeout(() => {
      if (this.closed || this.ws !== ws) {
        return;
      }
      this.setupTimeout = null;
      this.failConnection(
        ws,
        `Realtime connection timed out after ${GOOGLE_LIVE_SETUP_TIMEOUT_MS}ms`,
      );
    }, GOOGLE_LIVE_SETUP_TIMEOUT_MS);
    const listenerOptions = { signal: this.socketListeners.signal };
    listen(
      ws,
      "open",
      () => {
        if (this.closed || this.ws !== ws) {
          return;
        }
        const initial = asOptionalObjectRecord(this.session.initialMessage) ?? { setup: {} };
        this.send(
          resumptionHandle
            ? {
                ...initial,
                setup: {
                  ...asOptionalObjectRecord(initial.setup),
                  sessionResumption: { handle: resumptionHandle },
                },
              }
            : initial,
        );
      },
      listenerOptions,
    );
    listen(
      ws,
      "message",
      (event) => {
        this.handleMessage(ws, event.data);
      },
      listenerOptions,
    );
    listen(
      ws,
      "close",
      (event) => {
        if (event.code === 1011 && this.resume(ws)) {
          return;
        }
        this.failConnection(ws, "Realtime connection closed");
      },
      listenerOptions,
    );
    listen(
      ws,
      "error",
      () => {
        if (this.active && this.setupTimeout === null && this.resumptionHandle) {
          return;
        }
        this.failConnection(ws, "Realtime connection failed");
      },
      listenerOptions,
    );
  }

  private resume(ws: WebSocket): boolean {
    if (
      this.closed ||
      !this.active ||
      this.ws !== ws ||
      this.setupTimeout !== null ||
      !this.resumptionHandle
    ) {
      return false;
    }
    const handle = this.resumptionHandle;
    this.resumptionHandle = undefined;
    this.resumeRequested = false;
    this.socketListeners.abort();
    this.socketListeners = new AbortController();
    this.frames.stop();
    this.inputPump.stop();
    ws.close();
    try {
      this.openSocket(ws.url, handle);
      this.ctx.callbacks.onStatus?.("connecting");
    } catch (error) {
      this.failConnection(this.ws, formatUiError(error));
    }
    return true;
  }

  activate(): void {
    if (this.closed || this.active) {
      return;
    }
    this.active = true;
    try {
      this.ctx.callbacks.onStatus?.("listening");
      this.ctx.callbacks.onTalkEvent?.({ type: "session.ready" });
      if (this.ctx.callbacks.onInputLevel && this.input.stream && this.inputContext) {
        const inputMeter = new RealtimeTalkMediaStreamMeter(this.ctx.callbacks.onInputLevel);
        this.inputMeter = inputMeter;
        inputMeter.start(this.input.stream, this.inputContext);
      }
      this.startMicrophonePump();
      if (this.camera?.stream && !this.cameraPublished) {
        this.cameraPublished = true;
        this.ctx.callbacks.onVideoStream?.(this.camera.stream);
      }
      this.frames.start();
    } catch (error) {
      try {
        this.stop({ emitClosed: false });
      } catch {}
      throw error;
    }
  }

  stop(options?: RealtimeVoiceCloseOptions & { emitClosed?: boolean }): void {
    const emitClosed = !this.closed && this.active && options?.emitClosed !== false;
    const disposition = options?.disposition ?? "detach";
    this.closed = true;
    this.active = false;
    this.startup.resolve("cancelled");
    try {
      if (emitClosed) {
        this.ctx.callbacks.onTalkEvent?.({ type: "session.closed" });
      }
    } finally {
      this.socketListeners.abort();
      this.clearSetupTimeout();
      this.resumptionHandle = undefined;
      this.pendingMessages.length = 0;
      this.pendingTranscripts.user = { text: "", byteCount: 0 };
      this.pendingTranscripts.assistant = { text: "", byteCount: 0 };
      this.input.stop();
      this.toolOwner?.release(disposition);
      this.inputPump.stop();
      this.outputQueue.close();
      void this.inputContext?.close();
      this.inputContext = null;
      this.ws?.close();
      this.ws = null;
      this.camera?.release();
      const inputMeter = this.inputMeter;
      this.inputMeter = null;
      inputMeter?.stop();
    }
  }

  private clearSetupTimeout(): void {
    if (this.setupTimeout !== null) {
      globalThis.clearTimeout(this.setupTimeout);
      this.setupTimeout = null;
    }
  }

  private failConnection(ws: WebSocket | null, detail: string): void {
    if (this.closed || !ws || this.ws !== ws) {
      return;
    }
    if (!this.active) {
      this.startup.reject(new Error(detail));
      try {
        this.stop({ emitClosed: false });
      } catch {}
      return;
    }
    try {
      this.ctx.callbacks.onStatus?.("error", detail);
    } finally {
      this.stop();
    }
  }

  private startMicrophonePump(): void {
    if (this.closed || !this.input.stream || !this.inputContext) {
      return;
    }
    this.inputPump.start(this.input.stream, this.inputContext, (samples) => {
      if (this.ws?.readyState !== WebSocket.OPEN) {
        return;
      }
      const pcm = floatToPcm16(samples);
      this.send({
        realtimeInput: {
          audio: {
            data: bytesToBase64(pcm),
            mimeType: `audio/pcm;rate=${this.inputContext?.sampleRate ?? 16000}`,
          },
        },
      });
    });
  }

  private sendWhenReady(message: unknown): boolean {
    if (!this.closed && this.active && this.setupTimeout !== null) {
      this.pendingMessages.push(message);
      return true;
    }
    return this.send(message);
  }

  private send(message: unknown): boolean {
    if (!this.closed && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
      return true;
    }
    return false;
  }

  private handleMessage(ws: WebSocket, data: string | ArrayBuffer): void {
    if (this.closed || this.ws !== ws) {
      return;
    }
    let message: GoogleLiveMessage;
    try {
      message = JSON.parse(
        typeof data === "string" ? data : new TextDecoder().decode(data),
      ) as GoogleLiveMessage;
    } catch {
      return;
    }
    if (this.resumptionEnabled) {
      const update = message.sessionResumptionUpdate;
      if (update?.resumable === false) {
        this.resumptionHandle = undefined;
      } else if (update?.resumable && update.newHandle) {
        this.resumptionHandle = update.newHandle;
      }
    }
    if (message.setupComplete) {
      this.startup.resolve("ready");
      this.clearSetupTimeout();
      try {
        for (const pending of this.pendingMessages.splice(0)) {
          if (!this.send(pending)) {
            throw new Error("Google Live socket is not open");
          }
        }
        if (this.active) {
          this.ctx.callbacks.onStatus?.("listening");
          this.startMicrophonePump();
          this.frames.start();
        }
      } catch (error) {
        this.failConnection(ws, formatUiError(error));
      }
    }
    if (!this.active) {
      return;
    }
    this.resumeRequested ||= Boolean(message.goAway);
    if (this.resumeRequested && this.resume(ws)) {
      return;
    }
    const content = message.serverContent;
    if (content?.interrupted) {
      this.outputQueue.stop();
    }
    if (content?.inputTranscription && !this.appendTranscript("user", content.inputTranscription)) {
      return;
    }
    if (
      content?.outputTranscription &&
      !this.appendTranscript("assistant", content.outputTranscription)
    ) {
      return;
    }
    for (const part of content?.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) {
        this.playPcm16(part.inlineData.data);
        if (this.closed) {
          return;
        }
      }
    }
    if (content?.generationComplete || content?.interrupted || content?.turnComplete) {
      if (!this.flushTranscript("assistant")) {
        return;
      }
    }
    if (this.backgroundReasoning) {
      if (content?.interactionStatus === "IDLE") {
        this.ctx.callbacks.onStatus?.("listening");
      } else if (content?.interactionStatus === "IN_PROGRESS") {
        this.ctx.callbacks.onStatus?.("thinking");
      }
    }
    if (this.closed || !this.toolOwner) {
      return;
    }
    for (const call of message.toolCall?.functionCalls ?? []) {
      void this.toolOwner.handleCall(call).catch((error: unknown) => {
        this.reportToolResultSubmissionError(error);
      });
    }
    this.toolOwner.cancel(message.toolCallCancellation?.ids);
  }

  private appendTranscript(
    role: "user" | "assistant",
    transcript: { text?: string; finished?: boolean },
  ): boolean {
    const pending = this.pendingTranscripts[role];
    const completeInput = role === "user" && this.completeInputTranscripts;
    if (transcript.text) {
      pending.byteCount += utf8Encoder.encode(transcript.text).byteLength;
      if (pending.byteCount > GOOGLE_LIVE_MAX_TRANSCRIPT_BYTES) {
        this.failConnection(
          this.ws,
          "Google Live transcript exceeded the 256 KiB UTF-8 pending buffer limit",
        );
        return false;
      }
      pending.text += transcript.text;
      if (!completeInput && !this.emitTranscript(role, transcript.text, false)) {
        return false;
      }
    }
    return transcript.finished || completeInput ? this.flushTranscript(role) : !this.closed;
  }

  private flushTranscript(role: "user" | "assistant"): boolean {
    const text = this.pendingTranscripts[role].text.trim();
    this.pendingTranscripts[role] = { text: "", byteCount: 0 };
    return text ? this.emitTranscript(role, text, true) : !this.closed;
  }

  private emitTranscript(role: "user" | "assistant", text: string, final: boolean): boolean {
    this.ctx.callbacks.onTranscript?.({ role, text, final });
    if (this.closed) {
      return false;
    }
    if (
      role === "user" &&
      final &&
      this.toolOwner?.hasPendingConsult() &&
      shouldAutoControlRealtimeVoiceAgentText(text)
    ) {
      void steerRealtimeTalkActiveConsult({
        ctx: this.ctx,
        text,
        onControlResult: (result) => {
          if (shouldInterruptRealtimeTalkControlResponse(result)) {
            this.outputQueue.stop();
          }
        },
        speakControlResult: (message) => {
          this.outputQueue.stop();
          this.sendWhenReady(
            this.gemini31LiveModel
              ? { realtimeInput: { text: message } }
              : {
                  clientContent: {
                    turns: [{ role: "user", parts: [{ text: message }] }],
                    turnComplete: true,
                  },
                },
          );
        },
      });
    }
    return !this.closed;
  }

  private playPcm16(base64: string): void {
    if (this.closed) {
      return;
    }
    const result = this.outputQueue.play(base64);
    if (result !== "overflow") {
      return;
    }
    this.outputQueue.stop();
    this.ctx.callbacks.onStatus?.(
      "error",
      "Realtime Talk playback exceeded the browser audio buffer limit",
    );
    this.stop();
  }

  private sendToolResult(callId: string, name: string, result: unknown): void {
    const sent = this.sendWhenReady({
      toolResponse: {
        functionResponses: [
          {
            id: callId,
            name,
            ...(this.scheduleToolResponses ? { scheduling: "WHEN_IDLE" } : {}),
            response:
              result && typeof result === "object" && !Array.isArray(result)
                ? result
                : { output: result },
          },
        ],
      },
    });
    if (!sent) {
      throw new Error("Google Live socket is not open");
    }
  }

  private reportToolResultSubmissionError(error: unknown): void {
    if (this.closed) {
      return;
    }
    const message = formatUiError(error);
    this.ctx.callbacks.onStatus?.("error", message);
  }
}
