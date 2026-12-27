import type { DiscordAccountConfig, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  buildRealtimeVoiceSpeakExactMessage,
  createRealtimeVoiceSessionHarness,
  isRealtimeVoiceWakeNameRequired,
  matchRealtimeVoiceConsultQuestions,
  REALTIME_VOICE_AGENT_CONTROL_TOOL,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  resolveRealtimeVoiceAgentConsultTools,
  type RealtimeVoiceBridgeEvent,
  type RealtimeVoiceBridgeSession,
  type RealtimeVoiceCloseDisposition,
  type RealtimeVoiceSelectionInfo,
  type RealtimeVoiceTranscriptEntry,
  type RealtimeVoiceSessionHarness,
  type ResolvedRealtimeVoiceProvider,
} from "openclaw/plugin-sdk/realtime-voice";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { DiscordVoiceIngressContext } from "./ingress.js";
import { formatRealtimeInfoLog } from "./log-preview.js";
import { DiscordRealtimeConsults, type AgentProxyConsultState } from "./realtime-consults.js";
import { DiscordRealtimePlayback } from "./realtime-playback.js";
import type { DiscordRealtimePlayer } from "./realtime-player.js";
import {
  DiscordRealtimeRecording,
  type DiscordRealtimeRecordingInput,
} from "./realtime-recording.js";
import { resolveDiscordRealtimeSpeakerConfig } from "./realtime-speaker-config.js";
import { DiscordRealtimeTurns } from "./realtime-turns.js";
import { publishRecordingUtterance } from "./recording-utterance.js";
import type {
  DiscordVoiceMode,
  VoiceRealtimeAgentTurnParams,
  VoiceRealtimeSpeakerContext,
  VoiceRealtimeSpeakerTurn,
  VoiceSessionEntry,
} from "./session.js";

const logger = createSubsystemLogger("discord/voice");
const DISCORD_REALTIME_DUPLICATE_ERROR_SUPPRESS_MS = 60_000;
const discordRealtimeTalkPayload = () => ({});

type DiscordRealtimeVoiceConfig = NonNullable<DiscordAccountConfig["voice"]>["realtime"];

export type DiscordRealtimeSessionParams = {
  accountId: string;
  cfg: OpenClawConfig;
  discordConfig: DiscordAccountConfig;
  entry: VoiceSessionEntry;
  mode: Exclude<DiscordVoiceMode, "stt-tts">;
  bootstrapContextInstructions?: string;
  getHumanParticipantCount?: () => number;
  onTerminalError: (error: Error) => void;
  runAgentTurn: (params: VoiceRealtimeAgentTurnParams) => Promise<string>;
  resolveSpeakerContext: (userId: string) => Promise<DiscordVoiceIngressContext | null>;
};

export class DiscordRealtimeSpeakerSession {
  private bridge: RealtimeVoiceBridgeSession | null = null;
  private readonly harness: RealtimeVoiceSessionHarness<AgentProxyConsultState>;
  private readonly playback: DiscordRealtimePlayback<AgentProxyConsultState>;
  private readonly turns: DiscordRealtimeTurns;
  private readonly consults: DiscordRealtimeConsults;
  private readonly replyInputs: DiscordRealtimeRecordingInput[] = [];
  private readonly pendingQuestions: DiscordRealtimeRecordingInput[] = [];
  private readonly questionReady = new WeakMap<
    DiscordRealtimeRecordingInput,
    ReturnType<typeof createDeferred<void>>
  >();
  private responseStartedAt: number | undefined;
  private inferredResponse = false;
  private lastReplyInput: DiscordRealtimeRecordingInput | undefined;
  private assistantTail: Promise<void> | undefined;
  private assistantPending = 0;
  private assistantBytes = 0;
  private responseInput: DiscordRealtimeRecordingInput | undefined;
  private closingSpeechInput: DiscordRealtimeRecordingInput | undefined;
  private retiredForIdle = false;
  private assistantIsClosed = false;
  private readonly assistantClosed = createDeferred<void>();
  private readonly recording: DiscordRealtimeRecording;
  private lifecycle: {
    status: "inactive" | "starting" | "active" | "closing" | "stopped";
  } = { status: "inactive" };
  private policy: Omit<
    ReturnType<typeof resolveDiscordRealtimeSpeakerConfig>["sessionPolicy"],
    "autoRespondToAudio"
  > = {
    toolPolicy: "safe-read-only",
    consultToolsAllow: undefined,
    consultPolicy: "auto",
    wakeNamePolicy: "never",
    wakeNames: [],
    handlesAgentConsult: false,
  };
  private realtimeProviderId: string | undefined;
  private providerGenerationObserved = false;
  private providerContinuityEpoch = 0;
  private readonly captures = new Set<VoiceRealtimeSpeakerTurn>();
  private inputOpen = true;
  private closeCompletion: Promise<void> | undefined;
  private activeOperations = 0;
  private outputEnabled = true;
  private interruptResponseOnInputAudio = false;
  private selection: RealtimeVoiceSelectionInfo | undefined;
  private readonly inputIdleListeners = new Set<() => void>();
  private lastActivityAt = Date.now();
  private lastRealtimeError:
    | { message: string; suppressed: number; lastLoggedAt: number }
    | undefined;

  constructor(
    private readonly params: DiscordRealtimeSessionParams & {
      player: DiscordRealtimePlayer;
      sessionId: string;
      preparedProvider: ResolvedRealtimeVoiceProvider;
      standby?: boolean;
      conversationHistory?: readonly RealtimeVoiceTranscriptEntry[];
    },
  ) {
    this.outputEnabled = !params.standby;
    this.recording = new DiscordRealtimeRecording({
      entry: this.params.entry,
      isCurrent: () => this.retiredForIdle || this.lifecycle.status !== "stopped",
      warn: (message) => logger.warn(message),
    });
    this.harness = createRealtimeVoiceSessionHarness<AgentProxyConsultState>({
      talk: {
        sessionId: this.params.sessionId,
        mode: "realtime",
        transport: "gateway-relay",
        brain: "agent-consult",
      },
      talkPayloads: {
        turnStarted: discordRealtimeTalkPayload,
        turnEnded: discordRealtimeTalkPayload,
        inputAudioDelta: discordRealtimeTalkPayload,
        outputAudioStarted: discordRealtimeTalkPayload,
        outputAudioDelta: discordRealtimeTalkPayload,
        outputAudioDone: discordRealtimeTalkPayload,
      },
      forcedConsults: {
        limit: 16,
        nativeDedupeMs: 15_000,
        questionsMatch: matchRealtimeVoiceConsultQuestions,
      },
    });
    for (const item of params.conversationHistory ?? []) {
      this.harness.recordTranscript(item.role, item.text);
    }
    const context = {
      ...params,
      bridge: () => this.bridge,
      harness: this.harness,
      providerEpoch: () => this.providerContinuityEpoch,
      providerId: () => this.realtimeProviderId,
      realtimeConfig: () => this.realtimeConfig,
      stopped: () => this.isStopped(),
      wakeNamePolicy: () => this.policy.wakeNamePolicy,
    };
    this.playback = new DiscordRealtimePlayback({
      ...context,
      bridgeReady: () => this.isReady(),
      buildSpeakExactMessage: (text) =>
        buildRealtimeVoiceSpeakExactMessage({
          text,
          surfaceLabel: "the Discord voice channel",
        }),
      markProviderGenerationObserved: () => this.markProviderGenerationObserved(),
      recordingInput: () => this.responseInput ?? this.replyInputs.at(-1) ?? this.lastReplyInput,
      onAudibleOutput: () => {
        if (
          this.responseStartedAt === undefined &&
          !this.responseInput &&
          this.replyInputs.length
        ) {
          this.responseInput = this.replyInputs.at(-1);
          this.responseStartedAt = Date.now();
          this.inferredResponse = true;
        }
      },
      stopTerminally: () => {
        this.lifecycle.status = "stopped";
        this.assistantIsClosed = true;
        this.assistantClosed.resolve();
        this.consults.close();
      },
      wakeNameRequired: () => this.isWakeNameRequired(),
    });
    this.turns = new DiscordRealtimeTurns({
      ...context,
      getHumanParticipantCount: () => this.humanParticipantCount(),
      interruptRoomPlayback: () => {
        if (!this.playback.isBargeInEnabled() || !this.params.player.isActive()) {
          return false;
        }
        return this.params.player.handleBargeIn("active-speaker-audio");
      },
      onAcceptedTranscript: (text, speakerContext, providerEpoch, recordingInput) =>
        this.consults.handleAcceptedTranscript(text, speakerContext, providerEpoch, recordingInput),
      playback: this.playback,
      recordInputAudio: (audio) => this.harness.recordInputAudio(audio),
      wakeNames: () => this.policy.wakeNames,
    });
    this.consults = new DiscordRealtimeConsults({
      ...context,
      consultPolicy: () => this.policy.consultPolicy,
      consultToolPolicy: () => this.policy.toolPolicy,
      consultToolsAllow: () => this.policy.consultToolsAllow,
      debounceMs: () => this.realtimeConfig?.debounceMs,
      isAgentProxy: () => this.params.mode === "agent-proxy" && !this.policy.handlesAgentConsult,
      playback: this.playback,
      runAgentTurn: (turn) => this.trackOperation(() => this.params.runAgentTurn(turn)),
      turns: this.turns,
      usesRealtimeAgentHandoff: () =>
        this.params.mode === "bidi" || this.policy.toolPolicy !== "none",
    });
  }

  async connect(): Promise<void> {
    this.lifecycle.status = "starting";
    const {
      resolved,
      selection,
      sessionPolicy,
      instructions,
      interruptResponseOnInputAudio,
      bargeIn,
      minBargeInAudioEndMs,
      resolvedModel,
      resolvedVoice,
    } = resolveDiscordRealtimeSpeakerConfig({
      accountId: this.params.accountId,
      agentId: this.params.entry.route.agentId,
      cfg: this.params.cfg,
      realtimeConfig: this.realtimeConfig,
      isAgentProxy: this.params.mode === "agent-proxy",
      bootstrapContextInstructions: this.params.bootstrapContextInstructions,
      preparedProvider: this.params.preparedProvider,
      conversationHistory: this.params.conversationHistory,
    });
    this.realtimeProviderId = resolved.provider.id;
    this.selection = selection;
    const capabilities = resolved.capabilities;
    this.policy = sessionPolicy;
    this.interruptResponseOnInputAudio = interruptResponseOnInputAudio;
    const { toolPolicy, consultPolicy, autoRespondToAudio } = sessionPolicy;
    const usesRealtimeAgentHandoff = this.params.mode === "bidi" || toolPolicy !== "none";
    const onReady = () => {
      this.markProviderGenerationObserved();
      if (this.markLifecycleReady()) {
        this.playback.drainQueuedExactSpeechMessages();
      }
    };
    this.bridge = this.harness.createBridge({
      provider: resolved.provider,
      capabilities,
      cfg: this.params.cfg,
      agentId: this.params.entry.route.agentId,
      providerConfig: resolved.providerConfig,
      audioFormat: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
      instructions,
      autoRespondToAudio,
      interruptResponseOnInputAudio,
      markStrategy: "transport",
      ...(this.policy.handlesAgentConsult
        ? {
            runAgentConsult: (request) =>
              this.trackOperation(() => this.consults.runAgentConsult(request)),
          }
        : {}),
      tools: usesRealtimeAgentHandoff
        ? resolveRealtimeVoiceAgentConsultTools(
            toolPolicy,
            toolPolicy !== "none" ? [REALTIME_VOICE_AGENT_CONTROL_TOOL] : [],
          )
        : [],
      audioSink: {
        isOpen: () => !this.isStopped() && this.outputEnabled,
        sendAudio: (audio, metadata) => {
          if (this.outputEnabled) {
            this.playback.sendOutputAudio(audio, metadata);
          }
        },
        sendMark: (markName, acknowledge) => {
          if (acknowledge) {
            this.playback.sendOutputMark(acknowledge);
          } else {
            this.bridge?.acknowledgeMark(markName);
          }
        },
        getPlaybackState: () => this.playback.getPlaybackState(),
        clearAudio: () => {
          this.markProviderGenerationObserved();
          this.harness.flushOutput(() => this.playback.clearOutputAudio("provider-clear-audio"));
        },
      },
      onTranscript: (role, text, isFinal) => {
        if (this.lifecycle.status === "stopped") {
          return;
        }
        if (isFinal && role === "assistant") {
          this.playback.takeQueuedDirectAudio();
          const suppressed = this.playback.suppressDuplicateControlSpeech(text);
          if (!suppressed) {
            this.recordAssistantFinal(text);
          }
          if (this.inferredResponse && text.trim()) {
            this.inferredResponse = false;
            this.responseInput = undefined;
            this.responseStartedAt = undefined;
          }
        }
        if (this.lifecycle.status === "closing") {
          if (role === "user" && isFinal && text.trim()) {
            this.recordQuestionFinal(text.trim());
          }
          return;
        }
        this.markProviderGenerationObserved();
        if (role !== "user") {
          return;
        }
        if (!isFinal) {
          this.turns.handlePartialUserTranscript(text);
          return;
        }
        // A missing earlier final makes the oldest window unsafe for talkback ordering.
        const talkbackInput = this.pendingQuestions.at(-1);
        const questionInput = text.trim() ? this.recordQuestionFinal(text.trim()) : undefined;
        if (this.policy.handlesAgentConsult) {
          return;
        }
        void this.trackOperation(() =>
          this.turns.handleFinalUserTranscript(
            text,
            () => {
              if (!questionInput) {
                return;
              }
              const index = this.replyInputs.indexOf(questionInput);
              if (index >= 0) {
                this.replyInputs.splice(index, 1);
                this.lastReplyInput = questionInput;
              }
            },
            talkbackInput,
          ),
        ).catch((error: unknown) => this.logRealtimeError(formatErrorMessage(error)));
      },
      onToolCall: (event, session) => {
        if (this.isStopped()) {
          return undefined;
        }
        this.markProviderGenerationObserved();
        return this.trackOperation(() => this.consults.handleToolCall(event, session));
      },
      onReady,
      onEvent: (event) => {
        if (this.isStopped()) {
          return;
        }
        this.handleBridgeEvent(event);
        if (event.direction === "client" && event.type === "session.reconnect.ready") {
          onReady();
        }
      },
      onResponseDone: (outcome) => {
        if (this.isStopped()) {
          return;
        }
        this.markProviderGenerationObserved();
        if (outcome.status !== "completed" && this.responseInput) {
          const index = this.replyInputs.indexOf(this.responseInput);
          if (index >= 0) {
            this.replyInputs.splice(index, 1);
          }
        }
        this.responseInput = undefined;
        this.responseStartedAt = undefined;
        this.inferredResponse = false;
        this.playback.takeQueuedDirectAudio();
        this.playback.handleResponseDone(outcome);
        if (outcome.status === "cancelled") {
          logger.info(
            `discord voice: realtime model interrupt confirmed server:response.done status=cancelled${outcome.reason ? ` reason=${outcome.reason}` : ""}`,
          );
        } else if (outcome.status === "failed" || outcome.status === "incomplete") {
          this.logRealtimeError(outcome.message);
        }
      },
      onError: (error) => this.logRealtimeError(formatErrorMessage(error)),
      onClose: (reason) => {
        if (!this.isStopped()) {
          this.lifecycle.status = "stopped";
          this.assistantIsClosed = true;
          this.assistantClosed.resolve();
          this.params.onTerminalError(
            new Error(`Realtime provider closed unexpectedly: ${reason}`),
          );
        }
      },
    });
    if (this.isStopped()) {
      await this.close();
      return;
    }
    const humanParticipantCount = this.humanParticipantCount();
    logger.info(
      `discord voice: realtime bridge starting mode=${this.params.mode} provider=${resolved.provider.id} model=${resolvedModel ?? "default"} voice=${resolvedVoice ?? "default"} consultPolicy=${consultPolicy} toolPolicy=${toolPolicy} autoRespond=${autoRespondToAudio} wakeNamePolicy=${this.policy.wakeNamePolicy} requireWakeName=${this.isWakeNameRequired(humanParticipantCount)} humanParticipants=${humanParticipantCount} wakeNames=${this.policy.wakeNames.join(",") || "none"} interruptResponse=${interruptResponseOnInputAudio} bargeIn=${bargeIn} minBargeInAudioEndMs=${minBargeInAudioEndMs}`,
    );
    this.attachOutputAudioPort();
    await this.bridge.connect();
    if (!this.markLifecycleReady()) {
      await this.close();
      return;
    }
    this.markProviderGenerationObserved();
    this.playback.drainQueuedExactSpeechMessages();
    logger.info(
      `discord voice: realtime bridge ready mode=${this.params.mode} provider=${resolved.provider.id} model=${resolvedModel ?? "default"} voice=${resolvedVoice ?? "default"}`,
    );
  }

  close(disposition: RealtimeVoiceCloseDisposition | "idle" = "abort"): void | Promise<void> {
    if (this.lifecycle.status === "closing" || (!this.bridge && !this.inputOpen)) {
      return this.closeCompletion;
    }
    this.lifecycle.status = "closing";
    this.drain();
    this.flushSuppressedRealtimeErrors();
    this.consults.close(disposition === "detach");
    this.closingSpeechInput = this.playback.activeRecordingInput();
    this.playback.close(disposition === "detach");
    const finish = () => {
      const dispose = () => {
        this.closingSpeechInput = undefined;
        this.lifecycle.status = "stopped";
        if (!this.retiredForIdle) {
          this.assistantIsClosed = true;
          this.assistantClosed.resolve();
          this.providerContinuityEpoch += 1;
        }
        this.harness.close();
        this.turns.clear();
        this.bridge = null;
        this.realtimeProviderId = undefined;
      };
      if (disposition === "idle" && this.assistantTail) {
        this.retiredForIdle = true;
        dispose();
        void this.assistantTail.then(() => {
          this.retiredForIdle = false;
          this.recording.close();
        });
        return;
      }
      const recordingCompletion = this.recording.finish();
      this.assistantClosed.resolve();
      const assistantCompletion = this.assistantTail;
      if (recordingCompletion || assistantCompletion) {
        return Promise.all([recordingCompletion, assistantCompletion])
          .then(() => {})
          .finally(dispose);
      }
      dispose();
      return undefined;
    };
    let completion: void | Promise<void>;
    try {
      completion = this.bridge?.close(disposition === "detach" ? { disposition } : undefined);
    } catch (error) {
      completion = Promise.reject(toErrorObject(error, "Discord realtime provider cleanup failed"));
    }
    if (completion) {
      this.closeCompletion = completion.then(finish, async (error: unknown) => {
        this.logRealtimeError(formatErrorMessage(error));
        await finish();
        if (disposition === "detach") {
          throw error;
        }
      });
    } else {
      this.closeCompletion = finish();
    }
    return this.closeCompletion;
  }

  beginSpeakerTurn(
    context: VoiceRealtimeSpeakerContext,
    userId: string,
    recordingInput?: DiscordRealtimeRecordingInput,
  ): VoiceRealtimeSpeakerTurn {
    if (!this.inputOpen || this.isStopped()) {
      throw new Error("Discord realtime speaker input is closed");
    }
    const turn = this.turns.beginSpeakerTurn(context, userId);
    this.lastReplyInput = undefined;
    if (recordingInput) {
      this.recording.attach(recordingInput, { id: userId, label: context.speakerLabel });
    }
    let closed = false;
    const capture: VoiceRealtimeSpeakerTurn = {
      sendInputAudio: (audio, receipt) => {
        if (!closed) {
          recordingInput?.submit(receipt);
          if (!recordingInput?.captureEligible || !recordingInput.capture?.isCurrent()) {
            this.clearReplyInputs();
          } else if (!this.questionReady.has(recordingInput)) {
            // A busy room can delay playback beyond the next input.
            if (
              !this.responseInput &&
              this.replyInputs.length &&
              this.playback.takeQueuedDirectAudio()
            ) {
              this.responseInput = this.replyInputs.at(-1);
              this.inferredResponse = true;
            }
            if (
              this.replyInputs[0]?.capture !== undefined &&
              this.replyInputs[0].capture !== recordingInput.capture
            ) {
              this.clearReplyInputs();
            }
            this.questionReady.set(recordingInput, createDeferred<void>());
            this.replyInputs.push(recordingInput);
            this.pendingQuestions.push(recordingInput);
            if (this.replyInputs.length > 1000) {
              this.replyInputs.shift();
            }
            if (this.pendingQuestions.length > 1000) {
              this.pendingQuestions.shift();
            }
          }
          this.lastActivityAt = Date.now();
          turn.sendInputAudio(audio);
        }
      },
      close: (reason) => {
        if (closed) {
          return;
        }
        closed = true;
        this.captures.delete(capture);
        if (this.captures.size === 0) {
          for (const listener of this.inputIdleListeners) {
            listener();
          }
        }
        this.lastActivityAt = Date.now();
        try {
          if (reason === "incomplete-input") {
            recordingInput?.exclude();
            this.params.onTerminalError(new Error("Discord realtime received incomplete speech."));
          } else {
            turn.close();
          }
        } catch (error) {
          recordingInput?.exclude();
          throw error;
        } finally {
          recordingInput?.seal("audio");
        }
      },
    };
    this.captures.add(capture);
    return capture;
  }

  drain(): void {
    this.inputOpen = false;
    for (const capture of this.captures) {
      capture.close();
    }
  }

  releaseReasonBefore(cutoff: number): "idle" | "input-timeout" | undefined {
    const idle =
      this.lastActivityAt < cutoff &&
      this.captures.size === 0 &&
      this.activeOperations === 0 &&
      this.consults.isIdle() &&
      !this.playback.isOutputAudioActive() &&
      this.playback.retainedExactSpeechTexts().length === 0;
    if (!idle) {
      return undefined;
    }
    return this.turns.hasPendingSpeakerAudioContext() ? "input-timeout" : "idle";
  }

  notify(text: string): void {
    this.playback.enqueueExactSpeechMessage(text);
  }

  transferPendingSpeechTo(replacement: DiscordRealtimeSpeakerSession): void {
    const input = this.responseInput ?? this.replyInputs.at(-1) ?? this.lastReplyInput;
    this.playback.transferPendingSpeechTo({
      deliverRetainedSpeech: (text, original) => {
        replacement.playback.deliverRetainedSpeech(text, original ?? input);
      },
    });
  }

  readVoiceSelection(): RealtimeVoiceSelectionInfo {
    if (!this.selection || !this.isReady()) {
      throw new Error("Discord voice connection is not ready");
    }
    return {
      ...this.selection,
      voices: [...this.selection.voices],
    };
  }

  snapshotConversation(): RealtimeVoiceTranscriptEntry[] {
    const history: RealtimeVoiceTranscriptEntry[] = [];
    let bytes = 0;
    for (const item of this.harness.transcript.slice(-16).toReversed()) {
      const entry = { ...item, text: sliceUtf16Safe(item.text, 0, 800) };
      const size = Buffer.byteLength(
        JSON.stringify(entry).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e"),
        "utf8",
      );
      if (bytes + size > 8_000) {
        break;
      }
      history.unshift(entry);
      bytes += size;
    }
    return history;
  }

  conversationCheckpoint(): RealtimeVoiceTranscriptEntry | undefined {
    return this.harness.transcript.at(-1);
  }

  activateOutput(): void {
    this.outputEnabled = true;
    this.playback.activateOutputAudioPort();
  }

  private attachOutputAudioPort(): void {
    const provider = this.bridge?.bridge;
    if (
      this.policy.wakeNamePolicy === "never" &&
      provider?.outputAudioMode === "continuous" &&
      provider.setAudioOutputPort
    ) {
      provider.setAudioOutputPort(this.playback.createOutputAudioPort(this.outputEnabled));
    }
  }

  hasActiveInput(): boolean {
    return this.captures.size > 0;
  }

  async waitForInputIdle(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.hasActiveInput()) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        this.inputIdleListeners.delete(finish);
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        this.inputIdleListeners.delete(finish);
        reject(toErrorObject(signal?.reason, "Discord voice change cancelled"));
      };
      this.inputIdleListeners.add(finish);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  private clearReplyInputs(): void {
    for (const input of this.pendingQuestions) {
      this.questionReady.get(input)?.resolve();
    }
    this.lastReplyInput = undefined;
    this.responseInput = undefined;
    this.responseStartedAt = undefined;
    this.inferredResponse = false;
    this.replyInputs.length = 0;
    this.pendingQuestions.length = 0;
  }

  private recordQuestionFinal(text: string): DiscordRealtimeRecordingInput | undefined {
    this.recording.transcript(text, this.pendingQuestions);
    const input = this.pendingQuestions.shift();
    if (input) {
      this.questionReady.get(input)?.resolve();
    }
    return input;
  }

  private recordAssistantFinal(text: string): void {
    const input =
      this.closingSpeechInput ??
      this.playback.activeRecordingInput() ??
      this.responseInput ??
      this.replyInputs.at(-1) ??
      this.lastReplyInput;
    const capture = input?.capture;
    const trimmed = text.trim();
    if (
      this.assistantIsClosed ||
      !this.outputEnabled ||
      !trimmed ||
      !input?.captureEligible ||
      !capture?.isCurrent()
    ) {
      return;
    }
    const bytes = Buffer.byteLength(trimmed);
    if (this.assistantPending >= 1_000 || bytes > 1024 * 1024 - this.assistantBytes) {
      logger.warn("discord voice: assistant transcript backlog exceeded");
      return;
    }
    const startedAt = this.responseStartedAt;
    const providerEpoch = this.providerContinuityEpoch;
    const index = this.replyInputs.indexOf(input);
    if (index >= 0) {
      this.replyInputs.splice(0, index + 1);
    }
    this.lastReplyInput = input;
    this.assistantPending += 1;
    this.assistantBytes += bytes;
    const publish = async () => {
      if (!input.complete) {
        await Promise.race([input.whenComplete(), this.assistantClosed.promise]);
        if (!input.complete) {
          return;
        }
      }
      const question = this.questionReady.get(input);
      if (input.unavailable && question) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            question.promise,
            this.assistantClosed.promise,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 500);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      const stored = input.participantWrite;
      if (stored && (await stored) === "discarded" && input.unavailable) {
        return;
      }
      if (
        this.assistantIsClosed ||
        (!this.retiredForIdle && this.lifecycle.status === "stopped") ||
        this.providerContinuityEpoch !== providerEpoch ||
        !input.captureEligible ||
        !capture.isCurrent()
      ) {
        return;
      }
      const publication = Promise.resolve(
        publishRecordingUtterance(
          capture,
          this.params.entry,
          { id: "assistant", label: "Assistant" },
          { text: trimmed, startedAt },
        ),
      );
      await publication;
    };
    const tail = (this.assistantTail ? this.assistantTail.then(publish) : publish())
      .catch(() => logger.warn("discord voice: assistant transcript publication failed"))
      .finally(() => {
        this.assistantPending -= 1;
        this.assistantBytes -= bytes;
        if (this.assistantTail === tail) {
          this.assistantTail = undefined;
        }
      });
    this.assistantTail = tail;
  }

  private async trackOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.activeOperations += 1;
    try {
      return await operation();
    } finally {
      this.activeOperations -= 1;
      this.lastActivityAt = Date.now();
    }
  }

  canReceiveDuringPlayback(): boolean {
    return (
      this.bridge?.bridge.outputAudioMode === "continuous" ||
      this.interruptResponseOnInputAudio ||
      this.playback.isBargeInEnabled()
    );
  }

  private get realtimeConfig(): DiscordRealtimeVoiceConfig {
    return this.params.discordConfig.voice?.realtime;
  }

  private isStopped(): boolean {
    return this.lifecycle.status === "closing" || this.lifecycle.status === "stopped";
  }

  private isReady(): boolean {
    return this.lifecycle.status === "active";
  }

  private markLifecycleReady(): boolean {
    if (this.isStopped()) {
      return false;
    }
    this.lifecycle.status = "active";
    return true;
  }

  private humanParticipantCount(): number {
    return this.params.getHumanParticipantCount?.() ?? 0;
  }

  private isWakeNameRequired(humanParticipantCount = this.humanParticipantCount()): boolean {
    return isRealtimeVoiceWakeNameRequired(this.policy.wakeNamePolicy, humanParticipantCount);
  }

  private handleBridgeEvent(event: RealtimeVoiceBridgeEvent): void {
    if (
      !(event.direction === "client" && event.type === "session.continuity.reset") &&
      !event.type.endsWith("audio.delta") &&
      event.type !== "output_audio.rtp"
    ) {
      this.markProviderGenerationObserved();
    }
    if (event.direction === "client" && event.type === "session.continuity.reset") {
      this.resetProviderContinuity(event.type);
    }
    if (event.direction === "server" && event.type === "response.created") {
      this.inferredResponse = false;
      this.responseStartedAt = Date.now();
      this.responseInput = this.replyInputs.at(-1);
      this.playback.beginResponse();
    }
    if (event.direction === "server" && event.type === "input_audio_buffer.speech_started") {
      this.turns.resetPartialWakeNameTracking();
    }
    const info = formatRealtimeInfoLog(event);
    if (info) {
      logger.info(info);
    }
  }

  private markProviderGenerationObserved(): void {
    this.lastActivityAt = Date.now();
    this.providerGenerationObserved = true;
  }

  private resetProviderContinuity(reason: string): void {
    if (!this.providerGenerationObserved) {
      return;
    }
    this.providerGenerationObserved = false;
    if (this.lifecycle.status === "active") {
      this.lifecycle.status = "starting";
    }
    this.providerContinuityEpoch += 1;
    this.clearReplyInputs();
    this.recording.close();
    this.consults.resetProviderContinuity();
    this.turns.resetProviderContinuity();
    this.playback.resetProviderContinuity(reason);
  }

  private logRealtimeError(message: string): void {
    const now = Date.now();
    if (
      this.lastRealtimeError?.message === message &&
      now - this.lastRealtimeError.lastLoggedAt < DISCORD_REALTIME_DUPLICATE_ERROR_SUPPRESS_MS
    ) {
      this.lastRealtimeError.suppressed += 1;
      return;
    }
    this.flushSuppressedRealtimeErrors();
    this.lastRealtimeError = { message, suppressed: 0, lastLoggedAt: now };
    logger.warn(`discord voice: realtime error: ${message}`);
  }

  private flushSuppressedRealtimeErrors(): void {
    if (!this.lastRealtimeError || this.lastRealtimeError.suppressed === 0) {
      return;
    }
    logger.warn(
      `discord voice: suppressed ${this.lastRealtimeError.suppressed} duplicate realtime errors: ${this.lastRealtimeError.message}`,
    );
    this.lastRealtimeError.suppressed = 0;
  }
}
