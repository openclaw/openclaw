import { randomUUID } from "node:crypto";
import type {
  RealtimeVoiceAudioFormat,
  RealtimeVoiceBargeInOptions,
  RealtimeVoiceBridge,
  RealtimeVoicePlaybackItem,
  RealtimeVoiceToolResultOptions,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  realtimeVoiceAudioDurationMs,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import type { OpenAIRealtimeHost } from "./realtime-host.js";
import {
  AZURE_OPENAI_REALTIME_INPUT_TRANSCRIPTION_MODEL,
  AZURE_OPENAI_REALTIME_TOOL_NAME_MAX_LENGTH,
  OPENAI_REALTIME_DEFAULT_MIN_BARGE_IN_AUDIO_END_MS,
  OPENAI_REALTIME_DEFAULT_MODEL,
  OPENAI_REALTIME_DEFAULT_VOICE,
  buildOpenAIRealtimeGaSessionPolicy,
  buildOpenAIRealtimeTurnDetectionConfig,
  normalizeOpenAIRealtimeTools,
  parsePlaybackMarkSequence,
  resolveOpenAIRealtimeAutoResponse,
  type OpenAIRealtimeUserMessageOptions,
  type OpenAIRealtimeVoiceBridgeConfig,
} from "./realtime-voice-session-policy.js";

export abstract class OpenAIRealtimeProtocol {
  static readonly MAX_TOOL_ARGUMENT_BYTES = 256_000;

  static readonly MAX_COMPLETED_TOOL_CALL_IDS = 1_024;

  readonly supportsToolResultContinuation = true;

  readonly supportsToolResultSuppression = true;

  protected latestMarkSequence = 0;

  protected oldestOutstandingMarkSequence: number | null = null;

  protected responseActive = false;

  protected responseCreateState: "idle" | "preparing" | "in-flight" = "idle";

  protected manualResponseCreateEventId: string | null = null;

  protected responseCancelInFlight = false;

  protected manualResponseCancelEventId: string | null = null;

  protected responseCreatePending = false;

  protected autoRespondSuppressedForManualResponse = false;

  protected continuingToolCallIds = new Set<string>();

  protected pendingToolCallIds = new Set<string>();

  protected latestMediaTimestamp = 0;

  protected outputAudioGeneration = 0;

  protected interruptingPlayback = false;

  protected assistantAudioItem: {
    itemId: string;
    bytes: number;
    startTimestamp: number;
  } | null = null;

  protected completedToolCallIds = new Set<string>();

  protected pendingPassage?: { signal: AbortSignal; retry?: boolean; send: () => void };
  protected currentPassage?: Parameters<NonNullable<RealtimeVoiceBridge["triggerGreeting"]>>[1];

  protected playbackGuard?: AbortSignal;
  protected awaitingPlaybackSpeechStop = false;

  protected standaloneSpeechQueue: string[] = [];

  protected standaloneSpeechEventId: string | null = null;

  protected azureRealtimeApi?: "ga" | "preview";

  private readonly audioFormat: RealtimeVoiceAudioFormat;

  constructor(
    protected readonly config: OpenAIRealtimeVoiceBridgeConfig,
    protected readonly runtime: OpenAIRealtimeHost,
  ) {
    this.audioFormat = config.audioFormat ?? REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ;
  }

  setMediaTimestamp(ts: number): void {
    this.latestMediaTimestamp = ts;
  }

  acknowledgeMark(markName?: string): void {
    const oldest = this.oldestOutstandingMarkSequence;
    const latest = this.latestMarkSequence;
    if (oldest === null) {
      return;
    }
    const acknowledgedSequence =
      markName === undefined ? oldest : parsePlaybackMarkSequence(markName);
    if (
      acknowledgedSequence === undefined ||
      acknowledgedSequence < oldest ||
      acknowledgedSequence > latest
    ) {
      return;
    }
    if (acknowledgedSequence === latest) {
      this.oldestOutstandingMarkSequence = null;
      return;
    }
    this.oldestOutstandingMarkSequence = acknowledgedSequence + 1;
  }

  protected sendSessionUpdate(): void {
    if (this.azureRealtimeApi === "preview") {
      this.sendEvent(this.buildAzurePreviewSessionUpdate());
      return;
    }

    const cfg = this.config;
    const session =
      cfg.gaSessionPolicy ??
      buildOpenAIRealtimeGaSessionPolicy({
        audioFormat: this.audioFormat,
        autoRespondToAudio: cfg.autoRespondToAudio,
        azure: this.azureRealtimeApi === "ga",
        instructions: cfg.instructions,
        interruptResponseOnInputAudio: cfg.interruptResponseOnInputAudio,
        language: cfg.language,
        inputTranscriptionModel: cfg.inputTranscriptionModel,
        model: cfg.model ?? OPENAI_REALTIME_DEFAULT_MODEL,
        noiseReduction: null,
        prefixPaddingMs: cfg.prefixPaddingMs,
        reasoningEffort: cfg.reasoningEffort,
        silenceDurationMs: cfg.silenceDurationMs,
        tools: normalizeOpenAIRealtimeTools(
          cfg.tools,
          this.runtime.warn,
          this.azureRealtimeApi ? AZURE_OPENAI_REALTIME_TOOL_NAME_MAX_LENGTH : undefined,
        ),
        vadThreshold: cfg.vadThreshold,
        voice: cfg.voice ?? OPENAI_REALTIME_DEFAULT_VOICE,
      });
    if (this.azureRealtimeApi === "ga") {
      const { model: _model, reasoning: _reasoning, ...azureSession } = session;
      this.sendEvent({ type: "session.update", session: azureSession });
      return;
    }
    this.sendEvent({ type: "session.update", session });
  }

  protected buildAzurePreviewSessionUpdate() {
    const cfg = this.config;
    const format = this.audioFormat.encoding === "pcm16" ? "pcm16" : "g711_ulaw";
    const tools = normalizeOpenAIRealtimeTools(
      cfg.tools,
      this.runtime.warn,
      AZURE_OPENAI_REALTIME_TOOL_NAME_MAX_LENGTH,
    );
    return {
      type: "session.update" as const,
      session: {
        modalities: ["text", "audio"],
        instructions: cfg.instructions,
        voice: cfg.voice ?? OPENAI_REALTIME_DEFAULT_VOICE,
        input_audio_format: format,
        output_audio_format: format,
        input_audio_transcription: {
          model: cfg.inputTranscriptionModel ?? AZURE_OPENAI_REALTIME_INPUT_TRANSCRIPTION_MODEL,
          ...(cfg.language ? { language: cfg.language } : {}),
        },
        turn_detection: buildOpenAIRealtimeTurnDetectionConfig(cfg),
        temperature: cfg.temperature ?? 0.8,
        ...(tools ? { tools, tool_choice: "auto" } : {}),
      },
    };
  }

  protected sendAutoResponseSessionUpdate(createResponse: boolean): void {
    const turnDetection = buildOpenAIRealtimeTurnDetectionConfig({
      ...this.config,
      createResponse,
      interruptResponseOnInputAudio: this.playbackGuard
        ? false
        : this.config.interruptResponseOnInputAudio,
      includeInterruptResponse: !this.azureRealtimeApi,
    });
    this.sendEvent({
      type: "session.update",
      session:
        this.azureRealtimeApi === "preview"
          ? { turn_detection: turnDetection }
          : { type: "realtime", audio: { input: { turn_detection: turnDetection } } },
    });
  }

  protected releaseResponseState(options: { drain?: boolean } = {}): void {
    this.responseActive = false;
    this.responseCreateState = "idle";
    this.manualResponseCreateEventId = null;
    this.currentPassage = undefined;
    this.responseCancelInFlight = false;
    this.manualResponseCancelEventId = null;
    this.standaloneSpeechEventId = null;
    if (options.drain !== false) {
      this.drainResponseQueue();
    }
  }

  protected get responseBusy(): boolean {
    return (
      this.interruptingPlayback ||
      this.responseActive ||
      this.responseCreateState !== "idle" ||
      this.responseCancelInFlight
    );
  }

  protected drainResponseQueue(): void {
    if (this.responseBusy) {
      return;
    }
    if (this.standaloneSpeechQueue.length > 0) {
      this.flushStandaloneSpeech();
      return;
    }
    if (this.responseCreatePending && !this.playbackGuard && this.pendingToolCallIds.size === 0) {
      this.flushPendingResponseCreate();
      return;
    }
    const passage = this.pendingPassage;
    if (passage?.retry && !passage.signal.aborted && this.pendingToolCallIds.size > 0) {
      return;
    }
    this.pendingPassage = undefined;
    if (passage && !passage.signal.aborted) {
      passage.send();
    } else if (!this.responseCreatePending) {
      this.restoreAutoRespondAfterManualResponse();
    }
  }

  handleBargeIn(options?: RealtimeVoiceBargeInOptions): void {
    if (this.interruptingPlayback) {
      return;
    }
    this.interruptingPlayback = true;
    try {
      this.interruptPlayback(options);
    } finally {
      this.interruptingPlayback = false;
    }
    this.drainResponseQueue();
  }

  private interruptPlayback(options?: RealtimeVoiceBargeInOptions): void {
    const assistantAudioItem = this.assistantAudioItem;
    const force = options?.force === true;
    const shouldInterruptProvider =
      assistantAudioItem !== null &&
      (this.oldestOutstandingMarkSequence !== null ||
        options?.audioPlaybackActive === true ||
        force);
    const playbackState: readonly RealtimeVoicePlaybackItem[] = this.config.getPlaybackState
      ? this.config.getPlaybackState()
      : shouldInterruptProvider && assistantAudioItem
        ? [
            {
              itemId: assistantAudioItem.itemId,
              audioEndMs: Math.min(
                Math.floor(
                  realtimeVoiceAudioDurationMs(this.audioFormat, assistantAudioItem.bytes),
                ),
                Math.max(0, this.latestMediaTimestamp - assistantAudioItem.startTimestamp),
              ),
            },
          ]
        : [];
    const playbackItems = playbackState.map(({ itemId, audioEndMs }) => ({ itemId, audioEndMs }));
    const audioEndMs = playbackItems.reduce((played, item) => played + item.audioEndMs, 0);
    const minBargeInAudioEndMs =
      this.config.minBargeInAudioEndMs ?? OPENAI_REALTIME_DEFAULT_MIN_BARGE_IN_AUDIO_END_MS;
    if (!force && playbackItems.length > 0 && audioEndMs < minBargeInAudioEndMs) {
      this.config.onEvent?.({
        direction: "client",
        type: "conversation.item.truncate.skipped",
        detail: `reason=barge-in audioEndMs=${audioEndMs} minAudioEndMs=${minBargeInAudioEndMs}`,
      });
      return;
    }
    if (this.responseCreateState === "preparing") {
      this.releaseResponseState({ drain: false });
    }
    const cancelResponse =
      (options?.audioPlaybackActive === true || force) &&
      (this.responseActive || this.responseCreateState === "in-flight") &&
      !this.responseCancelInFlight;
    this.outputAudioGeneration += 1;
    this.assistantAudioItem = null;
    this.clearOutstandingMarks();
    if (this.responseActive || this.responseCreateState === "in-flight") {
      this.responseCancelInFlight = true;
    }
    if (cancelResponse) {
      const eventId = `openclaw-response-cancel-${randomUUID()}`;
      this.manualResponseCancelEventId = eventId;
      this.sendEvent({ type: "response.cancel", event_id: eventId }, "reason=barge-in");
    }
    for (const item of playbackItems) {
      this.sendEvent(
        {
          type: "conversation.item.truncate",
          item_id: item.itemId,
          content_index: 0,
          audio_end_ms: item.audioEndMs,
        },
        `reason=barge-in audioEndMs=${item.audioEndMs}`,
      );
    }
    this.config.onClearAudio("barge-in");
  }

  protected requestResponseCreate(options?: OpenAIRealtimeUserMessageOptions): void {
    if (
      this.responseBusy ||
      this.continuingToolCallIds.size > 0 ||
      this.pendingToolCallIds.size > 0
    ) {
      this.responseCreatePending = true;
      return;
    }
    if (!this.playbackGuard) {
      this.responseCreatePending = false;
    }
    this.responseCreateState = "preparing";
    this.suppressAutoRespondForManualResponse();
    if (this.responseCreateState !== "preparing") {
      return;
    }
    this.responseCreateState = "in-flight";
    const eventId = `openclaw-response-create-${randomUUID()}`;
    this.manualResponseCreateEventId = eventId;
    this.sendEvent({
      type: "response.create",
      event_id: eventId,
      ...(this.currentPassage
        ? { response: { metadata: { openclaw_passage: eventId } } }
        : options?.toolChoice
          ? { response: { output_modalities: ["audio"], tool_choice: options.toolChoice } }
          : {}),
    });
  }

  protected flushStandaloneSpeech(): void {
    if (this.responseBusy || this.standaloneSpeechEventId !== null) {
      return;
    }
    const text = this.standaloneSpeechQueue.shift();
    if (!text) {
      return;
    }
    const eventId = `openclaw-standalone-speech-${randomUUID()}`;
    this.standaloneSpeechEventId = eventId;
    this.responseCreateState = "in-flight";
    this.sendEvent({
      type: "response.create",
      event_id: eventId,
      response: {
        conversation: "none",
        ...(this.currentPassage ? { metadata: { openclaw_passage: eventId } } : {}),
        output_modalities: ["audio"],
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text }],
          },
        ],
      },
    });
  }

  protected protectPlayback(playback: NonNullable<typeof this.currentPassage>): void {
    const { signal } = playback;
    if (this.playbackGuard === signal) {
      return;
    }
    this.awaitingPlaybackSpeechStop = false;
    this.playbackGuard = signal;
    this.autoRespondSuppressedForManualResponse = true;
    this.sendAutoResponseSessionUpdate(false);
    signal.addEventListener(
      "abort",
      () => {
        if (this.playbackGuard !== signal) {
          return;
        }
        this.playbackGuard = undefined;
        if (this.autoRespond && playback.shouldReplyAfterPlayback?.()) {
          this.responseCreatePending = true;
        } else if (
          this.autoRespond &&
          !this.responseBusy &&
          !this.responseCreatePending &&
          playback.hasPendingCallerSpeech?.()
        ) {
          this.awaitingPlaybackSpeechStop = true;
        }
        if (this.responseBusy || this.responseCreatePending) {
          this.sendAutoResponseSessionUpdate(false);
        }
        this.drainResponseQueue();
      },
      { once: true },
    );
  }

  private get autoRespond(): boolean {
    return (
      this.config.gaSessionPolicy?.audio.input.turn_detection.create_response ??
      resolveOpenAIRealtimeAutoResponse(this.config.autoRespondToAudio)
    );
  }

  protected suppressAutoRespondForManualResponse(): void {
    if (!this.autoRespond || this.autoRespondSuppressedForManualResponse) {
      return;
    }
    this.autoRespondSuppressedForManualResponse = true;
    this.sendAutoResponseSessionUpdate(false);
  }

  protected restoreAutoRespondAfterManualResponse(): void {
    if (!this.autoRespondSuppressedForManualResponse || this.playbackGuard) {
      return;
    }
    this.autoRespondSuppressedForManualResponse = false;
    this.sendAutoResponseSessionUpdate(this.autoRespond);
  }

  protected flushPendingResponseCreate(): void {
    if (!this.responseCreatePending) {
      return;
    }
    this.responseCreatePending = false;
    this.requestResponseCreate();
  }

  protected resetRealtimeSessionState(): void {
    this.outputAudioGeneration += 1;
    this.clearOutstandingMarks();
    this.assistantAudioItem = null;
    this.releaseResponseState({ drain: false });
    this.responseCreatePending = false;
    this.autoRespondSuppressedForManualResponse = false;
    this.continuingToolCallIds.clear();
    this.pendingToolCallIds.clear();
    this.completedToolCallIds.clear();
    this.standaloneSpeechQueue = [];
    this.pendingPassage = undefined;
    this.playbackGuard = undefined;
    this.awaitingPlaybackSpeechStop = false;
  }

  protected createPlaybackMark(): string {
    this.latestMarkSequence += 1;
    const sequence = this.latestMarkSequence;
    if (this.oldestOutstandingMarkSequence === null) {
      this.oldestOutstandingMarkSequence = sequence;
    }
    return `audio-${sequence}`;
  }

  protected clearOutstandingMarks(): void {
    this.oldestOutstandingMarkSequence = null;
  }

  abstract submitToolResult(
    callId: string,
    result: unknown,
    options?: RealtimeVoiceToolResultOptions,
  ): void;

  protected abstract sendEvent(
    event: { type: string; [key: string]: unknown },
    detail?: string,
  ): void;
}
