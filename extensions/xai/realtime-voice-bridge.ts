import * as proxyCaptureSdk from "openclaw/plugin-sdk/proxy-capture";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceSessionConnection,
  RealtimeVoiceToolResultOptions,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  canonicalizeBase64,
  normalizeRealtimeVoiceResponseOutcome,
  RealtimeVoiceSessionLifecycle,
  RealtimeVoiceWebSocketTransport,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  XAI_REALTIME_ACTIVE_RESPONSE_ERROR_PREFIX,
  XAI_REALTIME_NO_ACTIVE_RESPONSE_CANCEL_ERROR,
  XAI_REALTIME_BASE_RECONNECT_DELAY_MS,
  XAI_REALTIME_CONNECT_TIMEOUT_MS,
  XAI_REALTIME_DEFAULT_MODEL,
  XAI_REALTIME_MAX_PENDING_TOOL_RESULTS,
  XAI_REALTIME_MAX_PENDING_USER_MESSAGES,
  XAI_REALTIME_MAX_RECONNECT_ATTEMPTS,
  XAI_REALTIME_WS_MAX_PAYLOAD_BYTES,
  readXaiRealtimeErrorDetail,
  serializeXaiRealtimeToolResult,
  toXaiRealtimeWsUrl,
  type XaiRealtimeEvent,
  type XaiRealtimeVoiceBridgeConfig,
} from "./realtime-voice-config.js";
import {
  XaiRealtimePlaybackMarkOverflowError,
  XaiRealtimeVoiceProtocol,
} from "./realtime-voice-protocol.js";
import { xaiUserAgentHeaderFor } from "./src/xai-user-agent.js";
import { WebSocket } from "./ws-runtime.js";

class XaiRealtimeMalformedAudioError extends Error {}

const XAI_REALTIME_INPUT_SETTLE_MS = 1_500;

// Terminal order wins. Keep buffered items that a partial response omitted.
function reconcileTranscript(
  buffer: ReadonlyMap<string | symbol, string>,
  terminal: { id?: string; text: string }[],
) {
  const pending = new Map(buffer);
  const buffered = Array.from(pending.values()).join("");
  const only = terminal.length === 1 ? terminal[0] : undefined;
  if (only?.text) {
    // A lone anonymous delta is provisional. A completed item needs a matching prefix.
    const anonymous = Array.from(pending.keys()).some((key) => !key || typeof key === "symbol");
    if (
      (pending.size === 1 && pending.has("")) ||
      ((!only.id || anonymous) && only.text.startsWith(buffered))
    ) {
      return only.text;
    }
  }
  // Reserve exact IDs before pairing anonymous entries, each at most once.
  const matches = terminal.map<string | symbol | undefined>(({ id }) =>
    id && pending.has(id) ? id : undefined,
  );
  const reserved = new Set(matches.filter((key) => key !== undefined));
  for (const [index, { id, text }] of terminal.entries()) {
    if (matches[index] !== undefined || !text) {
      continue;
    }
    for (const [key, value] of pending) {
      if (reserved.has(key) || (id && typeof key === "string" && key)) {
        continue;
      }
      if (value === text || (key === "" && text.startsWith(value))) {
        matches[index] = key;
        reserved.add(key);
        break;
      }
    }
  }
  const result: string[] = [];
  for (const [index, item] of terminal.entries()) {
    const match = matches[index];
    if (match !== undefined || !reserved.size) {
      for (const [key, value] of pending) {
        if (key === match) {
          pending.delete(key);
          reserved.delete(key);
          result.push(item.text || value);
          break;
        }
        if (!reserved.has(key)) {
          pending.delete(key);
          result.push(value);
        }
      }
    }
    if (match === undefined) {
      result.push(item.text);
    }
  }
  return [...result, ...pending.values()].join("");
}

export class XaiRealtimeVoiceBridge
  extends XaiRealtimeVoiceProtocol
  implements RealtimeVoiceBridge
{
  private readonly assistantTranscript = new Map<string | symbol, string>();
  private assistantTranscriptFinalized = false;
  private pendingTranscriptItem?: string;
  private pendingInputTranscript: { key: string; text: string } | undefined;
  private finalizedInputTranscriptKeys = new Set<string>();
  private inputSpeechSequence = 0;
  private inputResponseStarted = false;
  private inputResponseFinished = false;
  private outputResponse: { id?: string; ended: boolean } | undefined;
  private finalizedToolCallItems = new Set<string>();
  private inputTranscriptReplacements = new Map<string, string>();
  private inputSettleTimer: ReturnType<typeof setTimeout> | undefined;

  readonly supportsToolResultContinuation = false;

  private readonly transport: RealtimeVoiceWebSocketTransport<XaiRealtimeEvent>;
  private pendingToolResults: Array<{
    callId: string;
    output: string;
    options?: RealtimeVoiceToolResultOptions;
  }> = [];
  private pendingUserMessages: string[] = [];
  private sessionReadyFired = false;

  constructor(config: XaiRealtimeVoiceBridgeConfig) {
    super(config);
    this.transport = new RealtimeVoiceWebSocketTransport<XaiRealtimeEvent>({
      providerId: "xai",
      label: "xAI realtime voice",
      callbacks: config,
      lifecycle: new RealtimeVoiceSessionLifecycle("xAI"),
      resolveConnection: () => this.resolveConnectionParams(),
      createSocket: ({ url, headers }) => {
        const proxyAgent = proxyCaptureSdk.createDebugProxyWebSocketAgent(
          proxyCaptureSdk.resolveDebugProxySettings(),
        );
        return new WebSocket(url, {
          headers,
          maxPayload: XAI_REALTIME_WS_MAX_PAYLOAD_BYTES,
          ...(proxyAgent ? { agent: proxyAgent } : {}),
        });
      },
      capture: proxyCaptureSdk.captureWsEventAsync,
      onOpen: () => {
        this.resetRealtimeSessionState({
          preserveToolCallState: config.sessionResumption === true && this.conversationId !== null,
        });
        this.sendEvent(this.buildSessionUpdate());
      },
      onEvent: (event, connection) => this.handleEvent(event, connection),
      onReset: () => this.resetTerminalState(),
      startupError: (error) =>
        error instanceof Error ? error : new Error(readXaiRealtimeErrorDetail(error)),
      fatalEventError: (error) =>
        error instanceof XaiRealtimeMalformedAudioError
          ? { code: 1002, reason: "Malformed audio payload" }
          : error instanceof XaiRealtimePlaybackMarkOverflowError
            ? { code: 1002, reason: "Playback mark overflow" }
            : undefined,
      reconnectBlocked: () => this.reconnectBlockReason(),
      maxReconnectAttempts: XAI_REALTIME_MAX_RECONNECT_ATTEMPTS,
      reconnectDelayMs: XAI_REALTIME_BASE_RECONNECT_DELAY_MS,
      connectTimeoutMs: XAI_REALTIME_CONNECT_TIMEOUT_MS,
    });
  }

  connect(): Promise<void> {
    return this.transport.connect();
  }

  sendAudio(audio: Buffer): void {
    if (this.transport.lifecycle.phase() === "terminal") {
      return;
    }
    if (!this.isConnected()) {
      this.transport.lifecycle.enqueuePendingAudio(audio);
      return;
    }
    this.sendEvent({
      type: "input_audio_buffer.append",
      audio: audio.toString("base64"),
    });
  }

  setMediaTimestamp(ts: number): void {
    this.latestMediaTimestamp = ts;
  }

  sendUserMessage(text: string): void {
    if (this.transport.lifecycle.phase() === "terminal") {
      return;
    }
    if (!this.isConnected()) {
      if (this.pendingUserMessages.length < XAI_REALTIME_MAX_PENDING_USER_MESSAGES) {
        this.pendingUserMessages.push(text);
      } else {
        this.config.onError?.(
          new Error("xAI realtime voice pending user message queue overflow during reconnect"),
        );
      }
      return;
    }
    this.sendUserMessageNow(text);
  }

  triggerGreeting(instructions?: string): void {
    if (this.isConnected() && this.transport.socket) {
      this.sendUserMessage(instructions ?? this.config.instructions ?? "Greet the user.");
    }
  }

  submitToolResult(
    callId: string,
    result: unknown,
    options?: RealtimeVoiceToolResultOptions,
  ): void {
    if (this.transport.lifecycle.phase() === "terminal" || options?.willContinue === true) {
      return;
    }
    const connected = this.isConnected();
    let output: string;
    try {
      output = serializeXaiRealtimeToolResult(result);
    } catch (error) {
      if (!connected) {
        this.config.onError?.(error as Error);
      }
      throw error;
    }
    if (!connected) {
      if (this.pendingToolResults.length >= XAI_REALTIME_MAX_PENDING_TOOL_RESULTS) {
        const error = new Error(
          "xAI realtime voice pending tool result queue overflow during reconnect",
        );
        this.config.onError?.(error);
        throw error;
      }
      this.pendingToolResults.push({
        callId,
        output,
        ...(options ? { options } : {}),
      });
      return;
    }
    this.submitToolResultNow(callId, output, options);
  }

  close(): void {
    try {
      if (this.config.onIncompleteTranscript) {
        this.flushAssistantTranscript(undefined, true);
      }
    } finally {
      this.transport.close();
    }
  }

  isConnected(): boolean {
    return this.transport.isConnected();
  }

  private async resolveConnectionParams(): Promise<{
    url: string;
    headers: Record<string, string>;
  }> {
    const apiKey = await this.config.resolveApiKey();
    const model = this.config.model ?? XAI_REALTIME_DEFAULT_MODEL;
    const url = toXaiRealtimeWsUrl(
      this.config.baseUrl,
      model,
      this.config.sessionResumption === true ? (this.conversationId ?? undefined) : undefined,
    );
    return {
      url,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...xaiUserAgentHeaderFor(this.config.baseUrl),
      },
    };
  }

  private reconnectBlockReason(): string | undefined {
    if (this.config.sessionResumption !== true) {
      return "sessionResumption=false";
    }
    if (this.pendingToolResultAcks.size > 0) {
      return `unacknowledgedToolResults=${this.pendingToolResultAcks.size}`;
    }
    if (!this.conversationId) {
      return "missingConversationId=true";
    }
    return undefined;
  }

  protected acceptsEvent(connection: RealtimeVoiceSessionConnection): boolean {
    return this.transport.lifecycle.acceptsEvents(connection);
  }

  protected onSessionUpdated(connection: RealtimeVoiceSessionConnection): void {
    if (!this.transport.lifecycle.ready(connection)) {
      return;
    }
    for (const chunk of this.transport.lifecycle.drainPendingAudio()) {
      this.sendAudio(chunk);
    }
    for (const pending of this.pendingToolResults.splice(0)) {
      this.submitToolResultNow(pending.callId, pending.output, pending.options);
    }
    for (const message of this.pendingUserMessages.splice(0)) {
      this.sendUserMessageNow(message);
    }
    if (!this.sessionReadyFired) {
      this.sessionReadyFired = true;
      this.config.onReady?.();
    }
  }

  protected sendEvent(event: unknown, detail?: string): void {
    this.transport.send(event, detail);
  }

  private resetTerminalState(): void {
    this.pendingToolResults = [];
    this.pendingUserMessages = [];
    this.conversationId = null;
    this.resetRealtimeSessionState();
  }

  protected handleEvent(event: XaiRealtimeEvent, connection: RealtimeVoiceSessionConnection): void {
    const responseId = event.response_id ?? event.response?.id;
    if (
      event.type.startsWith("response.") &&
      event.type !== "response.created" &&
      this.outputResponse &&
      (this.outputResponse.ended ||
        (responseId && this.outputResponse.id && responseId !== this.outputResponse.id))
    ) {
      return;
    }
    if (event.type === "response.created" && this.acceptsEvent(connection)) {
      if (
        this.outputResponse?.id &&
        !this.outputResponse.ended &&
        responseId &&
        responseId !== this.outputResponse.id
      ) {
        if (!this.inputResponseStarted) {
          this.outputResponse.ended = true;
          this.config.onResponseDone?.({ status: "cancelled", responseId: this.outputResponse.id });
          if (!this.acceptsEvent(connection)) {
            return;
          }
        }
        this.responseCancelInFlight = false;
      }
      this.inputResponseStarted = true;
      this.inputResponseFinished = false;
      this.outputResponse = { id: responseId, ended: false };
      this.toolCallBuffers.clear();
      this.finalizedToolCallItems.clear();
      this.responseActive = true;
      this.responseCreateInFlight = false;
      this.markQueue = [];
      this.assistantAudioItem = null;
      this.resetAssistantTranscript();
    }
    const bridgeEvent = {
      direction: "server",
      type: event.type,
      detail: this.describeServerEvent(event),
      ...(event.item_id ? { itemId: event.item_id } : {}),
      ...(responseId ? { responseId } : {}),
    } as const;
    const emitBridgeEvent = () => this.config.onEvent?.(bridgeEvent);
    if (event.type !== "response.done" || !this.acceptsEvent(connection)) {
      emitBridgeEvent();
    }
    if (!this.acceptsEvent(connection)) {
      return;
    }
    switch (event.type) {
      case "session.created":
        return;
      case "conversation.created": {
        const conversationId = normalizeOptionalString(event.conversation?.id);
        if (conversationId) {
          this.conversationId = conversationId;
        }
        return;
      }
      case "conversation.item.created":
      case "conversation.item.added": {
        const item = event.item;
        const callId = normalizeOptionalString(item?.call_id);
        if (item?.type === "function_call_output" && callId) {
          this.pendingToolResultAcks.delete(callId);
          return;
        }
        if (event.type === "conversation.item.created") {
          this.emitCompletedToolCall(item, event);
        }
        return;
      }
      case "session.updated":
        this.onSessionUpdated(connection);
        return;
      case "response.output_audio.delta": {
        const audioDelta = event.delta ?? event.data;
        if (!audioDelta || this.responseCancelInFlight) {
          return;
        }
        const canonicalAudio = canonicalizeBase64(audioDelta);
        if (!canonicalAudio) {
          throw new XaiRealtimeMalformedAudioError(
            "xAI realtime voice stream returned malformed base64 audio data",
          );
        }
        const audio = Buffer.from(canonicalAudio, "base64");
        if (event.item_id && event.item_id !== this.assistantAudioItem?.itemId) {
          this.assistantAudioItem = {
            itemId: event.item_id,
            bytes: audio.byteLength,
            startTimestamp: this.latestMediaTimestamp,
          };
        } else if (this.assistantAudioItem) {
          this.assistantAudioItem.bytes += audio.byteLength;
        }
        this.responseActive = true;
        const markName = this.createPlaybackMark();
        this.config.onAudio(audio, event.item_id ? { itemId: event.item_id } : undefined);
        if (this.acceptsEvent(connection)) {
          this.config.onMark?.(markName, () => {
            if (this.acceptsEvent(connection)) {
              this.acknowledgeMark(markName);
            }
          });
        }
        return;
      }
      case "input_audio_buffer.speech_started":
        this.flushPendingInputTranscript();
        this.inputSpeechSequence += 1;
        this.inputResponseStarted = false;
        this.inputResponseFinished = false;
        this.handleServerVadBargeIn();
        return;
      case "response.text.delta":
      case "response.output_text.delta":
      case "response.output_audio_transcript.delta":
        if (event.delta) {
          this.appendAssistantTranscriptDelta(event.delta, event.item_id);
        }
        return;
      case "response.text.done":
      case "response.output_text.done":
      case "response.output_audio_transcript.done": {
        if (this.isCurrentInputResponse(event)) {
          this.flushPendingInputTranscript();
          if (!this.acceptsEvent(connection)) {
            return;
          }
        }
        // An item can finish before the enclosing response fails.
        const itemId = event.item_id ?? this.pendingTranscriptItem;
        if (itemId === this.pendingTranscriptItem) {
          this.pendingTranscriptItem = undefined;
        }
        const anonymous = this.assistantTranscript.get("");
        const itemText =
          event.transcript ||
          event.text ||
          this.assistantTranscript.get(this.transcriptKey(itemId)) ||
          anonymous;
        if (this.config.onIncompleteTranscript) {
          if (itemText) {
            if (!itemId || (anonymous && !this.assistantTranscript.has(itemId))) {
              this.assistantTranscript.delete("");
            }
            this.assistantTranscript.set(itemId || Symbol("completed item"), itemText);
          }
        } else {
          this.flushAssistantTranscript(event.transcript ?? event.text);
        }
        return;
      }
      case "conversation.item.input_audio_transcription.delta":
        if (event.delta) {
          this.config.onTranscript?.("user", event.delta, false);
        }
        return;
      case "conversation.item.input_audio_transcription.updated":
        if (event.transcript) {
          this.inputTranscriptReplacements.set(this.inputTranscriptKey(event), event.transcript);
        }
        return;
      case "conversation.item.input_audio_transcription.completed": {
        const key = this.inputTranscriptKey(event);
        const transcript = event.transcript ?? this.inputTranscriptReplacements.get(key);
        this.inputTranscriptReplacements.delete(key);
        if (!transcript || this.finalizedInputTranscriptKeys.has(key)) {
          return;
        }
        if (this.pendingInputTranscript && this.pendingInputTranscript.key !== key) {
          this.flushPendingInputTranscript();
          if (!this.acceptsEvent(connection)) {
            return;
          }
        }
        this.pendingInputTranscript = { key, text: transcript };
        this.config.onTranscript?.("user", transcript, false, { textMode: "snapshot" });
        if (this.inputResponseFinished) {
          this.armInputSettleTimer();
        }
        return;
      }
      case "conversation.item.input_audio_transcription.failed": {
        const key = this.inputTranscriptKey(event);
        if (this.pendingInputTranscript?.key === key) {
          this.pendingInputTranscript = undefined;
        }
        this.inputTranscriptReplacements.delete(key);
        this.config.onError?.(new Error(readXaiRealtimeErrorDetail(event.error)));
        return;
      }
      case "response.done": {
        if (this.isCurrentInputResponse(event)) {
          this.inputResponseFinished = true;
          this.flushPendingInputTranscript();
          if (!this.acceptsEvent(connection)) {
            return;
          }
        }
        const output = Array.isArray(event.response?.output)
          ? event.response.output.filter(isRecord)
          : [];
        const outcome = normalizeRealtimeVoiceResponseOutcome({
          providerLabel: "xAI realtime voice",
          response: event.response,
          responseId: event.response_id,
        });
        if (outcome.status !== "completed") {
          this.markQueue = [];
          this.assistantAudioItem = null;
        }
        try {
          if (outcome.status === "completed") {
            for (const [itemId, toolCall] of this.toolCallBuffers) {
              if (!this.acceptsEvent(connection)) {
                break;
              }
              this.emitToolCallOnce({
                itemId,
                callId: toolCall.callId,
                name: toolCall.name,
                rawArgs: toolCall.args,
              });
            }
            for (const item of output) {
              if (!this.acceptsEvent(connection)) {
                break;
              }
              this.emitCompletedToolCall(item, event);
            }
          }
          if (this.acceptsEvent(connection)) {
            const messages = output.filter(
              (item) => item.type === "message" && item.role === "assistant",
            );
            const terminal: { id?: string; text: string }[] = [];
            for (const item of messages) {
              const text = (Array.isArray(item.content) ? item.content.filter(isRecord) : [])
                .map((part) =>
                  typeof part.transcript === "string"
                    ? part.transcript
                    : typeof part.text === "string"
                      ? part.text
                      : "",
                )
                .join("");
              terminal.push({
                id: typeof item.id === "string" && item.id ? item.id : undefined,
                text,
              });
            }
            this.flushAssistantTranscript(
              this.config.onIncompleteTranscript
                ? reconcileTranscript(this.assistantTranscript, terminal)
                : terminal.map((item) => item.text).join(""),
              outcome.status !== "completed",
            );
          }
          if (this.outputResponse) {
            this.outputResponse.ended = true;
          }
          this.config.onResponseDone?.(outcome);
          emitBridgeEvent();
        } finally {
          this.responseActive = false;
          this.responseCreateInFlight = false;
          this.responseCancelInFlight = false;
          this.toolCallBuffers.clear();
          this.finalizedToolCallItems.clear();
          this.flushPendingResponseCreate();
        }
        return;
      }
      case "response.function_call_arguments.delta": {
        const key = event.item_id ?? "unknown";
        const existing = this.toolCallBuffers.get(key);
        if (existing && event.delta) {
          existing.args += event.delta;
        } else if (event.item_id) {
          this.toolCallBuffers.set(event.item_id, {
            name: event.name ?? "",
            callId: event.call_id ?? "",
            args: event.delta ?? "",
          });
        }
        return;
      }
      case "response.function_call_arguments.done": {
        const key = event.item_id ?? "unknown";
        if (this.finalizedToolCallItems.has(key)) {
          return;
        }
        const buffered = this.toolCallBuffers.get(key);
        if (event.item_id) {
          this.finalizedToolCallItems.add(event.item_id);
          this.toolCallBuffers.set(event.item_id, {
            name: buffered?.name || event.name || "",
            callId: buffered?.callId || event.call_id || "",
            args: event.arguments ?? buffered?.args ?? "",
          });
        }
        return;
      }
      case "response.output_item.done":
        this.bufferCompletedToolCall(event.item, event);
        return;
      case "error":
        this.handleErrorEvent(event.error);
      default:
    }
  }

  protected resetInputTranscripts(): void {
    this.flushPendingInputTranscript();
    this.inputTranscriptReplacements.clear();
    this.finalizedInputTranscriptKeys.clear();
    this.inputResponseStarted = false;
    this.inputResponseFinished = false;
    this.outputResponse = undefined;
    this.finalizedToolCallItems.clear();
  }

  private isCurrentInputResponse(event: XaiRealtimeEvent): boolean {
    const responseId = event.response_id ?? event.response?.id;
    return (
      this.inputResponseStarted &&
      (!responseId || !this.outputResponse?.id || responseId === this.outputResponse.id)
    );
  }

  private armInputSettleTimer(): void {
    clearTimeout(this.inputSettleTimer);
    this.inputSettleTimer = setTimeout(() => {
      this.inputSettleTimer = undefined;
      this.flushPendingInputTranscript();
    }, XAI_REALTIME_INPUT_SETTLE_MS);
    this.inputSettleTimer.unref?.();
  }

  private flushPendingInputTranscript(): void {
    clearTimeout(this.inputSettleTimer);
    this.inputSettleTimer = undefined;
    const pending = this.pendingInputTranscript;
    this.pendingInputTranscript = undefined;
    if (!pending) {
      return;
    }
    this.finalizedInputTranscriptKeys.add(pending.key);
    if (this.finalizedInputTranscriptKeys.size > 1_024) {
      const oldest = this.finalizedInputTranscriptKeys.values().next().value;
      if (oldest !== undefined) {
        this.finalizedInputTranscriptKeys.delete(oldest);
      }
    }
    this.config.onTranscript?.("user", pending.text, true, { textMode: "snapshot" });
  }

  private emitCompletedToolCall(item: XaiRealtimeEvent["item"], event: XaiRealtimeEvent): void {
    if (item?.type === "function_call" && (!item.status || item.status === "completed")) {
      this.emitToolCallOnce({
        itemId: item.id ?? event.item_id,
        callId: item.call_id,
        name: item.name,
        rawArgs: item.arguments,
      });
    }
  }

  private bufferCompletedToolCall(item: XaiRealtimeEvent["item"], event: XaiRealtimeEvent): void {
    if (item?.type !== "function_call" || (item.status && item.status !== "completed")) {
      return;
    }
    const itemId = item.id ?? event.item_id;
    if (!itemId) {
      return;
    }
    this.toolCallBuffers.set(itemId, {
      name: item.name ?? "",
      callId: item.call_id ?? "",
      args: item.arguments ?? "",
    });
  }

  private transcriptKey(itemId?: string): string {
    return this.config.onIncompleteTranscript ? (itemId ?? "") : "";
  }

  private appendAssistantTranscriptDelta(delta: string, itemId?: string): void {
    if (this.assistantTranscriptFinalized) {
      this.assistantTranscript.clear();
      this.pendingTranscriptItem = undefined;
      this.assistantTranscriptFinalized = false;
    }
    this.pendingTranscriptItem = itemId ?? this.pendingTranscriptItem;
    const key = this.transcriptKey(this.pendingTranscriptItem);
    const prefix = this.assistantTranscript.get(key) ?? this.assistantTranscript.get("") ?? "";
    if (key && !this.assistantTranscript.has(key)) {
      this.assistantTranscript.delete("");
    }
    this.assistantTranscript.set(key, prefix + delta);
    this.config.onTranscript?.("assistant", delta, false);
  }

  private flushAssistantTranscript(finalTranscript?: string, incomplete = false): void {
    if (this.assistantTranscriptFinalized) {
      return;
    }
    const transcript = finalTranscript || Array.from(this.assistantTranscript.values()).join("");
    this.assistantTranscript.clear();
    this.pendingTranscriptItem = undefined;
    if (transcript) {
      this.assistantTranscriptFinalized = true;
      if (incomplete && this.config.onIncompleteTranscript) {
        this.config.onIncompleteTranscript(transcript);
      } else {
        this.config.onTranscript?.("assistant", transcript, true);
      }
    }
  }

  private resetAssistantTranscript(): void {
    this.assistantTranscript.clear();
    this.pendingTranscriptItem = undefined;
    this.assistantTranscriptFinalized = false;
  }

  private inputTranscriptKey(event: XaiRealtimeEvent): string {
    return event.item_id ?? event.response_id ?? `speech-${this.inputSpeechSequence}`;
  }

  private handleErrorEvent(error: unknown): void {
    const detail = readXaiRealtimeErrorDetail(error);
    if (detail.startsWith(XAI_REALTIME_ACTIVE_RESPONSE_ERROR_PREFIX)) {
      this.responseActive = true;
      this.responseCreateInFlight = false;
      this.responseCreatePending = true;
      return;
    }
    if (detail === XAI_REALTIME_NO_ACTIVE_RESPONSE_CANCEL_ERROR) {
      if (!this.responseCancelInFlight) {
        return;
      }
      this.responseActive = false;
      this.responseCancelInFlight = false;
      this.flushPendingResponseCreate();
      return;
    }
    this.config.onError?.(new Error(detail));
  }

  private describeServerEvent(event: XaiRealtimeEvent): string | undefined {
    if (
      event.type === "error" ||
      event.type === "conversation.item.input_audio_transcription.failed"
    ) {
      return readXaiRealtimeErrorDetail(event.error);
    }
    if (event.type !== "response.done") {
      return undefined;
    }
    const status = event.response?.status;
    const details =
      event.response?.status_details === undefined
        ? undefined
        : JSON.stringify(event.response.status_details);
    return (
      [status ? `status=${status}` : undefined, details].filter(Boolean).join(" ") || undefined
    );
  }
}
