import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import {
  validateTalkSessionCancelOutputResult,
  type TalkCatalogResult,
} from "../../../../../packages/gateway-protocol/src/index.js";
import { GATEWAY_SERVER_CAPS } from "../../../../../packages/gateway-protocol/src/server-capabilities.js";
import type { RealtimeVoiceCloseOptions } from "../../../../../src/talk/provider-types.js";
import { t } from "../../../i18n/index.ts";
import { registerChatTalkRelayEnglish } from "../../../i18n/locales/en-chat-talk-relay.ts";
import { bytesToBase64 } from "../../../lib/bytes-base64.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { isGatewayCapabilityAdvertised } from "../../../lib/gateway-methods.ts";
import { RealtimeTalkAudioInputBudget } from "./audio-input-budget.ts";
import {
  floatToPcm16,
  measureRealtimeTalkAudioFrame,
  RealtimeTalkMediaStreamMeter,
  RealtimeTalkPcmInputPump,
  RealtimeTalkPcmOutputQueue,
} from "./audio.ts";
import type { DelayedToolResult, GatewayRelayEvent } from "./gateway-relay-types.ts";
import {
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME,
  submitRealtimeTalkAgentControl,
  submitRealtimeTalkConsult,
  type RealtimeTalkGatewayRelaySessionResult,
  type RealtimeTalkTransport,
  type RealtimeTalkTransportContext,
  type RealtimeTalkTransportStartResult,
} from "./shared.ts";

registerChatTalkRelayEnglish();

const BARGE_IN_RMS_THRESHOLD = 0.02;
const BARGE_IN_PEAK_THRESHOLD = 0.08;
const BARGE_IN_CONSECUTIVE_SPEECH_FRAMES = 2;
const AUDIO_APPEND_LIVENESS_TIMEOUT_MS = 30_000;
const RELAY_CLOSE_TIMEOUT_MS = 8_000;
const MAX_PENDING_ACTIVATION_EVENTS = 32;
const MAX_PENDING_ACTIVATION_EVENT_BYTES = 256 * 1024;

export class GatewayRelayRealtimeTalkTransport implements RealtimeTalkTransport {
  private readonly input = this.ctx.input;
  private inputContext: AudioContext | null = null;
  private inputMeter: RealtimeTalkMediaStreamMeter | null = null;
  private readonly inputPump = new RealtimeTalkPcmInputPump();
  private unsubscribe: (() => void) | null = null;
  private closed = false;
  private closeCompletion: Promise<void> = Promise.resolve();
  private audioAppendAbortController: AbortController | null = null;
  private pendingAudioAppends = 0;
  private audioAppendTimer: number | undefined;
  private readonly audioInputBudget = new RealtimeTalkAudioInputBudget((detail) =>
    this.ctx.callbacks.onInputNotice?.(detail),
  );
  private readonly outputQueue = new RealtimeTalkPcmOutputQueue();
  private readonly toolAbortControllers = new Map<string, AbortController>();
  private readonly completedToolCalls = new Set<string>();
  private readonly submittingToolCalls = new Set<string>();
  private readonly delayedToolResults = new Set<DelayedToolResult>();
  private readonly markAckTimers = new Set<number>();
  private cancelRequestedForPlayback = false;
  private activeOutputTurnId: string | null = null;
  private playbackOverflowed = false;
  private outputStops = 0;
  private markedBoundary = 0;
  private lostOutput = false;
  private pendingOutputCancellations = 0;
  private speechFramesDuringPlayback = 0;
  private supportsBargeIn = true;
  private lastRelayError: string | undefined;
  private activated = false;
  private pendingActivationEvents: GatewayRelayEvent[] = [];
  private pendingActivationEventBytes = 0;
  private startupError: Error | null = null;

  constructor(
    private readonly session: RealtimeTalkGatewayRelaySessionResult,
    private readonly ctx: RealtimeTalkTransportContext,
  ) {}

  async start(): Promise<RealtimeTalkTransportStartResult> {
    if (
      this.session.audio.inputEncoding !== "pcm16" ||
      this.session.audio.outputEncoding !== "pcm16"
    ) {
      throw new Error("Gateway-relay realtime Talk currently requires PCM16 audio");
    }
    this.closed = false;
    this.activated = false;
    this.pendingActivationEvents = [];
    this.pendingActivationEventBytes = 0;
    this.startupError = null;
    this.unsubscribe = this.ctx.client.addEventListener((evt) => {
      if (evt.event !== "talk.event") {
        return;
      }
      this.handleIncomingRelayEvent(evt.payload as GatewayRelayEvent);
    });
    const catalog = await this.ctx.client
      .request<TalkCatalogResult>(
        "talk.catalog",
        {
          sessionKey: this.ctx.sessionKey,
          provider: this.session.provider,
          ...(this.session.model ? { model: this.session.model } : {}),
        },
        { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
      )
      .catch(() => undefined);
    if (this.closed) {
      const startupError = this.currentStartupError();
      if (startupError) {
        throw startupError;
      }
      return "cancelled";
    }
    this.supportsBargeIn = catalog
      ? catalog.realtime.providers.find(
          (provider) =>
            provider.id === this.session.provider ||
            provider.aliases?.includes(this.session.provider),
        )?.supportsBargeIn !== false
      : false;
    const media = this.input.adopt((detail) => this.fail(detail));
    const startupError = this.currentStartupError();
    if (startupError) {
      this.input.stop();
      throw startupError;
    }
    if (this.closed) {
      return "cancelled";
    }
    this.inputContext = new AudioContext({ sampleRate: this.session.audio.inputSampleRateHz });
    this.outputQueue.open(this.session.audio.outputSampleRateHz);
    this.abortPendingAudioAppends();
    this.audioAppendAbortController = new AbortController();
    if (this.ctx.callbacks.onInputLevel) {
      this.inputMeter = new RealtimeTalkMediaStreamMeter(this.ctx.callbacks.onInputLevel);
      this.inputMeter.start(media, this.inputContext);
    }
    this.startMicrophonePump();
    return "ready";
  }

  activate(): void {
    if (this.startupError) {
      throw this.startupError;
    }
    if (this.closed || this.activated) {
      return;
    }
    this.activated = true;
    const events = this.pendingActivationEvents;
    this.pendingActivationEvents = [];
    this.pendingActivationEventBytes = 0;
    for (const event of events) {
      this.handleRelayEvent(event);
      if (this.closed) {
        return;
      }
    }
  }

  stop({ disposition = "detach" }: RealtimeVoiceCloseOptions = {}): Promise<void> {
    const wasClosed = this.closed;
    this.stopLocal();
    if (!wasClosed) {
      const hello = this.ctx.client.hello;
      this.closeCompletion = this.ctx.client
        .request(
          "talk.session.close",
          {
            sessionId: this.session.relaySessionId,
            disposition,
          },
          { timeoutMs: RELAY_CLOSE_TIMEOUT_MS },
        )
        .then(() => undefined);
      void this.closeCompletion.catch(() => {
        if (disposition === "detach" && this.ctx.client.hello === hello) {
          this.ctx.client.forceReconnect("Talk detach close failed");
        }
      });
    }
    return this.closeCompletion;
  }

  private stopLocal(): void {
    this.closed = true;
    this.input.stop();
    this.activated = false;
    this.pendingActivationEvents = [];
    this.pendingActivationEventBytes = 0;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.inputPump.stop();
    this.abortPendingAudioAppends();
    this.inputMeter?.stop();
    this.inputMeter = null;
    this.markAckTimers.forEach((timer) => window.clearTimeout(timer));
    this.markAckTimers.clear();
    this.discardDelayedToolResults();
    this.abortConsults();
    this.playbackOverflowed = false;
    this.activeOutputTurnId = null;
    this.stopOutput();
    void this.inputContext?.close();
    this.inputContext = null;
    this.outputQueue.close();
  }

  private startMicrophonePump(): void {
    if (!this.input.stream || !this.inputContext) {
      return;
    }
    this.inputPump.start(this.input.stream, this.inputContext, (samples) => {
      if (this.closed) {
        return;
      }
      if (this.supportsBargeIn && this.detectBargeInSpeech(samples)) {
        this.cancelOutput("barge-in");
      }
      const abortController = this.audioAppendAbortController;
      const frameMs = (samples.length / this.session.audio.inputSampleRateHz) * 1000;
      if (!abortController || abortController.signal.aborted || this.pendingOutputCancellations) {
        return;
      }
      if (!this.audioInputBudget.reserve(frameMs)) {
        return;
      }
      this.pendingAudioAppends += 1;
      if (this.pendingAudioAppends === 1) {
        this.resetAudioAppendTimer();
      }
      const pcm = floatToPcm16(samples);
      void this.ctx.client
        .request(
          "talk.session.appendAudio",
          {
            sessionId: this.session.relaySessionId,
            audioBase64: bytesToBase64(pcm),
            timestamp: Math.round((this.inputContext?.currentTime ?? 0) * 1000),
          },
          {
            signal: abortController.signal,
            timeoutMs: null,
          },
        )
        .then(() => {
          if (abortController.signal.aborted) {
            return;
          }
          this.pendingAudioAppends -= 1;
          this.resetAudioAppendTimer();
          this.audioInputBudget.settle(frameMs);
        })
        .catch((error: unknown) => this.fail(error));
    });
  }

  private resetAudioAppendTimer(): void {
    window.clearTimeout(this.audioAppendTimer);
    this.audioAppendTimer =
      !this.closed && this.pendingAudioAppends > 0
        ? window.setTimeout(
            () => this.fail(t("chat.composer.realtimeTalkRelayUnresponsive")),
            AUDIO_APPEND_LIVENESS_TIMEOUT_MS,
          )
        : undefined;
  }

  private abortPendingAudioAppends(): void {
    this.audioAppendAbortController?.abort();
    this.audioAppendAbortController = null;
    this.pendingAudioAppends = 0;
    this.resetAudioAppendTimer();
    this.audioInputBudget.reset();
  }

  private fail(error: unknown): void {
    if (this.closed) {
      return;
    }
    void this.stop({ disposition: "detach" });
    this.ctx.callbacks.onStatus?.("error", formatUiError(error));
  }

  private currentStartupError(): Error | null {
    return this.startupError;
  }

  private handleIncomingRelayEvent(event: GatewayRelayEvent): void {
    if (event.relaySessionId !== this.session.relaySessionId || this.closed) {
      return;
    }
    if (this.activated) {
      this.handleRelayEvent(event);
      return;
    }
    if (event.type === "error") {
      this.lastRelayError = event.message ? formatUiError(event.message) : "Realtime relay failed";
    }
    if (event.type === "close") {
      this.startupError = new Error(
        event.reason === "error"
          ? (this.lastRelayError ?? "Realtime relay closed before browser setup completed")
          : "Realtime relay closed before browser setup completed",
      );
      this.stopLocal();
      return;
    }
    const eventBytes = JSON.stringify(event).length * 2;
    if (
      this.pendingActivationEvents.length >= MAX_PENDING_ACTIVATION_EVENTS ||
      eventBytes > MAX_PENDING_ACTIVATION_EVENT_BYTES - this.pendingActivationEventBytes
    ) {
      this.startupError = new Error(
        "Realtime relay emitted too much data before browser setup completed",
      );
      void this.stop({ disposition: "detach" });
      return;
    }
    this.pendingActivationEvents.push(event);
    this.pendingActivationEventBytes += eventBytes;
  }

  private handleRelayEvent(event: GatewayRelayEvent): void {
    if (event.relaySessionId !== this.session.relaySessionId || this.closed) {
      return;
    }
    const closesRelay = event.type === "close";
    try {
      const lifecycleType = event.talkEvent?.type;
      if (lifecycleType === "session.ready") {
        this.ctx.callbacks.onTalkEvent?.({ type: lifecycleType });
      }
      switch (event.type) {
        case "ready":
          this.ctx.callbacks.onStatus?.("listening");
          return;
        case "audio":
          this.lostOutput ||= this.playbackOverflowed;
          if (event.audioBase64 && !this.playbackOverflowed) {
            const turnId = event.talkEvent?.turnId?.trim();
            if (!turnId) {
              this.fail(t("chat.composer.realtimeTalkMissingTurnIdentity"));
              return;
            }
            if (this.activeOutputTurnId !== turnId || !this.outputQueue.isPlaying) {
              this.speechFramesDuringPlayback = 0;
            }
            this.activeOutputTurnId = turnId;
            this.cancelRequestedForPlayback = false;
            this.playPcm16(event.audioBase64, event.outputAudioTargetMs);
          }
          return;
        case "clear":
          if (event.talkEvent?.turnId && event.talkEvent.turnId !== this.activeOutputTurnId) {
            return;
          }
          this.playbackOverflowed = false;
          this.stopOutput(this.pendingOutputCancellations === 0);
          this.lostOutput = false;
          this.activeOutputTurnId = null;
          if (event.talkEvent?.type === "turn.cancelled") {
            this.abortConsults();
          }
          return;
        case "mark":
          if (event.markName) {
            const discarded = this.lostOutput;
            this.lostOutput = false;
            this.markedBoundary = this.outputQueue.playbackBoundary;
            this.scheduleMarkAck(event.markName, this.markedBoundary, discarded);
          }
          return;
        case "transcript":
          if (event.role && event.text) {
            this.ctx.callbacks.onTranscript?.({
              role: event.role,
              text: event.text,
              final: event.final ?? false,
              ...(event.textMode ? { textMode: event.textMode } : {}),
              ...(event.transcriptId ? { transcriptId: event.transcriptId } : {}),
            });
          }
          return;
        case "toolCall":
          void this.handleToolCall(event).catch((error: unknown) => {
            this.fail(error);
          });
          return;
        case "toolCallCancelled":
          this.completeToolCall(event.callId, true);
          return;
        case "toolResult": {
          const talkEvent = event.talkEvent;
          if (
            talkEvent?.type !== "tool.progress" &&
            !(talkEvent?.type === "tool.result" && talkEvent.final === false)
          ) {
            this.completeToolCall(event.callId);
          }
          return;
        }
        case "error":
          this.lastRelayError = event.message
            ? formatUiError(event.message)
            : "Realtime relay failed";
          this.ctx.callbacks.onStatus?.("error", this.lastRelayError);
          return;
        case "close":
          this.stopLocal();
          try {
            this.ctx.callbacks.onStatus?.(
              event.reason === "error" ? "error" : "idle",
              event.reason === "error"
                ? (this.lastRelayError ?? "Realtime relay closed")
                : undefined,
            );
          } finally {
            this.ctx.callbacks.onTalkEvent?.({
              type: "session.closed",
              ...(event.reason === "error" ? {} : { outcome: "completed" }),
            });
          }
        default:
      }
    } catch (error) {
      if (!closesRelay) {
        this.fail(error);
      }
      throw error;
    } finally {
      if (closesRelay && !this.closed) {
        this.stopLocal();
      }
    }
  }

  private playPcm16(base64: string, outputAudioTargetMs?: number): void {
    const result = this.outputQueue.play(base64, outputAudioTargetMs);
    if (result === "overflow") {
      this.playbackOverflowed = true;
      this.lostOutput = true;
      this.cancelOutput("playback-overflow", false);
    }
  }

  private stopOutput(releaseDelayedToolResults = true): void {
    if (this.outputQueue.playbackDelayMs > 0) {
      this.outputStops += 1;
      this.lostOutput ||= this.outputQueue.playbackBoundary > this.markedBoundary;
    }
    this.markedBoundary = 0;
    this.outputQueue.stop();
    this.speechFramesDuringPlayback = 0;
    if (releaseDelayedToolResults) {
      this.rescheduleDelayedToolResults();
    }
  }

  private scheduleMarkAck(
    markName: string,
    boundary: number,
    discarded: boolean,
    outputStops = this.outputStops,
  ): void {
    // A mark acknowledges preceding audio. Subsequent frames can arrive indefinitely.
    const delayMs = this.outputQueue.remainingDelayMs(boundary);
    if (delayMs > 0) {
      const timer = window.setTimeout(() => {
        this.markAckTimers.delete(timer);
        this.scheduleMarkAck(markName, boundary, discarded, outputStops);
      }, delayMs);
      this.markAckTimers.add(timer);
      return;
    }
    if (this.closed) {
      return;
    }
    void this.ctx.client
      .request("talk.session.acknowledgeMark", {
        sessionId: this.session.relaySessionId,
        markName,
        ...(isGatewayCapabilityAdvertised(this.ctx.client, GATEWAY_SERVER_CAPS.TALK_MARK_DISCARDED)
          ? { discarded: discarded || outputStops !== this.outputStops }
          : {}),
      })
      .catch((error: unknown) => this.fail(error));
  }

  private async handleToolCall(event: Extract<GatewayRelayEvent, { type?: "toolCall" }>) {
    const callId = event.callId?.trim();
    const name = event.name?.trim();
    if (!callId || !name) {
      return;
    }
    if (
      name !== REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME &&
      name !== REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
    ) {
      await this.submitToolResult(callId, {
        error: `Tool "${name}" not available in browser Talk`,
      });
      return;
    }
    const abortController = new AbortController();
    this.toolAbortControllers.set(callId, abortController);
    try {
      if (name === REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME) {
        await submitRealtimeTalkAgentControl({
          ctx: this.ctx,
          callId,
          args: event.args ?? {},
          sessionId: this.session.relaySessionId,
          signal: abortController.signal,
          submit: (toolCallId, result) => this.submitToolResult(toolCallId, result),
        });
        return;
      }
      if (event.forced) {
        await this.submitToolResult(
          callId,
          {
            status: "working",
            tool: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
            message:
              "Tell the person briefly that you are checking, then wait for the final OpenClaw result before answering with the actual result.",
          },
          true,
        );
        if (this.completedToolCalls.has(callId)) {
          return;
        }
        if (abortController.signal.aborted) {
          await this.submitToolResult(callId, { status: "cancelled" });
          return;
        }
      }
      await submitRealtimeTalkConsult({
        ctx: this.ctx,
        callId,
        args: event.args ?? {},
        relaySessionId: this.session.relaySessionId,
        signal: abortController.signal,
        submit: (toolCallId, result) => this.submitToolResult(toolCallId, result),
      });
    } finally {
      if (this.toolAbortControllers.get(callId) === abortController) {
        this.toolAbortControllers.delete(callId);
      }
    }
  }

  private async submitToolResult(
    callId: string,
    result: unknown,
    willContinue = false,
  ): Promise<void> {
    if (this.completedToolCalls.has(callId)) {
      return;
    }
    if (
      !this.closed &&
      !willContinue &&
      (this.pendingOutputCancellations > 0 || this.outputQueue.playbackDelayMs > 0)
    ) {
      const pending = { callId, result };
      this.delayedToolResults.add(pending);
      this.rescheduleDelayedToolResult(pending);
      return;
    }
    await this.sendToolResultNow(callId, result, willContinue);
  }

  private async sendToolResultNow(
    callId: string,
    result: unknown,
    willContinue = false,
  ): Promise<void> {
    if (this.closed || this.completedToolCalls.has(callId)) {
      return;
    }
    this.submittingToolCalls.add(callId);
    try {
      await this.ctx.client.request("talk.session.submitToolResult", {
        sessionId: this.session.relaySessionId,
        callId,
        result,
        ...(willContinue ? { options: { willContinue: true } } : {}),
      });
    } finally {
      this.submittingToolCalls.delete(callId);
    }
  }

  private rescheduleDelayedToolResult(pending: DelayedToolResult): void {
    if (this.closed) {
      this.discardDelayedToolResult(pending);
      return;
    }
    if (this.pendingOutputCancellations > 0) {
      return;
    }
    if (pending.timer !== undefined) {
      window.clearTimeout(pending.timer);
      pending.timer = undefined;
    }
    pending.playbackBoundary ??= this.outputQueue.playbackBoundary;
    const playbackDelayMs = this.outputQueue.remainingDelayMs(pending.playbackBoundary);
    if (playbackDelayMs > 0) {
      pending.timer = window.setTimeout(() => {
        pending.timer = undefined;
        this.rescheduleDelayedToolResult(pending);
      }, playbackDelayMs);
      return;
    }
    this.discardDelayedToolResult(pending);
    void this.sendToolResultNow(pending.callId, pending.result).catch((error: unknown) => {
      this.fail(error);
    });
  }

  private rescheduleDelayedToolResults(): void {
    for (const pending of this.delayedToolResults) {
      this.rescheduleDelayedToolResult(pending);
    }
  }

  private pauseDelayedToolResults(): void {
    for (const pending of this.delayedToolResults) {
      // Cancellation replaces the output turn; capture the new turn after the last ack.
      pending.playbackBoundary = undefined;
      if (pending.timer !== undefined) {
        window.clearTimeout(pending.timer);
        pending.timer = undefined;
      }
    }
  }

  private discardDelayedToolResults(): void {
    for (const pending of this.delayedToolResults) {
      this.discardDelayedToolResult(pending);
    }
  }

  private discardDelayedToolResult(pending: DelayedToolResult): void {
    if (pending.timer !== undefined) {
      window.clearTimeout(pending.timer);
      pending.timer = undefined;
    }
    this.delayedToolResults.delete(pending);
  }

  private completeToolCall(callIdRaw: string | undefined, cancelled = false): void {
    const callId = callIdRaw?.trim();
    if (!callId) {
      return;
    }
    this.completedToolCalls.add(callId);
    if (!cancelled && this.submittingToolCalls.has(callId)) {
      return;
    }
    this.toolAbortControllers.get(callId)?.abort();
    this.toolAbortControllers.delete(callId);
    if (!cancelled) {
      return;
    }
    for (const pending of this.delayedToolResults) {
      if (pending.callId === callId) {
        this.discardDelayedToolResult(pending);
      }
    }
  }

  private cancelOutput(reason: string, requirePlayback = true): void {
    if ((requirePlayback && !this.outputQueue.isPlaying) || this.cancelRequestedForPlayback) {
      return;
    }
    const turnId = this.activeOutputTurnId;
    if (!turnId) {
      this.fail(t("chat.composer.realtimeTalkMissingTurnIdentity"));
      return;
    }
    this.cancelRequestedForPlayback = true;
    this.pendingOutputCancellations += 1;
    this.pauseDelayedToolResults();
    this.stopOutput(false);
    void this.ctx.client
      .request("talk.session.cancelOutput", {
        sessionId: this.session.relaySessionId,
        reason,
        turnId,
      })
      .then((result) => {
        if (!validateTalkSessionCancelOutputResult(result)) {
          throw new Error(t("chat.composer.realtimeTalkCancellationRejected"));
        }
        const waitsForClear = result.status === undefined || result.status === "applied";
        if (waitsForClear && result.turnId !== undefined && result.turnId !== turnId) {
          throw new Error(t("chat.composer.realtimeTalkCancellationRejected"));
        }
        this.pendingOutputCancellations -= 1;
        if (this.pendingOutputCancellations === 0) {
          this.rescheduleDelayedToolResults();
        }
      })
      .catch((error: unknown) => {
        this.pendingOutputCancellations -= 1;
        this.fail(error);
      });
  }

  private abortConsults(): void {
    for (const controller of this.toolAbortControllers.values()) {
      controller.abort();
    }
    this.toolAbortControllers.clear();
  }

  private detectBargeInSpeech(samples: Float32Array): boolean {
    if (!this.outputQueue.isPlaying || this.cancelRequestedForPlayback) {
      this.speechFramesDuringPlayback = 0;
      return false;
    }
    const frame = measureRealtimeTalkAudioFrame(samples);
    if (frame.rms >= BARGE_IN_RMS_THRESHOLD && frame.peak >= BARGE_IN_PEAK_THRESHOLD) {
      this.speechFramesDuringPlayback += 1;
    } else {
      this.speechFramesDuringPlayback = 0;
    }
    return this.speechFramesDuringPlayback >= BARGE_IN_CONSECUTIVE_SPEECH_FRAMES;
  }
}
