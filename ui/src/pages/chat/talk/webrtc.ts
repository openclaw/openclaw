import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { CONTROL_UI_LINKED_READBACKS_CAP } from "../../../../../src/gateway/control-ui-bootstrap-contract.js";
import { REALTIME_VOICE_DESCRIBE_VIEW_TOOL_NAME } from "../../../../../src/talk/describe-view-tool.js";
import type { RealtimeVoiceCloseOptions } from "../../../../../src/talk/provider-types.js";
import { formatUiError } from "../../../lib/format-error.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { RealtimeTalkMediaStreamMeter } from "./audio.ts";
import { RealtimeTalkCameraOwner } from "./camera-owner.ts";
import { boundRealtimeConversationText } from "./conversation-text.ts";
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
const MAX_TRACKED_REALTIME_TURNS = 1_024;
const utf8Encoder = new TextEncoder();

type SpeechBuffer = { streamed?: string; prefix?: string; omitted?: number };

function appendSpeech(buffer: SpeechBuffer, text: string): void {
  const next = (buffer.streamed ?? "") + text;
  buffer.streamed = boundRealtimeConversationText(next);
  // Save the original prefix once, before the displayed middle is
  // replaced by an ellipsis. Both buffers stay within the same limit.
  if (next.length > buffer.streamed.length) {
    buffer.omitted = (buffer.omitted ?? 0) + next.length - buffer.streamed.length;
    buffer.prefix ??= truncateUtf16Safe(next, buffer.streamed.length);
  }
}

type RetiredAssistantTurn = {
  delegationItemId?: string;
  saved: boolean;
  unboundPrefix?: { text: string; length: number };
};

function savedSpeechPrefix(
  { streamed = "", prefix, omitted = 0 }: SpeechBuffer,
  previous?: RetiredAssistantTurn["unboundPrefix"],
) {
  // The acknowledgement may have streamed in two parts, before and
  // after delegation. Count the original characters across both writes.
  return {
    text:
      previous && previous.length > previous.text.length
        ? previous.text
        : ((previous?.text ?? "") + (prefix ?? streamed)).trimStart(),
    length: (previous?.length ?? 0) + (previous ? streamed : streamed.trimStart()).length + omitted,
  };
}

type DelegationDelivery = {
  delivery?: RealtimeTalkConsultDelivery;
  retired?: RetiredAssistantTurn;
} | null;

function rememberTurn<T>(entries: Map<string, T>, id: string, value: T): void {
  entries.set(id, value);
  if (entries.size > MAX_TRACKED_REALTIME_TURNS) {
    for (const oldest of entries.keys()) {
      entries.delete(oldest);
      break;
    }
  }
}

function readConsultDelivery(
  delivery: Record<string, unknown> | undefined,
): RealtimeTalkConsultDelivery | undefined {
  const { runId, messageId } = delivery ?? {};
  if (typeof runId !== "string" || !runId || typeof messageId !== "string" || !messageId) {
    return undefined;
  }
  const spokenResponseOrder = asPositiveSafeInteger(delivery?.spokenResponseOrder);
  return { runId, messageId, ...(spokenResponseOrder ? { spokenResponseOrder } : {}) };
}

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
  private readonly retiredAssistantTurns = new Map<string, RetiredAssistantTurn>();
  private stopDelegationEvents?: () => void;
  private pendingDelegationDeliveryId?: string;
  private interruptedTurn?: { id?: string; prefix?: string };
  private assistantTurn?: SpeechBuffer & {
    id?: string;
    delegationId?: string;
    awaitingAck?: boolean;
  };
  // These words straddle two turns and must survive either turn ending first.
  private deferredSpeech?: SpeechBuffer & {
    ackId?: string;
    cuts?: number[];
    readback?: string;
    ackConfirmed?: boolean;
  };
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
      this.session.model?.toLowerCase().startsWith("gpt-live-") &&
      this.ctx.client.hello?.features?.capabilities?.includes(CONTROL_UI_LINKED_READBACKS_CAP)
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

  get drainsTranscriptsOnStop(): boolean {
    const turn = this.assistantTurn;
    return Boolean(
      this.deferredSpeech?.streamed?.trim() ||
      (turn?.streamed?.trim() && (turn.id || turn.delegationId)),
    );
  }

  stop(options?: RealtimeVoiceCloseOptions & { emitClosed?: boolean }): void {
    const emitClosed = !this.closed && options?.emitClosed !== false;
    const disposition = options?.disposition ?? "detach";
    this.closed = true;
    try {
      // An ambiguous final must not cut off live speech. At shutdown only
      // the words streamed by this turn can still be attributed to it.
      if (this.drainsTranscriptsOnStop) {
        this.drainAssistantTurn();
      }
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
      this.retiredAssistantTurns.clear();
      this.pendingDelegationDeliveryId = undefined;
      this.deferredSpeech = undefined;
      this.interruptedTurn = undefined;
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
      case "session.input_transcript.delta":
      case "session.output_transcript.delta":
        // Public Live sends the same unkeyed fragments over two sockets. The
        // Gateway orders them with the consult and owns their final write.
        if (!this.stopDelegationEvents) {
          this.emitTranscript(
            event.type === "session.input_transcript.delta" ? "user" : "assistant",
            event.delta,
            false,
            undefined,
            "verbatim",
          );
        }
        return;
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
      case "output_transcript.added": {
        const text = event.item?.text;
        // A new utterance cannot extend a turn whose final already arrived.
        if (this.assistantTurn?.awaitingAck && typeof text === "string" && text.trim()) {
          this.interruptAssistantTurn();
          if (this.closed) {
            return;
          }
        }
        const active = this.assistantTurn;
        if (event.type === "output_transcript.added" && typeof text === "string") {
          // A delegation can arrive during the acknowledgement. These
          // unkeyed words could finish it or start the readback.
          if (active && !active.delegationId && this.pendingDelegationDeliveryId) {
            if (!active.streamed && !this.deferredSpeech?.streamed && !text.trim()) {
              return;
            }
            const words = (this.deferredSpeech ??= { ackId: active.id });
            // Only complete provider deltas can be separated. Stop recording
            // boundaries once display truncation makes them unreliable.
            if (text && words.streamed && !words.prefix) {
              (words.cuts ??= []).push(words.streamed.length);
            }
            appendSpeech(words, text);
            return;
          }
          if (!active?.streamed && !text.trim()) {
            // A separator after the acknowledgement may belong between two
            // forecast deltas. Keep it without starting a new caption.
            if (this.deferredSpeech && this.pendingDelegationDeliveryId) {
              appendSpeech(this.deferredSpeech, text);
            }
            return;
          }
        }
        this.emitTranscript(
          event.type === "input_transcript.added" ? "user" : "assistant",
          text,
          false,
          event.item?.id,
          "verbatim",
        );
        return;
      }
      case "delegation.context.appended": {
        const id = event.delegation_item_id;
        // Older Gateways still own standalone transcripts and reject delivery IDs.
        if (
          !this.stopDelegationEvents ||
          typeof id !== "string" ||
          !id ||
          id.length > 512 ||
          this.assistantTurn?.delegationId === id
        ) {
          return;
        }
        const previous = this.delegationDeliveries.get(id);
        if (previous !== null && !previous?.retired) {
          this.replacePendingDelegationDelivery(id);
        }
        return;
      }
      case "turn.created":
        if (event.turn?.role === "assistant" && event.turn.id) {
          if (this.retiredAssistantTurns.has(event.turn.id)) {
            return;
          }
          // A delayed ID can name an acknowledgement. After a delegation
          // boundary, require its exact snapshot to keep that caption open.
          const current = this.assistantTurn;
          const snapshot =
            typeof event.turn.transcript === "string" ? event.turn.transcript : undefined;
          const startsReadback =
            this.pendingDelegationDeliveryId &&
            (snapshot === undefined ||
              boundRealtimeConversationText(snapshot).trim() !== current?.streamed?.trim());
          if (current && current.id !== event.turn.id && (current.id || startsReadback)) {
            this.interruptAssistantTurn();
            if (this.closed) {
              return;
            }
          }
          this.observeAssistantTurn(event.turn.id);
          this.applyReadbackSnapshot(snapshot);
        } else if (event.turn?.role === "user") {
          this.replacePendingDelegationDelivery();
        }
        return;
      case "turn.done": {
        const role = event.turn?.role;
        if (role === "user" || role === "assistant") {
          const turnId = event.turn?.id;
          const active = role === "assistant" ? this.assistantTurn : undefined;
          const interrupted = role === "assistant" ? this.interruptedTurn : undefined;
          // A matching turn can finish without a transcript. Close its live
          // caption just as for an explicit empty snapshot.
          const transcript = event.turn?.transcript;
          const raw = typeof transcript === "string" ? transcript : active ? "" : undefined;
          const text = role === "assistant" && raw ? boundRealtimeConversationText(raw) : raw;
          if (role === "assistant" && turnId && this.finishRetiredAssistantTurn(turnId, raw)) {
            if (turnId === interrupted?.id) {
              this.interruptedTurn = undefined;
            }
            if (!this.closed) {
              this.applyReadbackSnapshot(this.deferredSpeech?.readback);
              if (active?.awaitingAck && this.assistantTurn === active && !this.deferredSpeech) {
                this.finishAssistantTurn(active.streamed);
              }
            }
            return;
          }
          const pending = role === "assistant" && !active && this.pendingDelegationDeliveryId;
          // A blank final without an ID resolves neither side of an interruption.
          if ((pending || ((interrupted || this.deferredSpeech) && !turnId)) && !raw?.trim()) {
            return;
          }
          // An ID-less snapshot can complete the current speech if it
          // continues only that turn. A shared prefix is still ambiguous.
          const snapshot = interrupted && !turnId ? raw?.trim() : undefined;
          const speech = active?.delegationId && !active.streamed ? this.deferredSpeech : active;
          const prefix = (speech?.prefix ?? speech?.streamed)?.trim();
          const completesActive =
            snapshot &&
            prefix &&
            interrupted?.prefix &&
            snapshot.startsWith(prefix) &&
            !snapshot.startsWith(interrupted.prefix) &&
            !interrupted.prefix.startsWith(prefix);
          if (
            (turnId && active && (active.id || active.delegationId) && turnId !== active.id) ||
            (interrupted && !completesActive && (!turnId || (pending && !interrupted.id)))
          ) {
            if (interrupted && (!turnId || !interrupted.id)) {
              this.interruptedTurn = undefined;
            }
            // A late final belongs to its own history entry. It must not end
            // the current readback or switch the call back to listening.
            this.publishUnboundSpeech(text);
            return;
          }
          if (role === "assistant") {
            // An empty readback final ends playback but cannot pick between
            // repeated openings. Keep this pair until the named acknowledgement
            // settles it, or drain it separately on new speech or hang-up.
            if (
              active?.delegationId &&
              turnId &&
              !raw?.trim() &&
              this.deferredSpeech?.readback &&
              this.deferredSpeech.ackId &&
              !this.deferredSpeech.ackConfirmed
            ) {
              active.awaitingAck = true;
              this.ctx.callbacks.onStatus?.("listening");
              return;
            }
            this.interruptedTurn = undefined;
            if (active?.delegationId || pending) {
              this.takeDeferredSpeech(raw);
            } else if (active && this.deferredSpeech) {
              const spoken = raw?.trimStart();
              const start = active.streamed?.trim() ?? "";
              if (spoken?.startsWith(start)) {
                this.takeAcknowledgement(spoken.slice(start.length).trim());
              }
            }
            this.finishAssistantTurn(text, turnId);
            if (!this.closed) {
              this.ctx.callbacks.onStatus?.("listening");
            }
          } else {
            this.emitTranscript(role, text, true, turnId, "snapshot");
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
        if (!final && active) {
          appendSpeech(active, text);
        }
      }
      const delegationId =
        !final || itemId === this.assistantTurn?.id ? this.assistantTurn?.delegationId : undefined;
      const delivery = delegationId
        ? this.delegationDeliveries.get(delegationId)?.delivery
        : undefined;
      if (final && delegationId) {
        entry.delegationItemId = delegationId;
      }
      if (delivery) {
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
    if (!event || event.sessionId !== payload.voiceSessionId) {
      return;
    }
    const data = asOptionalRecord(event.payload);
    if (!data) {
      return;
    }
    const output = event.type === "output.text.delta" || event.type === "output.text.done";
    if (output || event.type === "transcript.delta" || event.type === "transcript.done") {
      const final = event.type === "output.text.done" || event.type === "transcript.done";
      if (typeof data.text !== "string" || !data.text || event.final !== final) {
        return;
      }
      const transcriptId = typeof data.transcriptId === "string" ? data.transcriptId : undefined;
      if (final && !transcriptId) {
        return;
      }
      const consultDelivery = output
        ? readConsultDelivery(asOptionalRecord(data.consultDelivery))
        : undefined;
      this.ctx.callbacks.onTranscript?.({
        role: output ? "assistant" : "user",
        text: data.text,
        final,
        textMode: final ? "snapshot" : "verbatim",
        ...(final ? { transcriptId } : {}),
        ...(consultDelivery ? { consultDelivery } : {}),
      });
      return;
    }
    const tool = data;
    if (tool.name !== REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME) {
      return;
    }
    if (event.type === "tool.call" && typeof tool.runId === "string" && tool.runId) {
      this.ctx.callbacks.onTalkEvent?.({ type: "tool.call", name: tool.name, runId: tool.runId });
      return;
    }
    const result = asOptionalRecord(tool.result);
    const { runId, messageId } = result ?? {};
    if (
      event.type !== "tool.result" ||
      event.final !== true ||
      typeof runId !== "string" ||
      !runId
    ) {
      return;
    }
    const delivery = readConsultDelivery(result);
    if (typeof event.itemId === "string" && event.itemId && delivery) {
      const previous = this.delegationDeliveries.get(event.itemId);
      if (previous === undefined) {
        rememberTurn(this.delegationDeliveries, event.itemId, { delivery });
      } else if (previous && !previous.delivery) {
        previous.delivery = delivery;
        if (previous.retired?.saved) {
          this.ctx.callbacks.onTranscriptDelivery?.(event.itemId, delivery);
        }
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
      if (this.deferredSpeech && !this.assistantTurn.delegationId) {
        this.deferredSpeech.ackId ??= id;
      }
      return;
    }
    this.assistantTurn = { id, delegationId: this.pendingDelegationDeliveryId };
    this.pendingDelegationDeliveryId = undefined;
  }

  private applyReadbackSnapshot(snapshot?: string): void {
    if (!this.assistantTurn?.delegationId || !this.deferredSpeech || !snapshot) {
      return;
    }
    const firstWords = this.takeDeferredSpeech(snapshot);
    if (firstWords?.streamed) {
      this.flushDeferredSpeech();
      if (this.closed) {
        return;
      }
      // Newer deltas can already be visible by the time the provider
      // identifies the first words. Replace the same live caption.
      const turn = this.assistantTurn;
      const joined = firstWords.streamed + (turn.streamed ?? "");
      turn.prefix =
        firstWords.prefix ??
        (turn.prefix && truncateUtf16Safe(firstWords.streamed + turn.prefix, turn.prefix.length));
      turn.streamed = undefined;
      this.emitTranscript("assistant", joined, false, undefined, "snapshot");
    }
  }

  private takeAcknowledgement(tail: string): boolean {
    const words = this.deferredSpeech;
    if (!words?.streamed || this.takeDeferredSpeech(tail, "ack")) {
      return true;
    }
    // An exact repeat or a separate acknowledgement leaves all words to
    // the readback. A corrected opening is ambiguous, never a split point.
    const opening = (text: string) =>
      text
        .normalize("NFKC")
        .match(/[\p{L}\p{M}\p{N}]+/u)?.[0]
        ?.toLowerCase() ?? "";
    const left = opening(tail);
    const right = opening(words.streamed);
    if (tail && (left.startsWith(right) || right.startsWith(left))) {
      return false;
    }
    words.ackConfirmed = true;
    return true;
  }

  private takeDeferredSpeech(
    snapshot?: string,
    side: "ack" | "readback" = "readback",
  ): SpeechBuffer | undefined {
    const words = this.deferredSpeech;
    const held = words?.streamed;
    const confirmed = snapshot?.trim();
    if (!words || !held?.trim() || !confirmed) {
      return undefined;
    }
    // The saved transcript trims outer whitespace. Compare the same way
    // but keep the original deltas and their separators for live speech.
    const matchesStart = (text: string) => {
      const prefix = text.trim();
      return prefix.length > 0 && confirmed.startsWith(prefix);
    };
    if (matchesStart(words.prefix ?? held)) {
      this.deferredSpeech = undefined;
      return words;
    }
    // Deltas can span the handoff. Split only at an exact snapshot of
    // the corresponding edge, never inside a display-truncated buffer.
    if (words.prefix || !words.cuts) {
      return undefined;
    }
    // A turn can be announced with a snapshot of just its first few
    // deltas. Both ends of that snapshot must fall on provider boundaries.
    const cuts = words.cuts;
    let cut: number | undefined;
    if (side === "ack") {
      // A longer final can extend a complete phrase, but a provider
      // delta can also end inside a word or just before punctuation.
      cut = cuts.findLast((i) => {
        const part = held.slice(0, i).trim();
        return (
          part === confirmed ||
          (part.length > 0 &&
            confirmed.startsWith(part) &&
            /\s/u.test(confirmed.charAt(part.length)) &&
            /\s/u.test(held.slice(i - 1, i + 1)))
        );
      });
    } else {
      const matches = (i: number) => {
        const tail = held.slice(i).trimStart();
        if (matchesStart(tail)) {
          return true;
        }
        if (!tail.startsWith(confirmed)) {
          return false;
        }
        const end = held.length - tail.length + confirmed.length;
        const boundary = cuts.find((offset) => offset >= end);
        return boundary !== undefined && !held.slice(end, boundary).trim();
      };
      for (const i of [0, ...cuts]) {
        if (!matches(i)) {
          continue;
        }
        // Repeated words can occur on both sides. Keep the named hint
        // until an acknowledgement final removes the ambiguous prefix.
        if (cut !== undefined) {
          if (held.slice(cut, i).trim()) {
            words.readback = boundRealtimeConversationText(confirmed);
            return undefined;
          }
          continue;
        }
        cut = i;
        if (words.ackConfirmed) {
          break;
        }
      }
    }
    if (cut === undefined) {
      return undefined;
    }
    const before = held.slice(0, cut);
    const after = held.slice(cut);
    if (side === "ack") {
      this.deferredSpeech = {
        streamed: after,
        ackConfirmed: true,
        readback: words.readback,
        cuts: cuts.filter((i) => i > cut).map((i) => i - cut),
      };
      return { streamed: before };
    }
    this.deferredSpeech = before ? { ackId: words.ackId, streamed: before } : undefined;
    return { streamed: after };
  }

  private drainAssistantTurn(): void {
    if (this.assistantTurn) {
      this.finishAssistantTurn(this.assistantTurn.streamed);
    }
    this.flushDeferredSpeech();
  }

  private flushDeferredSpeech(): void {
    const words = this.deferredSpeech;
    this.deferredSpeech = undefined;
    if (words?.ackId && words.streamed?.trim()) {
      const ack = this.retiredAssistantTurns.get(words.ackId);
      if (ack && (!ack.saved || ack.unboundPrefix)) {
        ack.unboundPrefix = savedSpeechPrefix(words, ack.unboundPrefix);
      }
    }
    this.publishUnboundSpeech(words?.streamed);
  }

  private publishUnboundSpeech(text?: string): void {
    if (text?.trim()) {
      this.ctx.callbacks.onTranscript?.({
        role: "assistant",
        text,
        final: true,
        textMode: "standalone",
      });
    }
  }

  private interruptAssistantTurn(): void {
    const active = this.assistantTurn;
    const prefix = (active?.prefix ?? active?.streamed)?.trim();
    if (active?.awaitingAck) {
      this.interruptedTurn = undefined;
    } else if (prefix || active?.delegationId) {
      this.interruptedTurn = { id: active?.id, prefix };
    }
    const saved =
      active?.id && prefix && !active.delegationId && this.pendingDelegationDeliveryId
        ? savedSpeechPrefix(active)
        : undefined;
    this.finishAssistantTurn(active?.streamed, active?.id, saved);
  }

  private finishAssistantTurn(
    text?: string,
    turnId = this.assistantTurn?.id,
    unboundPrefix?: RetiredAssistantTurn["unboundPrefix"],
  ): void {
    // A blank provider final alone can close a caption without identifying it.
    const active = this.assistantTurn;
    const buffered = active?.id || active?.delegationId ? active.streamed : undefined;
    const completed = text?.trim() ? text : (buffered ?? text);
    // Publishing can synchronously stop the call. Do not drain these words twice.
    if (active?.delegationId || (!active && this.pendingDelegationDeliveryId)) {
      this.flushDeferredSpeech();
    }
    if (active) {
      active.streamed = undefined;
    }
    this.emitTranscript("assistant", completed, true, turnId, "snapshot");
    const delegationItemId = this.assistantTurn?.delegationId;
    const retired = { delegationItemId, saved: Boolean(completed?.trim()), unboundPrefix };
    if (turnId) {
      rememberTurn(this.retiredAssistantTurns, turnId, retired);
    }
    if (delegationItemId) {
      rememberTurn(this.delegationDeliveries, delegationItemId, {
        delivery: this.delegationDeliveries.get(delegationItemId)?.delivery,
        retired,
      });
    }
    this.assistantTurn = undefined;
  }

  private finishRetiredAssistantTurn(turnId: string, text?: string): boolean {
    const turn = this.retiredAssistantTurns.get(turnId);
    if (!turn) {
      return false;
    }
    const final = text?.trim();
    if (!final) {
      return true;
    }
    // A readback can claim all the deferred words before this ID ends.
    // Consume its saved prefix once, independently of the active turn.
    const prefix = turn.unboundPrefix;
    turn.unboundPrefix = undefined;
    const pending = this.deferredSpeech?.ackId === turnId;
    if (prefix?.text) {
      // Ignore separators at the end of a flushed prefix. They still matter
      // when joining the two sides of a split acknowledgement.
      const start = prefix.text.trimEnd();
      const length = prefix.length - (prefix.text.length - start.length);
      if (final.length >= length && final.startsWith(start)) {
        turn.saved = true;
        const tail = final.slice(length).trim();
        if ((!pending || this.takeAcknowledgement(tail)) && /[^\p{P}\s]/u.test(tail)) {
          this.publishUnboundSpeech(boundRealtimeConversationText(tail));
        }
        return true;
      }
    }
    if (!turn.saved) {
      turn.saved = true;
      if (pending) {
        this.takeAcknowledgement(final);
      }
      const { delegationItemId } = turn;
      this.ctx.callbacks.onTranscript?.({
        role: "assistant",
        text: boundRealtimeConversationText(final),
        final: true,
        textMode: "standalone",
        delegationItemId,
        consultDelivery: delegationItemId
          ? this.delegationDeliveries.get(delegationItemId)?.delivery
          : undefined,
      });
    }
    return true;
  }

  private replacePendingDelegationDelivery(nextId?: string): void {
    const pending = this.pendingDelegationDeliveryId;
    if (pending && pending !== nextId) {
      if (this.deferredSpeech) {
        this.drainAssistantTurn();
        if (this.closed) {
          return;
        }
      }
      rememberTurn(this.delegationDeliveries, pending, null);
    }
    this.pendingDelegationDeliveryId = nextId;
    // User speech interrupts any readback. A new delegation alone can
    // arrive mid-speech, so let a named turn finish in that case.
    if (
      this.assistantTurn?.delegationId &&
      (!nextId || !this.assistantTurn.id || this.assistantTurn.awaitingAck)
    ) {
      this.interruptAssistantTurn();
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
