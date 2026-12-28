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
  type DiscordReplySource,
} from "./realtime-recording.js";
import { resolveDiscordRealtimeSpeakerConfig } from "./realtime-speaker-config.js";
import { DiscordRealtimeTurns } from "./realtime-turns.js";
import type { DiscordVoiceTranscriptCapture } from "./recording-types.js";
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
  private recordingOrigin: DiscordVoiceTranscriptCapture | null | undefined;
  private noticeCapture: DiscordVoiceTranscriptCapture | null | undefined;
  private readonly pendingQuestions: DiscordRealtimeRecordingInput[] = [];
  private readonly questionReady = new WeakMap<
    DiscordRealtimeRecordingInput,
    ReturnType<typeof createDeferred<void>>
  >();
  private latestInput: DiscordRealtimeRecordingInput | undefined;
  private unansweredInput: DiscordRealtimeRecordingInput | undefined;
  private responseInput: DiscordRealtimeRecordingInput | undefined;
  private responseStartedAt: number | undefined;
  private responseCapture: DiscordVoiceTranscriptCapture | null | undefined;
  private responseSource: DiscordReplySource | undefined;
  private responseItem: string | undefined;
  private inferredResponse = false;
  private assistantTail?: { capture: DiscordVoiceTranscriptCapture; done: Promise<void> };
  private assistantPending = 0;
  private assistantBytes = 0;
  private retiredForIdle = false;
  private recordingDrainRequested = false;
  private assistantIsClosed = false;
  private assistantClosed = createDeferred<void>();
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
      speechSource: () => this.speechSource(),
      onAudibleOutput: (itemId) => {
        const startsResponse =
          this.responseStartedAt === undefined
            ? this.unansweredInput !== undefined || this.playback.awaitsSpeechResponse
            : this.inferredResponse &&
              itemId !== this.responseItem &&
              (this.playback.awaitsSpeechResponse || this.unansweredInput !== this.responseInput);
        if (startsResponse) {
          this.responseInput = this.unansweredInput;
          this.responseItem = itemId;
          this.observeResponseStart();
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
      onAcceptedTranscript: (text, speakerContext, providerEpoch, source) =>
        this.consults.handleAcceptedTranscript(text, speakerContext, providerEpoch, source),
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
      acceptedSource: () => this.acceptedSource(),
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
          const suppressed = this.playback.suppressDuplicateControlSpeech(text);
          if (!suppressed) {
            this.recordAssistantFinal(text);
          }
          if (this.inferredResponse && text.trim()) {
            this.inferredResponse = false;
            this.responseInput = undefined;
            this.responseStartedAt = undefined;
            this.responseSource = undefined;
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
        if (text.trim()) {
          this.recordQuestionFinal(text.trim());
        }
        if (this.policy.handlesAgentConsult) {
          return;
        }
        const source = this.acceptedSource();
        void this.trackOperation(() => this.turns.handleFinalUserTranscript(text, source)).catch(
          (error: unknown) => this.logRealtimeError(formatErrorMessage(error)),
        );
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
        this.responseInput = undefined;
        this.responseStartedAt = undefined;
        this.responseCapture = undefined;
        this.responseSource = undefined;
        this.responseItem = undefined;
        this.inferredResponse = false;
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
    this.playback.close(disposition === "detach");
    const finish = () => {
      const dispose = () => {
        this.lifecycle.status = "stopped";
        this.assistantIsClosed = true;
        this.providerContinuityEpoch += 1;
        this.harness.close();
        this.turns.clear();
        this.bridge = null;
        this.realtimeProviderId = undefined;
      };
      if (disposition === "idle" && this.assistantTail && !this.recordingDrainRequested) {
        this.retiredForIdle = true;
        dispose();
        return this.assistantTail.done.then(async () => {
          await this.recording.finish();
          this.retiredForIdle = false;
        });
      }
      const recordingCompletion = this.recording.finish();
      this.assistantClosed.resolve();
      const assistantCompletion = this.assistantTail?.done;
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
    if (recordingInput) {
      this.recording.attach(recordingInput, { id: userId, label: context.speakerLabel });
    }
    let closed = false;
    const capture: VoiceRealtimeSpeakerTurn = {
      sendInputAudio: (audio, receipt) => {
        if (!closed) {
          recordingInput?.submit(receipt);
          this.noteRecordingOrigin(receipt?.capture ?? null);
          if (recordingInput && !this.questionReady.has(recordingInput)) {
            this.questionReady.set(recordingInput, createDeferred<void>());
            this.pendingQuestions.push(recordingInput);
            if (this.pendingQuestions.length > 1000) {
              this.pendingQuestions.shift();
            }
            this.latestInput = recordingInput;
            this.unansweredInput = recordingInput;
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

  drainRetiredRecording(): void {
    this.recordingDrainRequested = true;
    if (this.retiredForIdle) {
      this.assistantClosed.resolve();
      void this.recording.finish();
    }
  }

  /** Explicit transcripts stop reuses the leave drain while the conversation stays open. */
  drainRecording(capture: DiscordVoiceTranscriptCapture): Promise<unknown> | undefined {
    const recording = this.recording.finishFor(capture);
    if (this.assistantTail?.capture !== capture) {
      return recording || undefined;
    }
    this.assistantClosed.resolve();
    if (!this.isStopped()) {
      this.assistantClosed = createDeferred<void>();
    }
    return Promise.all([recording, this.assistantTail.done]);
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
    const source = this.speechSource();
    this.noticeCapture =
      this.noticeCapture === undefined || this.noticeCapture === source.capture
        ? source.capture
        : null;
    this.playback.enqueueExactSpeechMessage(text, source);
  }

  canReuseForCapture(capture: DiscordVoiceTranscriptCapture | undefined): boolean {
    return (
      (this.noticeCapture === undefined || this.noticeCapture === (capture ?? null)) &&
      (this.recordingOrigin === undefined || this.recordingOrigin === (capture ?? null))
    );
  }

  transferPendingSpeechTo(replacement: DiscordRealtimeSpeakerSession): void {
    this.playback.transferPendingSpeechTo({
      deliverRetainedSpeech: (text, source) => {
        if (this.recordingOrigin !== undefined) {
          replacement.noteRecordingOrigin(this.recordingOrigin);
        }
        replacement.playback.deliverRetainedSpeech(text, source);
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

  private noteRecordingOrigin(capture: DiscordVoiceTranscriptCapture | null): void {
    this.recordingOrigin =
      this.recordingOrigin === undefined || this.recordingOrigin === capture ? capture : null;
  }

  private resetRecordingBinding(): void {
    for (const input of this.pendingQuestions) {
      this.questionReady.get(input)?.resolve();
    }
    this.pendingQuestions.length = 0;
    this.recordingOrigin = undefined;
    this.latestInput = undefined;
    this.unansweredInput = undefined;
    this.responseInput = undefined;
    this.responseStartedAt = undefined;
    this.responseCapture = undefined;
    this.responseSource = undefined;
    this.responseItem = undefined;
    this.inferredResponse = false;
  }

  private acceptedSource(): DiscordReplySource {
    return { capture: this.recordingOrigin ?? null, input: this.latestInput };
  }

  private speechSource(): DiscordReplySource {
    const live = this.params.entry.transcripts ?? null;
    const heardOther = this.recordingOrigin !== undefined && this.recordingOrigin !== live;
    return { capture: heardOther ? null : live, input: this.latestInput };
  }

  private observeResponseStart(): void {
    this.responseStartedAt = Date.now();
    this.responseCapture = this.params.entry.transcripts ?? null;
    this.responseSource = this.playback.claimSpeechSource();
  }

  private recordQuestionFinal(text: string): void {
    this.recording.transcript(text, this.pendingQuestions);
    const input = this.pendingQuestions.shift();
    if (input) {
      this.questionReady.get(input)?.resolve();
    }
  }

  private recordAssistantFinal(text: string): void {
    const trimmed = text.trim();
    if (this.assistantIsClosed || !this.outputEnabled || !trimmed) {
      return;
    }
    const open = this.responseStartedAt !== undefined;
    const ownsAudio = this.playback.ownsResponseAudio;
    if (!open && ownsAudio) {
      this.responseSource ??= this.playback.claimSpeechSource();
    }
    const bound = this.responseSource;
    const hint = bound || (open && ownsAudio) ? undefined : this.playback.speechSourceHint();
    const observedInput =
      this.responseStartedAt === undefined ? this.latestInput : this.responseInput;
    const input = bound?.input ?? observedInput;
    const throughInput = this.recording.inputBoundary;
    const acceptedWrite = input?.participantWrite;
    const observedCapture = hint ? hint.capture : this.responseCapture;
    const sameCapture = observedCapture === undefined || observedCapture === this.recordingOrigin;
    const capture = bound ? bound.capture : sameCapture ? this.recordingOrigin : null;
    if (!capture?.isCurrent() || capture.stopping) {
      return;
    }
    const bytes = Buffer.byteLength(trimmed);
    if (this.assistantPending >= 1_000 || bytes > 1024 * 1024 - this.assistantBytes) {
      logger.warn("discord voice: assistant transcript backlog exceeded");
      return;
    }
    const startedAt = this.responseStartedAt;
    if (input === this.unansweredInput) {
      this.unansweredInput = undefined;
    }
    this.assistantPending += 1;
    this.assistantBytes += bytes;
    const released = this.assistantClosed.promise;
    const publish = async () => {
      if (input && !input.complete) {
        await Promise.race([input.whenComplete(), released]);
      }
      const question = input && this.questionReady.get(input);
      if (input?.complete && input.unavailable && question) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            question.promise,
            released,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 500);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      const pending = input?.participantWrite;
      const write = pending && pending.throughInput <= throughInput ? pending : acceptedWrite;
      if (write) {
        await write.done;
      }
      if (capture.isCurrent()) {
        await publishRecordingUtterance(
          capture,
          this.params.entry,
          { id: "assistant", label: "Assistant" },
          { text: trimmed, startedAt },
        );
      }
    };
    const previous = this.assistantTail;
    const tail = (previous?.capture === capture ? previous.done.then(publish) : publish())
      .catch(() => logger.warn("discord voice: assistant transcript publication failed"))
      .finally(() => {
        this.assistantPending -= 1;
        this.assistantBytes -= bytes;
        if (this.assistantTail?.done === tail) {
          this.assistantTail = undefined;
        }
      });
    this.assistantTail = { capture, done: tail };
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
      const audibleSource = this.inferredResponse ? this.responseSource : undefined;
      this.inferredResponse = false;
      this.observeResponseStart();
      this.responseSource ??= audibleSource;
      this.responseInput = this.latestInput;
      this.playback.beginResponse();
    }
    if (event.direction === "server" && event.type === "tool.call.cancelled" && event.itemId) {
      this.playback.cancelExpectedResponse(event.itemId);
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
    this.resetRecordingBinding();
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
