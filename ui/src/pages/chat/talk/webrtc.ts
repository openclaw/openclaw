import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { REALTIME_VOICE_DESCRIBE_VIEW_TOOL_NAME } from "../../../../../src/talk/describe-view-tool.js";
import type { RealtimeVoiceCloseOptions } from "../../../../../src/talk/provider-types.js";
import { VOICE_TRANSCRIPT_QUEUE_POLICY } from "../../../../../src/talk/voice-transcript.js";
import { formatUiError } from "../../../lib/format-error.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { RealtimeTalkMediaStreamMeter } from "./audio.ts";
import { RealtimeTalkCameraOwner } from "./camera-owner.ts";
import {
  type RealtimeTalkWebRtcSdpSessionResult,
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME,
  steerRealtimeTalkActiveConsult,
  shouldAutoControlRealtimeVoiceAgentText,
  shouldInterruptRealtimeTalkControlResponse,
  subscribeTalkGatewayEvent,
  submitRealtimeTalkAgentControl,
  submitRealtimeTalkConsult,
  type RealtimeTalkConsultDelivery,
  type RealtimeTalkTranscript,
  type RealtimeTalkTransport,
  type RealtimeTalkTransportContext,
  type RealtimeTalkTransportStartResult,
} from "./shared.ts";
import { captureRealtimeTalkVideoFrame } from "./video.ts";
import {
  RealtimeTalkWebRtcOfferExchange,
  realtimeTalkCompletedToolCalls,
  realtimeTalkTranscriptItem,
  RealtimeTalkResponseOutcomeOwner,
  realtimeTalkDataChannelMaxMessageSize,
  realtimeTalkImageEvent,
  type RealtimeServerEvent,
  type RealtimeTalkCompletedToolCall,
} from "./webrtc-support.ts";

const MAX_REALTIME_TOOL_ARGUMENT_BYTES = 256_000;
const MAX_COMPLETED_TOOL_CALL_IDS = 1_024;
const MAX_DELEGATION_DELIVERIES = 1_024;
const utf8Encoder = new TextEncoder();

type DelegationDelivery = RealtimeTalkConsultDelivery | "awaiting" | null;

export class WebRtcSdpRealtimeTalkTransport implements RealtimeTalkTransport {
  private peer: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private readonly input = this.ctx.input;
  private audio: HTMLAudioElement | null = null;
  private inputMeter: RealtimeTalkMediaStreamMeter | null = null;
  private closed = false;
  private responseState: "idle" | "requested" | "active" = "idle";
  private responseCreatePending = false;
  private readonly delegationDeliveries = new Map<string, DelegationDelivery>();
  private stopDelegationEvents?: () => void;
  private pendingDelegationDeliveryId?: string;
  private publicDelivery?: RealtimeTalkConsultDelivery;
  private readonly publicSpeakers = new Set<"user" | "assistant">();
  private assistantTurn?: { id: string | undefined; delegationId?: string; streamed?: string };
  private readonly responseOutcomes = new RealtimeTalkResponseOutcomeOwner(
    MAX_COMPLETED_TOOL_CALL_IDS,
  );
  private readonly completedToolCallIds = new Set<string>();
  private readonly offerExchange = new RealtimeTalkWebRtcOfferExchange();
  private readonly camera: RealtimeTalkCameraOwner;
  private readonly consultAbortControllers = new Set<AbortController>();
  private readonly consultDetachController = new AbortController();
  private readonly controlAbortController = new AbortController();
  private starting = false;
  private startupError: Error | null = null;

  constructor(
    private readonly session: RealtimeTalkWebRtcSdpSessionResult,
    private readonly ctx: RealtimeTalkTransportContext,
  ) {
    this.camera = new RealtimeTalkCameraOwner({
      getDeviceId: () => this.ctx.videoDeviceId,
      setDeviceId: (deviceId) => (this.ctx.videoDeviceId = deviceId),
      isClosed: () => this.closed,
      onStream: (stream) => this.ctx.callbacks.onVideoStream?.(stream),
    });
  }

  async start(): Promise<RealtimeTalkTransportStartResult> {
    if (typeof RTCPeerConnection === "undefined") {
      throw new Error("Realtime Talk requires browser WebRTC and microphone access");
    }
    this.closed = false;
    this.starting = true;
    this.startupError = null;
    if (
      this.ctx.voiceSessionId &&
      this.session.provider === "openai" &&
      this.session.model?.toLowerCase().startsWith("gpt-live-")
    ) {
      this.stopDelegationEvents = subscribeTalkGatewayEvent(
        this.ctx.client,
        "talk.event",
        (payload) => this.handleDelegationEvent(payload),
      );
    }
    const peer = new RTCPeerConnection();
    this.peer = peer;
    this.audio = document.createElement("audio");
    this.audio.autoplay = true;
    this.audio.muted = false;
    this.audio.setAttribute("playsinline", "");
    this.audio.style.display = "none";
    document.body.append(this.audio);
    const listenerOptions = { signal: this.controlAbortController.signal };
    const onTrack = (event: RTCTrackEvent) => {
      const stream = event.streams[0];
      if (this.audio && stream) {
        this.audio.srcObject = stream;
        const audio = this.audio;
        const play = (reportError: boolean) => {
          if (this.audio !== audio || this.closed) {
            return;
          }
          void audio.play().catch((error: unknown) => {
            if (reportError && this.audio === audio && !this.closed) {
              this.ctx.callbacks.onStatus?.(
                "error",
                `Realtime audio playback failed: ${formatUiError(error)}`,
              );
            }
          });
        };
        play(!event.track.muted);
        listen(event.track, "unmute", () => play(true), {
          once: true,
          ...listenerOptions,
        });
      }
    };
    listen(peer, "track", onTrack, listenerOptions);
    const media = this.input.adopt((detail) => this.failConnection(detail));
    if (this.ctx.callbacks.onInputLevel) {
      this.inputMeter = new RealtimeTalkMediaStreamMeter(this.ctx.callbacks.onInputLevel);
      this.inputMeter.start(media);
    }
    if (!this.isCurrentPeer(peer)) {
      return this.cancelledStart();
    }
    for (const track of media.getAudioTracks()) {
      peer.addTrack(track, media);
    }
    const channel = peer.createDataChannel("oai-events");
    if (!this.isCurrentPeer(peer)) {
      channel.close();
      return this.cancelledStart();
    }
    this.channel = channel;
    listen(
      channel,
      "open",
      () => {
        this.ctx.callbacks.onStatus?.("listening");
        if (!this.closed) {
          this.ctx.callbacks.onTalkEvent?.({ type: "session.ready" });
        }
      },
      listenerOptions,
    );
    listen(channel, "message", (event) => this.handleRealtimeEvent(event.data), listenerOptions);
    const onConnectionStateChange = () => {
      if (this.closed) {
        return;
      }
      if (this.peer?.connectionState === "failed" || this.peer?.connectionState === "closed") {
        this.failConnection("Realtime connection closed");
      }
    };
    listen(peer, "connectionstatechange", onConnectionStateChange, listenerOptions);

    try {
      const offer = await peer.createOffer();
      if (!this.isCurrentPeer(peer)) {
        return this.cancelledStart();
      }
      await peer.setLocalDescription(offer);
      if (!this.isCurrentPeer(peer)) {
        return this.cancelledStart();
      }
      const answerSdp = await this.offerExchange.readAnswer({
        session: this.session,
        offer,
        gatewayUrl: this.ctx.client.gatewayUrl,
        isCurrent: () => this.isCurrentPeer(peer),
      });
      if (answerSdp === undefined || !this.isCurrentPeer(peer)) {
        return this.cancelledStart();
      }
      await peer.setRemoteDescription({ type: "answer", sdp: answerSdp });
      if (!this.isCurrentPeer(peer)) {
        return this.cancelledStart();
      }
    } catch (error) {
      if (!this.isCurrentPeer(peer)) {
        return this.cancelledStart();
      }
      throw error;
    }
    this.starting = false;
    return "ready";
  }

  setVideoEnabled(enabled: boolean): Promise<void> {
    return this.camera.setEnabled(enabled);
  }

  switchCamera(videoDeviceId: string | undefined): Promise<void> {
    return this.camera.switchDevice(videoDeviceId);
  }

  private isCurrentPeer(peer: RTCPeerConnection): boolean {
    return !this.closed && this.peer === peer;
  }

  private cancelledStart(): RealtimeTalkTransportStartResult {
    if (this.startupError) {
      throw this.startupError;
    }
    return "cancelled";
  }

  stop(options?: RealtimeVoiceCloseOptions & { emitClosed?: boolean }): void {
    const emitClosed = !this.closed && options?.emitClosed !== false;
    const disposition = options?.disposition ?? "detach";
    this.closed = true;
    try {
      if (emitClosed) {
        this.ctx.callbacks.onTalkEvent?.({ type: "session.closed" });
      }
    } finally {
      this.starting = false;
      this.controlAbortController.abort();
      this.input.stop();
      this.offerExchange.abort();
      this.channel?.close();
      this.channel = null;
      this.peer?.close();
      this.peer = null;
      this.camera.release();
      this.inputMeter?.stop();
      this.inputMeter = null;
      this.audio?.remove();
      this.audio = null;
      if (disposition === "abort") {
        for (const controller of this.consultAbortControllers) {
          controller.abort();
        }
      } else {
        this.consultDetachController.abort();
      }
      this.consultAbortControllers.clear();
      this.completedToolCallIds.clear();
      this.responseOutcomes.reset();
      this.responseState = "idle";
      this.responseCreatePending = false;
      this.stopDelegationEvents?.();
      this.stopDelegationEvents = undefined;
      this.delegationDeliveries.clear();
      this.publicDelivery = undefined;
      this.publicSpeakers.clear();
      this.pendingDelegationDeliveryId = undefined;
      this.assistantTurn = undefined;
    }
  }

  private failConnection(detail: string): void {
    if (this.closed) {
      return;
    }
    const wasStarting = this.starting;
    try {
      if (!wasStarting) {
        this.ctx.callbacks.onStatus?.("error", detail);
      } else {
        this.startupError = new Error(detail);
      }
    } finally {
      this.stop({ emitClosed: !wasStarting });
    }
  }

  private send(event: unknown): void {
    if (this.channel?.readyState === "open") {
      this.channel.send(JSON.stringify(event));
    }
  }

  // Public Live has only deltas. The sideband writes the transcript, so end
  // the visible caption here without issuing a second transcript write.
  private finishPublicSpeech(): void {
    this.publicDelivery = undefined;
    for (const role of this.publicSpeakers) {
      this.publicSpeakers.delete(role);
      this.ctx.callbacks.onTranscript?.({ role, text: "", final: true, textMode: "snapshot" });
      if (this.closed) {
        return;
      }
    }
  }

  private handleRealtimeEvent(data: unknown): void {
    if (this.closed) {
      return;
    }
    let event: RealtimeServerEvent;
    try {
      event = JSON.parse(String(data)) as RealtimeServerEvent;
    } catch {
      return;
    }
    const transcriptItem = realtimeTalkTranscriptItem(event);
    if (transcriptItem) {
      this.ctx.callbacks.onTranscriptItem?.(transcriptItem);
      if (this.closed) {
        return;
      }
    }
    switch (event.type) {
      case "session.delegation.created":
        if (this.publicDelivery) {
          this.finishPublicSpeech();
        }
        return;
      case "session.input_transcript.delta":
      case "session.output_transcript.delta": {
        if (typeof event.delta !== "string" || !event.delta) {
          return;
        }
        const role = event.type === "session.input_transcript.delta" ? "user" : "assistant";
        if (role === "user" && this.publicDelivery) {
          this.finishPublicSpeech();
          if (this.closed) {
            return;
          }
        }
        this.publicSpeakers.add(role);
        this.ctx.callbacks.onTranscript?.({
          role,
          text: event.delta,
          final: false,
          textMode: "verbatim",
          ...(this.publicDelivery ? { consultDelivery: this.publicDelivery } : {}),
        });
        return;
      }
      case "session.closed":
        if (event.reason === "content" || event.reason === "connection_lost") {
          this.failConnection("Realtime connection closed");
          return;
        }
        try {
          this.stop({ emitClosed: false });
          this.ctx.callbacks.onStatus?.("idle");
        } finally {
          this.ctx.callbacks.onTalkEvent?.({ type: "session.closed", outcome: "completed" });
        }
        return;
      case "input_transcript.added":
      case "output_transcript.added":
        this.emitTranscript(
          event.type === "input_transcript.added" ? "user" : "assistant",
          event.item?.text,
          false,
          event.item?.id,
          "verbatim",
        );
        return;
      case "delegation.context.appended": {
        const id = event.delegation_item_id;
        // Keep malformed provider IDs out of the transcript write.
        if (
          typeof id !== "string" ||
          !id ||
          id.length > 512 ||
          this.assistantTurn?.delegationId === id
        ) {
          return;
        }
        const previous = this.delegationDeliveries.get(id);
        if (previous !== null && previous !== "awaiting") {
          this.discardPendingDelegationDelivery(id);
          this.pendingDelegationDeliveryId = id;
        }
        return;
      }
      case "turn.created":
        if (event.turn?.role === "assistant" && event.turn.id) {
          if (this.assistantTurn?.id && this.assistantTurn.id !== event.turn.id) {
            if (this.assistantTurn.delegationId) {
              this.setDelegationDelivery(this.assistantTurn.delegationId, null);
            }
            this.assistantTurn = undefined;
          }
          this.observeAssistantTurn(event.turn.id);
        } else if (event.turn?.role === "user") {
          this.discardPendingDelegationDelivery();
          const active = this.assistantTurn;
          if (active?.delegationId && !active.id) {
            // No turn ID remains to distinguish later speech after a barge-in.
            this.setDelegationDelivery(active.delegationId, null);
            this.assistantTurn = undefined;
            this.ctx.callbacks.onTranscript?.({
              role: "assistant",
              text: "",
              final: true,
              textMode: "snapshot",
            });
          }
        }
        return;
      case "turn.done": {
        const role = event.turn?.role;
        if (role === "user" || role === "assistant") {
          const turnId =
            event.turn?.id ?? (role === "assistant" ? this.assistantTurn?.id : undefined);
          const active = role === "assistant" ? this.assistantTurn : undefined;
          // A matching turn can finish without a transcript. Close its live
          // caption just as for an explicit empty snapshot.
          const text = event.turn?.transcript ?? (active ? "" : undefined);
          // An empty completion cannot start the pending readback. A known
          // turn can still end without words when the listener interrupts.
          if (
            role === "assistant" &&
            !active &&
            this.pendingDelegationDeliveryId &&
            (typeof text !== "string" || !text.trim())
          ) {
            return;
          }
          // Before turn.created, a named final needs matching speech to claim
          // the readback. An empty final settles it only once the ID is known.
          const unrelated = active?.id
            ? turnId !== active.id
            : active?.streamed !== undefined &&
              turnId &&
              (typeof text !== "string" ||
                !text.trim() ||
                !text.trimStart().startsWith(active.streamed.trimStart().slice(0, 256).trimEnd()));
          if (unrelated) {
            // A late final belongs to its own history entry. It must not end
            // the current readback or switch the call back to listening.
            if (typeof text === "string" && text.trim()) {
              this.ctx.callbacks.onTranscript?.({
                role,
                text,
                final: true,
                textMode: "standalone",
              });
            }
            return;
          }
          // For a known turn, an omitted or blank final still needs to
          // persist the words already heard before the browser closes.
          const completed =
            active?.id && active.streamed && typeof text === "string" && !text.trim()
              ? active.streamed
              : text;
          this.emitTranscript(role, completed, true, turnId, "snapshot");
          if (this.closed) {
            return;
          }
          if (role === "assistant") {
            if (this.assistantTurn && this.assistantTurn.id === turnId) {
              if (this.assistantTurn.delegationId) {
                const id = this.assistantTurn.delegationId;
                this.setDelegationDelivery(
                  id,
                  this.delegationDeliveries.has(id) ? null : "awaiting",
                );
              }
              this.assistantTurn = undefined;
            }
            this.ctx.callbacks.onStatus?.("listening");
          }
        }
        return;
      }
      case "conversation.item.input_audio_transcription.completed":
        if (typeof event.transcript === "string") {
          if (!this.emitTranscript("user", event.transcript, true, event.item_id)) {
            return;
          }
          if (
            this.consultAbortControllers.size > 0 &&
            shouldAutoControlRealtimeVoiceAgentText(event.transcript)
          ) {
            void steerRealtimeTalkActiveConsult({
              ctx: this.ctx,
              text: event.transcript,
              onControlResult: (result) => {
                if (
                  this.responseState === "active" &&
                  shouldInterruptRealtimeTalkControlResponse(result)
                ) {
                  this.send({ type: "response.cancel" });
                }
              },
              speakControlResult: (message) => {
                if (this.responseState === "active") {
                  this.send({ type: "response.cancel" });
                }
                this.send({
                  type: "conversation.item.create",
                  item: {
                    type: "message",
                    role: "user",
                    content: [{ type: "input_text", text: message }],
                  },
                });
                this.requestResponseCreate();
              },
            });
          }
        }
        return;
      case "conversation.output_transcript.delta":
      case "response.output_text.delta":
      case "response.audio_transcript.delta":
      case "response.output_audio_transcript.delta":
        this.emitTranscript("assistant", event.delta, false, event.item_id);
        return;
      case "response.output_text.done":
      case "response.audio_transcript.done":
      case "response.output_audio_transcript.done":
        this.emitTranscript("assistant", event.transcript ?? event.text, true, event.item_id);
        break;
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done":
        break;
      case "input_audio_buffer.speech_started":
        this.ctx.callbacks.onStatus?.("listening", "Speech detected");
        return;
      case "input_audio_buffer.speech_stopped":
        this.ctx.callbacks.onStatus?.("thinking", "Processing speech");
        return;
      case "response.created":
        this.responseState = "active";
        this.responseOutcomes.start(event.response?.id);
        this.ctx.callbacks.onStatus?.("thinking", "Generating response");
        return;
      case "response.cancelled":
      case "response.done": {
        const terminal = this.responseOutcomes.finish(event);
        if (!terminal) {
          return;
        }
        const { outcome } = terminal;
        try {
          if (outcome.status === "completed") {
            this.handleCompletedResponse(event);
            if (this.closed) {
              return;
            }
          }
          if (outcome.status === "failed" || outcome.status === "incomplete") {
            this.ctx.callbacks.onStatus?.("error", outcome.message);
          } else {
            this.ctx.callbacks.onStatus?.(
              "listening",
              outcome.status === "cancelled" ? "Response cancelled" : undefined,
            );
          }
        } finally {
          if (terminal.overflow) {
            this.failConnection("Realtime response session limit exceeded");
          }
          this.responseState = "idle";
          if (this.responseCreatePending) {
            this.responseCreatePending = false;
            this.requestResponseCreate();
          }
        }
        return;
      }
      case "error":
      case "conversation.item.input_audio_transcription.failed":
        if (event.type === "error" && this.responseState === "requested") {
          this.responseState = "idle";
        }
        this.ctx.callbacks.onStatus?.("error", this.extractErrorDetail(event.error));

      default:
    }
  }

  private emitTranscript(
    role: "user" | "assistant",
    text: string | undefined,
    final: boolean,
    itemId?: string,
    textMode?: RealtimeTalkTranscript["textMode"],
  ): boolean {
    let entry: RealtimeTalkTranscript;
    if (textMode) {
      if (
        typeof text !== "string" ||
        (!text && !(final && role === "assistant" && textMode === "snapshot"))
      ) {
        return false;
      }
      entry = { role, text, final, textMode };
    } else {
      if (typeof text !== "string") {
        return false;
      }
      entry = { role, text, final, itemId };
    }
    if (role === "assistant") {
      if (textMode) {
        this.observeAssistantTurn(final ? itemId : undefined);
        const active = this.assistantTurn;
        if (!final && active?.delegationId) {
          active.streamed = truncateUtf16Safe(
            (active.streamed ?? "") + text,
            VOICE_TRANSCRIPT_QUEUE_POLICY.maxEntryChars,
          );
        }
      }
      const delegationId =
        !final || itemId === this.assistantTurn?.id ? this.assistantTurn?.delegationId : undefined;
      const delivery = delegationId ? this.delegationDeliveries.get(delegationId) : undefined;
      if (final && delegationId) {
        entry.delegationItemId = delegationId;
      }
      if (delivery && delivery !== "awaiting") {
        entry.consultDelivery = delivery;
      }
    }
    this.ctx.callbacks.onTranscript?.(entry);
    return !this.closed;
  }

  private handleDelegationEvent(payload: unknown): void {
    if (this.closed || !isRecord(payload) || payload.voiceSessionId !== this.ctx.voiceSessionId) {
      return;
    }
    const event = asOptionalRecord(payload.talkEvent);
    const tool = asOptionalRecord(event?.payload);
    if (
      !event ||
      event.sessionId !== payload.voiceSessionId ||
      tool?.name !== REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
    ) {
      return;
    }
    if (event.type === "tool.call" && typeof tool.runId === "string" && tool.runId) {
      this.ctx.callbacks.onTalkEvent?.({ type: "tool.call", name: tool.name, runId: tool.runId });
      return;
    }
    const { runId, messageId } = asOptionalRecord(tool.result) ?? {};
    if (
      event.type !== "tool.result" ||
      event.final !== true ||
      typeof runId !== "string" ||
      !runId
    ) {
      return;
    }
    if (
      typeof event.itemId === "string" &&
      event.itemId &&
      typeof messageId === "string" &&
      messageId
    ) {
      const previous = this.delegationDeliveries.get(event.itemId);
      if (previous === "awaiting") {
        this.setDelegationDelivery(event.itemId, null);
        this.ctx.callbacks.onTranscriptDelivery?.(event.itemId, { runId, messageId });
      } else if (previous === undefined) {
        // The public API has no delegation.context.appended event. Only
        // session.output_transcript.delta uses this verified delivery directly.
        this.finishPublicSpeech();
        if (this.closed) {
          return;
        }
        this.publicDelivery = { runId, messageId };
        this.setDelegationDelivery(event.itemId, this.publicDelivery);
      }
      // An interrupted item still ends placement for its admitted run.
    } else if (event.turnId !== runId || event.itemId !== undefined || messageId !== undefined) {
      return;
    }
    this.ctx.callbacks.onTalkEvent?.({ type: "tool.result", name: tool.name, runId });
  }

  private observeAssistantTurn(id: string | undefined): void {
    // Speech can start before turn.created, or arrive as a single turn.done.
    // A delegation appended mid-speech belongs to the next turn.
    if (this.assistantTurn) {
      this.assistantTurn.id ??= id;
      return;
    }
    this.assistantTurn = { id, delegationId: this.pendingDelegationDeliveryId };
    this.pendingDelegationDeliveryId = undefined;
  }

  private discardPendingDelegationDelivery(nextId?: string): void {
    const pending = this.pendingDelegationDeliveryId;
    if (pending && pending !== nextId) {
      this.setDelegationDelivery(pending, null);
      this.pendingDelegationDeliveryId = undefined;
    }
  }

  private setDelegationDelivery(delegationId: string, delivery: DelegationDelivery): void {
    this.delegationDeliveries.set(delegationId, delivery);
    if (this.delegationDeliveries.size > MAX_DELEGATION_DELIVERIES) {
      for (const oldest of this.delegationDeliveries.keys()) {
        this.delegationDeliveries.delete(oldest);
        break;
      }
    }
  }

  private extractErrorDetail(error: unknown): string {
    const record = isRecord(error) ? error : {};
    const message = typeof record.message === "string" ? record.message.trim() : "";
    const code = typeof record.code === "string" ? record.code.trim() : "";
    const type = typeof record.type === "string" ? record.type.trim() : "";
    return message || code || type || "Realtime provider error";
  }

  private handleCompletedResponse(event: RealtimeServerEvent): void {
    for (const call of realtimeTalkCompletedToolCalls(event)) {
      const { callId, name, args } = call;
      if (
        name !== REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME &&
        name !== REALTIME_VOICE_DESCRIBE_VIEW_TOOL_NAME &&
        name !== REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
      ) {
        continue;
      }
      if (this.completedToolCallIds.has(callId)) {
        continue;
      }
      if (this.completedToolCallIds.size >= MAX_COMPLETED_TOOL_CALL_IDS) {
        this.failConnection("Realtime tool-call session limit exceeded");
        return;
      }
      this.completedToolCallIds.add(callId);
      if (utf8Encoder.encode(args).byteLength > MAX_REALTIME_TOOL_ARGUMENT_BYTES) {
        const message = "Realtime tool arguments exceed the 256000-byte UTF-8 limit";
        this.submitToolResult(callId, { error: message });
        continue;
      }
      void this.handleToolCall(call).catch((error: unknown) => {
        if (!this.closed) {
          const message = formatUiError(error);
          this.ctx.callbacks.onStatus?.("error", message);
        }
      });
    }
  }

  private async handleToolCall(call: RealtimeTalkCompletedToolCall): Promise<void> {
    const { callId, name, args } = call;
    if (name === REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME) {
      await submitRealtimeTalkAgentControl({
        ctx: this.ctx,
        callId,
        args,
        signal: this.controlAbortController.signal,
        submit: (toolCallId, result) => this.submitToolResult(toolCallId, result),
      });
      return;
    }
    if (name === REALTIME_VOICE_DESCRIBE_VIEW_TOOL_NAME) {
      await this.handleDescribeViewToolCall(callId);
      return;
    }
    if (name !== REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME) {
      return;
    }
    const abortController = new AbortController();
    this.consultAbortControllers.add(abortController);
    try {
      await submitRealtimeTalkConsult({
        ctx: this.ctx,
        callId,
        args,
        signal: abortController.signal,
        detachSignal: this.consultDetachController.signal,
        submit: (toolCallId, result) => this.submitToolResult(toolCallId, result),
      });
    } finally {
      this.consultAbortControllers.delete(abortController);
    }
  }

  private async handleDescribeViewToolCall(callId: string): Promise<void> {
    const failCapture = (message: string) => {
      this.submitToolResult(callId, { ok: false, error: message });
    };
    if (!this.camera.hasLiveTrack()) {
      failCapture("camera is off");
      return;
    }
    const video = this.camera.video;
    try {
      const frame = await captureRealtimeTalkVideoFrame(
        video,
        realtimeTalkDataChannelMaxMessageSize(this.peer),
        realtimeTalkImageEvent,
      );
      if (this.closed) {
        return;
      }
      if (this.camera.video !== video || !this.camera.hasUsableTrack()) {
        failCapture("camera is off");
        return;
      }
      this.send(realtimeTalkImageEvent(frame));
      this.submitToolResult(callId, { ok: true, frameAttached: true });
    } catch (error) {
      if (!this.closed) {
        failCapture(formatUiError(error));
      }
    }
  }

  private submitToolResult(callId: string, result: unknown): void {
    if (this.closed) {
      return;
    }
    this.send({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify(result),
      },
    });
    this.requestResponseCreate();
  }

  private requestResponseCreate(): void {
    if (this.responseState !== "idle") {
      this.responseCreatePending = true;
      return;
    }
    this.responseCreatePending = false;
    this.responseState = "requested";
    this.send({ type: "response.create" });
  }
}
