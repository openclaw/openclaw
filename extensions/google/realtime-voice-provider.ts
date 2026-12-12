import { randomUUID } from "node:crypto";
import {
  ActivityHandling,
  Behavior,
  EndSensitivity,
  type FunctionDeclaration,
  type FunctionResponse,
  FunctionResponseScheduling,
  type LiveConnectConfig,
  type LiveServerContent,
  type LiveServerMessage,
  type LiveServerToolCall,
  Modality,
  type RealtimeInputConfig,
  type Session,
  StartSensitivity,
  TurnCoverage,
} from "@google/genai";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { materializeErrorStack } from "openclaw/plugin-sdk/error-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/provider-onboard";
import type {
  RealtimeVoiceAudioFormat,
  RealtimeVoiceBridge,
  RealtimeVoiceBrowserSession,
  RealtimeVoiceBrowserSessionCreateRequest,
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceProviderConfig,
  RealtimeVoiceProviderPlugin,
  RealtimeVoiceRole,
  RealtimeVoiceTool,
  RealtimeVoiceToolResultOptions,
  RealtimeVoiceBargeInOptions,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  createRealtimeVoiceAudioQueue,
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  realtimeVoiceAudioDurationMs,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import { warn } from "openclaw/plugin-sdk/runtime-env";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import {
  asBoolean,
  asFiniteNumber,
  asOptionalRecord,
  asSafeIntegerInRange,
  isRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";
import { canonicalizeGoogleProviderBase64 } from "./base64.js";
import { resolveGoogleEnvApiKey } from "./gemini-auth.js";
import { createGoogleGenAI } from "./google-genai-runtime.js";
import {
  GOOGLE_REALTIME_INPUT_SAMPLE_RATE,
  GoogleLiveInputAudio,
} from "./realtime-voice-input-audio.js";
import { buildGoogleRealtimeSystemInstruction } from "./realtime-voice-language.js";
import {
  GOOGLE_REALTIME_DEFAULT_MODEL,
  GOOGLE_REALTIME_VOICE_METADATA,
  isGemini4LiveModel,
  isGoogleLiveTranslateModel,
  withGoogleLiveCapabilities,
} from "./realtime-voice-metadata.js";
import {
  buildGoogleLiveInterruptTurn,
  buildThinkingConfig,
  emitsCompleteInputTranscripts,
  endsTurnOnAudioStreamEnd,
  isGemini31LiveModel,
  isResponseDone,
  modelSupportsToolResultContinuation,
  supportsAsyncFunctionCalling,
  supportsClientContentInterrupt,
  usesGemini4BackgroundReasoning,
} from "./realtime-voice-model-contract.js";
import { GoogleLiveOutputAudio } from "./realtime-voice-output-audio.js";
import { GoogleLivePendingCalls } from "./realtime-voice-tool-calls.js";

const GOOGLE_REALTIME_DEFAULT_VOICE = "Kore";
const GOOGLE_REALTIME_DEFAULT_API_VERSION = "v1beta";
const DEFAULT_AUDIO_STREAM_END_SILENCE_MS = 500;
const GOOGLE_REALTIME_BROWSER_SESSION_TTL_MS = 30 * 60 * 1000;
const GOOGLE_REALTIME_BROWSER_NEW_SESSION_TTL_MS = 60 * 1000;
const GOOGLE_REALTIME_RECONNECT_MAX_ATTEMPTS = 3;
const GOOGLE_REALTIME_RECONNECT_BASE_DELAY_MS = 250;
const GOOGLE_REALTIME_RECONNECT_MAX_DELAY_MS = 2_000;
const GOOGLE_REALTIME_MAX_TOOL_CALL_IDS = 1_024;
const GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSES = 1_024;
const GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSE_BYTES = 1024 * 1024;
const GOOGLE_REALTIME_MAX_PENDING_TRANSCRIPT_BYTES = 256 * 1024;
const GOOGLE_REALTIME_TRANSCRIPT_OVERFLOW_MESSAGE =
  "Google Live transcript exceeded the 256 KiB UTF-8 pending buffer limit";
// Google Live requires a leading letter/underscore and caps function names at 128 characters.
const GOOGLE_REALTIME_TOOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;

type GoogleRealtimeSensitivity = "low" | "high";
type GoogleRealtimeThinkingLevel = "minimal" | "low" | "medium" | "high";
type GoogleRealtimeActivityHandling = "start-of-activity-interrupts" | "no-interruption";
type GoogleRealtimeTurnCoverage = "only-activity" | "all-input" | "audio-activity-and-all-video";

const START_SENSITIVITY = {
  high: StartSensitivity.START_SENSITIVITY_HIGH,
  low: StartSensitivity.START_SENSITIVITY_LOW,
} satisfies Record<GoogleRealtimeSensitivity, StartSensitivity>;
const END_SENSITIVITY = {
  high: EndSensitivity.END_SENSITIVITY_HIGH,
  low: EndSensitivity.END_SENSITIVITY_LOW,
} satisfies Record<GoogleRealtimeSensitivity, EndSensitivity>;
const ACTIVITY_HANDLING = {
  "start-of-activity-interrupts": ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
  "no-interruption": ActivityHandling.NO_INTERRUPTION,
} satisfies Record<GoogleRealtimeActivityHandling, ActivityHandling>;
const TURN_COVERAGE = {
  "only-activity": TurnCoverage.TURN_INCLUDES_ONLY_ACTIVITY,
  "all-input": TurnCoverage.TURN_INCLUDES_ALL_INPUT,
  "audio-activity-and-all-video": TurnCoverage.TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO,
} satisfies Record<GoogleRealtimeTurnCoverage, TurnCoverage>;

type GoogleRealtimeVoiceProviderConfig = Partial<ReturnType<typeof normalizeProviderConfig>>;

type GoogleRealtimeLiveConfig = GoogleRealtimeVoiceProviderConfig & {
  apiKey: string;
  instructions?: string;
  language?: string;
  tools?: RealtimeVoiceTool[];
};

type GoogleRealtimeVoiceBridgeConfig = RealtimeVoiceBridgeCreateRequest & GoogleRealtimeLiveConfig;
type GoogleLiveTranscription = NonNullable<LiveServerContent["inputTranscription"]>;
type GoogleLiveTranscriptAccumulator = {
  text: string;
  byteCount: number;
};

function asSensitivity(value: unknown): GoogleRealtimeSensitivity | undefined {
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  return normalized === "low" || normalized === "high" ? normalized : undefined;
}

function asThinkingLevel(value: unknown): GoogleRealtimeThinkingLevel | undefined {
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  return normalized === "minimal" ||
    normalized === "low" ||
    normalized === "medium" ||
    normalized === "high"
    ? normalized
    : undefined;
}

function asActivityHandling(value: unknown): GoogleRealtimeActivityHandling | undefined {
  const normalized = normalizeOptionalString(value)?.toLowerCase().replaceAll("_", "-");
  switch (normalized) {
    case "start-of-activity-interrupts":
    case "start-of-activity-interrupt":
    case "interrupt":
    case "interrupts":
      return "start-of-activity-interrupts";
    case "no-interruption":
    case "no-interruptions":
    case "none":
      return "no-interruption";
    default:
      return undefined;
  }
}

function asTurnCoverage(value: unknown): GoogleRealtimeTurnCoverage | undefined {
  const normalized = normalizeOptionalString(value)?.toLowerCase().replaceAll("_", "-");
  switch (normalized) {
    case "only-activity":
    case "turn-includes-only-activity":
      return "only-activity";
    case "all-input":
    case "turn-includes-all-input":
      return "all-input";
    case "audio-activity-and-all-video":
    case "turn-includes-audio-activity-and-all-video":
      return "audio-activity-and-all-video";
    default:
      return undefined;
  }
}

// Talk, Meet and Voice Call pass provider-owned settings to this boundary.
const googleLive4SettingsSchema = z.object({
  proactiveVideo: z.boolean().optional(),
  targetLanguageCode: z
    .string()
    .trim()
    .min(1)
    .refine((tag) => {
      try {
        return Intl.getCanonicalLocales(tag).length === 1;
      } catch {
        return false;
      }
    }, "Expected a BCP-47 language tag")
    .optional(),
  echoTargetLanguage: z.boolean().optional(),
  translationInstruction: z.string().trim().min(1).optional(),
});

function normalizeProviderConfig(config: RealtimeVoiceProviderConfig, cfg?: OpenClawConfig) {
  const providers = asOptionalRecord(config.providers);
  const raw = asOptionalRecord(providers?.google) ?? asOptionalRecord(config.google) ?? config;
  return {
    ...googleLive4SettingsSchema.parse(raw),
    apiKey: normalizeResolvedSecretInputString({
      value: raw.apiKey ?? cfg?.models?.providers?.google?.apiKey,
      path: "plugins.entries.voice-call.config.realtime.providers.google.apiKey",
    }),
    model: normalizeOptionalString(raw.model),
    voice: normalizeOptionalString(raw.speakerVoice) ?? normalizeOptionalString(raw.voice),
    temperature: asFiniteNumber(raw.temperature),
    apiVersion: normalizeOptionalString(raw.apiVersion),
    prefixPaddingMs: asSafeIntegerInRange(raw.prefixPaddingMs, { min: 0 }),
    silenceDurationMs: asSafeIntegerInRange(raw.silenceDurationMs, { min: 0 }),
    startSensitivity: asSensitivity(raw.startSensitivity),
    endSensitivity: asSensitivity(raw.endSensitivity),
    activityHandling: asActivityHandling(raw.activityHandling),
    turnCoverage: asTurnCoverage(raw.turnCoverage),
    automaticActivityDetectionDisabled: asBoolean(raw.automaticActivityDetectionDisabled),
    enableAffectiveDialog: asBoolean(raw.enableAffectiveDialog),
    sessionResumption: asBoolean(raw.sessionResumption),
    contextWindowCompression: asBoolean(raw.contextWindowCompression),
    thinkingLevel: asThinkingLevel(raw.thinkingLevel),
    thinkingBudget: asSafeIntegerInRange(raw.thinkingBudget, { min: -1, max: 24_576 }),
  };
}

function buildRealtimeInputConfig(
  config: GoogleRealtimeLiveConfig,
): RealtimeInputConfig | undefined {
  const startSensitivity = config.startSensitivity
    ? START_SENSITIVITY[config.startSensitivity]
    : undefined;
  const endSensitivity = config.endSensitivity ? END_SENSITIVITY[config.endSensitivity] : undefined;
  const activityHandling = config.activityHandling
    ? ACTIVITY_HANDLING[config.activityHandling]
    : undefined;
  const turnCoverage = config.turnCoverage ? TURN_COVERAGE[config.turnCoverage] : undefined;
  const automaticActivityDetection = {
    ...(config.automaticActivityDetectionDisabled !== undefined
      ? { disabled: config.automaticActivityDetectionDisabled }
      : {}),
    ...(startSensitivity ? { startOfSpeechSensitivity: startSensitivity } : {}),
    ...(endSensitivity ? { endOfSpeechSensitivity: endSensitivity } : {}),
    ...(config.prefixPaddingMs !== undefined ? { prefixPaddingMs: config.prefixPaddingMs } : {}),
    ...(config.silenceDurationMs !== undefined
      ? { silenceDurationMs: config.silenceDurationMs }
      : {}),
  };
  const realtimeInputConfig = {
    ...(Object.keys(automaticActivityDetection).length > 0 ? { automaticActivityDetection } : {}),
    ...(activityHandling ? { activityHandling } : {}),
    ...(turnCoverage ? { turnCoverage } : {}),
  };
  return Object.keys(realtimeInputConfig).length > 0 ? realtimeInputConfig : undefined;
}

function buildFunctionDeclarations(
  tools: RealtimeVoiceTool[] | undefined,
  allowNonBlocking: boolean,
  requireNonBlocking: boolean,
): FunctionDeclaration[] {
  const declarations: FunctionDeclaration[] = [];
  let omitted = 0;
  for (const tool of tools ?? []) {
    try {
      const name = tool.name;
      if (typeof name !== "string" || !GOOGLE_REALTIME_TOOL_NAME_RE.test(name)) {
        omitted += 1;
        continue;
      }
      // Live preview models honor the OpenAPI `parameters` field; the SDK normalizes
      // our lowercase JSON Schema types before sending the mutually exclusive field.
      const declaration: FunctionDeclaration = {
        name,
        description: tool.description,
        parameters: tool.parameters as unknown as FunctionDeclaration["parameters"],
      };
      if (
        requireNonBlocking ||
        (allowNonBlocking && name === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME)
      ) {
        declaration.behavior = Behavior.NON_BLOCKING;
      }
      declarations.push(declaration);
    } catch {
      omitted += 1;
    }
  }
  if (omitted > 0) {
    warn(`google realtime: omitted ${omitted} tool definition(s) with unsupported names`);
  }
  return declarations;
}

function buildGoogleLiveConnectConfig(
  config: GoogleRealtimeLiveConfig,
  model: string,
): LiveConnectConfig {
  const translating = isGoogleLiveTranslateModel(model);
  const voice = config.voice ?? (translating ? undefined : GOOGLE_REALTIME_DEFAULT_VOICE);
  const audioConfig = {
    responseModalities: [Modality.AUDIO],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    ...(voice
      ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } }
      : {}),
  };
  if (translating) {
    // Translation is an audio stream, not an assistant. Do not send the host's
    // persona, reply-language hint, tools or implicit preset voice.
    return {
      ...audioConfig,
      translationConfig: {
        targetLanguageCode: config.targetLanguageCode ?? "en",
        echoTargetLanguage: config.echoTargetLanguage ?? false,
      },
      ...(config.translationInstruction
        ? { systemInstruction: config.translationInstruction }
        : {}),
    };
  }
  // SDK 2.32 forwards the complete proactivity object; its type predates the video flag.
  const proactivity =
    isGemini4LiveModel(model) && config.proactiveVideo === true
      ? { proactiveAudio: true, proactiveVideo: true }
      : undefined;
  if (proactivity && config.turnCoverage === "only-activity") {
    throw new Error(
      "Google Live proactiveVideo requires turnCoverage audio-activity-and-all-video or all-input",
    );
  }
  const functionDeclarations = buildFunctionDeclarations(
    config.tools,
    supportsAsyncFunctionCalling(model),
    usesGemini4BackgroundReasoning(model, config),
  );
  const realtimeInputConfig = buildRealtimeInputConfig(
    proactivity
      ? { ...config, turnCoverage: config.turnCoverage ?? "audio-activity-and-all-video" }
      : config,
  );
  const thinkingConfig = buildThinkingConfig(config, model);
  return {
    ...audioConfig,
    ...(proactivity ? { proactivity } : {}),
    ...(config.temperature !== undefined && config.temperature > 0
      ? { temperature: config.temperature }
      : {}),
    systemInstruction: buildGoogleRealtimeSystemInstruction(config.instructions, config.language),
    ...(functionDeclarations.length > 0 ? { tools: [{ functionDeclarations }] } : {}),
    ...(realtimeInputConfig ? { realtimeInputConfig } : {}),
    ...(!isGemini31LiveModel(model) &&
    !isGemini4LiveModel(model) &&
    config.enableAffectiveDialog !== undefined
      ? { enableAffectiveDialog: config.enableAffectiveDialog }
      : {}),
    ...(thinkingConfig ? { thinkingConfig } : {}),
  };
}

function isMulawSilence(audio: Buffer): boolean {
  // G.711 mu-law encodes both positive and negative zero.
  return audio.length > 0 && audio.every((sample) => sample === 0xff || sample === 0x7f);
}

function isPcm16Silence(audio: Buffer): boolean {
  const samples = Math.floor(audio.length / 2);
  if (samples === 0) {
    return false;
  }
  for (let i = 0; i < samples; i += 1) {
    if (audio.readInt16LE(i * 2) !== 0) {
      return false;
    }
  }
  return true;
}

function formatGoogleLiveCloseEvent(
  event:
    | {
        code?: number;
        reason?: string;
        wasClean?: boolean;
      }
    | undefined,
): string {
  if (!event) {
    return "code=unknown reason=unknown";
  }
  const code = event.code ?? "unknown";
  const reason = event.reason?.trim() || "none";
  const clean = event.wasClean !== undefined ? ` clean=${event.wasClean}` : "";
  return `code=${code} reason=${reason}${clean}`;
}

type GoogleLiveConnectionAttempt = {
  promise: Promise<void>;
  cancel: () => void;
};

type GooglePendingToolResponse = {
  payload: FunctionResponse;
  byteLength: number;
  /** Host call this is the answer of; it is addressed to the waiting provider ids on flush. */
  answerOf?: string;
};

class GoogleRealtimeVoiceBridge implements RealtimeVoiceBridge {
  readonly outputAudioMode: "continuous" | "response";
  // Live has no response.created: serverContent or toolCall simply arrives, also after
  // turnComplete (tool-result scheduling, background reasoning, client-content turns).
  readonly announcesResponseStart = false;
  readonly supportsToolResultContinuation: boolean;
  readonly supportsToolResultSuppression = false;

  private session: Session | null = null;
  private connected = false;
  private setupCompleteReceived = false;
  private sessionConfigured = false;
  private intentionallyClosed = false;
  // Native reconnect keeps the already accepted FIFO prefix stable.
  private readonly pendingAudio = createRealtimeVoiceAudioQueue("reject-newest");
  private readonly inputAudio: GoogleLiveInputAudio;
  private readonly outputAudio: GoogleLiveOutputAudio;
  private consecutiveSilenceBytes = 0;
  private audioStreamEnded = false;
  private responseInterrupted = false;
  private pendingCalls = new GoogleLivePendingCalls(this.sendToolResponse.bind(this));
  private seenFunctionCallIds = new Set<string>();
  private pendingToolResponses: GooglePendingToolResponse[] = [];
  private pendingToolResponseBytes = 0;
  private readonly audioFormat: RealtimeVoiceAudioFormat;
  private readonly model: string;
  private resumptionHandle: string | undefined;
  private resumingSession = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private hasConnectedSession = false;
  private continuityResetEmitted = false;
  private terminalError: Error | undefined;
  private closeNotified = false;
  private connectionOwner: GoogleLiveConnectionAttempt | undefined;
  private connectAttempt: GoogleLiveConnectionAttempt | undefined;
  // Google can interleave independent input/output transcripts, so each role
  // owns its own in-progress byte budget until its protocol boundary or cleanup.
  private readonly pendingTranscripts: Record<RealtimeVoiceRole, GoogleLiveTranscriptAccumulator> =
    {
      user: { text: "", byteCount: 0 },
      assistant: { text: "", byteCount: 0 },
    };

  constructor(private readonly config: GoogleRealtimeVoiceBridgeConfig) {
    this.audioFormat = config.audioFormat ?? REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ;
    this.inputAudio = new GoogleLiveInputAudio(this.audioFormat);
    this.outputAudio = new GoogleLiveOutputAudio(this.audioFormat, config);
    this.model = config.model ?? GOOGLE_REALTIME_DEFAULT_MODEL;
    this.outputAudioMode = isGoogleLiveTranslateModel(this.model) ? "continuous" : "response";
    this.supportsToolResultContinuation = modelSupportsToolResultContinuation(this.model, config);
  }

  async connect(): Promise<void> {
    if (this.terminalError) {
      throw this.terminalError;
    }
    if (this.session) {
      return;
    }
    if (this.connectAttempt) {
      return this.connectAttempt.promise;
    }
    const cancelled = createDeferred();
    const attempt: GoogleLiveConnectionAttempt = {
      promise: cancelled.promise,
      cancel: cancelled.resolve,
    };
    this.connectionOwner = attempt;
    this.connectAttempt = attempt;
    const connection = this.connectOwned(attempt);
    attempt.promise = Promise.race([connection, cancelled.promise]).finally(() => {
      if (this.connectAttempt === attempt) {
        this.connectAttempt = undefined;
      }
    });
    return attempt.promise;
  }

  private async connectOwned(attempt: GoogleLiveConnectionAttempt): Promise<void> {
    this.intentionallyClosed = false;
    this.closeNotified = false;
    this.setupCompleteReceived = false;
    this.sessionConfigured = false;
    this.consecutiveSilenceBytes = 0;
    this.audioStreamEnded = false;
    const resumesExistingSession =
      this.config.sessionResumption !== false && Boolean(this.resumptionHandle);
    this.resumingSession = resumesExistingSession;
    if (!resumesExistingSession) {
      this.inputAudio.reset();
      this.outputAudio.reset();
      this.responseInterrupted = false;
      this.resetToolCallOwnership();
    }
    const ai = createGoogleGenAI({
      apiKey: this.config.apiKey,
      httpOptions: {
        apiVersion:
          isGemini4LiveModel(this.model) || isGoogleLiveTranslateModel(this.model)
            ? GOOGLE_REALTIME_DEFAULT_API_VERSION
            : (this.config.apiVersion ?? GOOGLE_REALTIME_DEFAULT_API_VERSION),
      },
    });

    try {
      const session = await ai.live.connect({
        model: this.model,
        config: {
          ...buildGoogleLiveConnectConfig(this.config, this.model),
          ...(this.config.sessionResumption === false
            ? {}
            : {
                sessionResumption: this.resumptionHandle ? { handle: this.resumptionHandle } : {},
              }),
          ...(this.config.contextWindowCompression === false
            ? {}
            : { contextWindowCompression: { slidingWindow: {} } }),
        },
        callbacks: {
          onopen: () => {
            if (this.connectionOwner !== attempt) {
              return;
            }
            this.connected = true;
            this.maybeActivateSession();
          },
          onmessage: (message) => {
            if (this.connectionOwner !== attempt) {
              return;
            }
            this.handleMessage(message);
          },
          onerror: (event) => {
            if (this.connectionOwner !== attempt) {
              return;
            }
            const error =
              event.error instanceof Error
                ? event.error
                : new Error(
                    typeof event.message === "string" ? event.message : "Google Live API error",
                  );
            this.config.onError?.(error);
          },
          onclose: (event) => {
            if (this.connectionOwner !== attempt) {
              return;
            }
            this.connectionOwner = undefined;
            this.cancelConnectAttempt(attempt);
            this.connected = false;
            this.setupCompleteReceived = false;
            this.sessionConfigured = false;
            this.session = null;
            if (this.terminalError) {
              this.notifyClose("error");
              return;
            }
            if (this.intentionallyClosed) {
              this.notifyClose("completed");
              return;
            }
            const closeDetails = formatGoogleLiveCloseEvent(event);
            if (this.scheduleReconnect(closeDetails)) {
              return;
            }
            this.resetToolCallOwnership();
            // Transport failure is not an utterance boundary. Preserve transcript
            // fragments across reconnects and finalize only when recovery is exhausted.
            this.flushPendingTranscripts();
            this.config.onError?.(
              new Error(`Google Live session closed after reconnect attempts: ${closeDetails}`),
            );
            this.notifyClose("error");
          },
        },
      });
      if (this.connectionOwner !== attempt) {
        session.close();
        return;
      }
      this.session = session;
      this.hasConnectedSession = true;
      this.maybeActivateSession();
    } catch (error) {
      if (this.connectionOwner === attempt) {
        this.connectionOwner = undefined;
        this.connected = false;
        this.setupCompleteReceived = false;
        this.sessionConfigured = false;
        const session = this.session;
        this.session = null;
        session?.close();
      }
      throw error;
    }
  }

  sendAudio(audio: Buffer): void {
    if (this.terminalError || this.intentionallyClosed || this.closeNotified) {
      return;
    }
    if (!this.session || !this.connected || !this.sessionConfigured) {
      this.pendingAudio.enqueue(audio);
      return;
    }
    // Only silence that may end the audio stream counts; 3.8 needs every silent frame.
    const silent = endsTurnOnAudioStreamEnd(this.model) && this.isSilence(audio);
    if (silent && this.audioStreamEnded) {
      return;
    }

    this.inputAudio.send(this.session, audio);

    if (!silent) {
      this.consecutiveSilenceBytes = 0;
      this.audioStreamEnded = false;
      return;
    }

    this.consecutiveSilenceBytes += audio.length;
    const silenceMs = realtimeVoiceAudioDurationMs(this.audioFormat, this.consecutiveSilenceBytes);
    const silenceThresholdMs = this.config.silenceDurationMs ?? DEFAULT_AUDIO_STREAM_END_SILENCE_MS;
    if (!this.audioStreamEnded && silenceMs >= silenceThresholdMs) {
      this.inputAudio.flush(this.session);
      this.session.sendRealtimeInput({ audioStreamEnd: true });
      this.audioStreamEnded = true;
    }
  }

  setMediaTimestamp(_ts: number): void {}

  handleBargeIn(options?: RealtimeVoiceBargeInOptions): void {
    if (!supportsClientContentInterrupt(this.model)) {
      return;
    }
    if (!this.session || !this.connected || !this.sessionConfigured) {
      return;
    }
    if (options?.audioPlaybackActive !== true && options?.force !== true) {
      return;
    }
    try {
      this.session.sendClientContent(buildGoogleLiveInterruptTurn());
    } catch (error) {
      this.config.onError?.(
        error instanceof Error ? error : new Error("Google Live barge-in interrupt failed"),
      );
    }
  }

  sendUserMessage(text: string): void {
    if (isGoogleLiveTranslateModel(this.model)) {
      return;
    }
    const normalized = text.trim();
    if (!normalized || !this.session || !this.connected || !this.sessionConfigured) {
      return;
    }
    // The model may answer this turn with a call of its own, even an identical one.
    this.pendingCalls.closeToRepeats();
    if (isGemini31LiveModel(this.model)) {
      this.session.sendRealtimeInput({ text: normalized });
      return;
    }
    this.session.sendClientContent({
      turns: [{ role: "user", parts: [{ text: normalized }] }],
      turnComplete: true,
    });
  }

  triggerGreeting(instructions?: string): void {
    const greetingPrompt =
      instructions?.trim() || "Start the call now. Greet the caller naturally and keep it brief.";
    this.sendUserMessage(greetingPrompt);
  }

  private rejectToolResult(error: Error): never {
    this.config.onError?.(error);
    throw error;
  }

  submitToolResult(
    callId: string,
    result: unknown,
    options?: RealtimeVoiceToolResultOptions,
  ): void {
    const name = this.pendingCalls.name(callId);
    if (!name) {
      if (this.seenFunctionCallIds.has(callId)) {
        return;
      }
      this.rejectToolResult(
        new Error(
          `Google Live function response is missing a matching function call for ${callId}`,
        ),
      );
    }
    const isConsultTool = name === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME;
    if (options?.willContinue === true && !this.supportsToolResultContinuation) {
      this.rejectToolResult(
        new Error(`Google Live model ${this.model} does not support continuing tool responses`),
      );
    }
    const wrapsResult = !result || typeof result !== "object" || Array.isArray(result);
    const functionResponse: FunctionResponse = {
      id: callId,
      name,
      response: wrapsResult ? { output: result } : (result as Record<string, unknown>),
    };
    if (isConsultTool && this.supportsToolResultContinuation) {
      functionResponse.scheduling = FunctionResponseScheduling.WHEN_IDLE;
      if (options?.willContinue === true) {
        functionResponse.willContinue = true;
      }
    } else if (options?.willContinue === true) {
      this.rejectToolResult(
        new Error(
          `Google Live continuation is only supported for ${REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME}`,
        ),
      );
    }

    let serializedResponse: string;
    let normalizedResponse: FunctionResponse;
    try {
      serializedResponse = JSON.stringify(functionResponse);
      normalizedResponse = JSON.parse(serializedResponse) as FunctionResponse;
      if (
        !isRecord(normalizedResponse.response) ||
        (wrapsResult && !Object.hasOwn(normalizedResponse.response, "output"))
      ) {
        throw new Error("Google Live function response is missing required JSON output");
      }
    } catch (cause) {
      this.rejectToolResult(
        new Error("Google Live function response result is not JSON-serializable", { cause }),
      );
    }

    try {
      this.pendingCalls.submit(callId, normalizedResponse, options?.willContinue !== true);
    } catch (error) {
      const sendError =
        error instanceof Error ? error : new Error("Failed to send Google Live function response");
      if (this.session && (!this.resumingSession || this.sessionConfigured)) {
        this.config.onError?.(sendError);
      } else {
        this.failConnection(sendError);
      }
      throw sendError;
    }
  }

  acknowledgeMark(_markName?: string): void {}

  close(): void {
    const hadConnection = Boolean(
      this.connectionOwner || this.connectAttempt || this.session || this.reconnectTimer,
    );
    try {
      if (this.session && this.isConnected()) {
        this.inputAudio.flush(this.session);
      }
    } finally {
      const session = this.detachSession({ clearInputAudio: true });
      session?.close();
      if (hadConnection) {
        this.notifyClose("completed");
      }
    }
  }

  private detachSession({ clearInputAudio }: { clearInputAudio: boolean }): Session | null {
    this.intentionallyClosed = true;
    this.connected = false;
    this.setupCompleteReceived = false;
    this.sessionConfigured = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (clearInputAudio) {
      this.pendingAudio.clear();
      this.consecutiveSilenceBytes = 0;
      this.audioStreamEnded = false;
    }
    this.resetToolCallOwnership();
    this.flushPendingTranscripts();
    const owner = this.connectionOwner;
    this.connectionOwner = undefined;
    this.cancelConnectAttempt(owner);
    const session = this.session;
    this.session = null;
    return session;
  }

  isConnected(): boolean {
    return this.connected && this.sessionConfigured;
  }

  private isSilence(audio: Buffer): boolean {
    return this.audioFormat.encoding === "pcm16" ? isPcm16Silence(audio) : isMulawSilence(audio);
  }

  private handleMessage(message: LiveServerMessage): void {
    this.captureSessionLifecycle(message);
    if (message.setupComplete) {
      this.handleSetupComplete();
    }
    this.pendingCalls.observe(message);
    if (message.serverContent) {
      this.handleServerContent(message.serverContent);
    }
    if (message.toolCall && !isGoogleLiveTranslateModel(this.model)) {
      this.handleToolCall(message.toolCall);
    }
    if (message.toolCallCancellation) {
      this.handleToolCallCancellation(message.toolCallCancellation.ids);
    }
    if (message.setupComplete) {
      // Apply cancellation and tool facts from the same server message before
      // setup activation flushes responses retained across a resumable reconnect.
      this.maybeActivateSession();
    }
  }

  private captureSessionLifecycle(message: LiveServerMessage): void {
    const update = message.sessionResumptionUpdate;
    if (update?.resumable === false) {
      this.resumptionHandle = undefined;
    } else if (update?.resumable && update.newHandle) {
      this.resumptionHandle = update.newHandle;
    }
    if (message.goAway?.timeLeft) {
      this.config.onError?.(new Error(`Google Live session goAway: ${message.goAway.timeLeft}`));
    }
  }

  private handleSetupComplete(): void {
    if (!this.setupCompleteReceived) {
      // setupComplete proves Google selected a new server session. A later
      // continuity loss therefore owns a new reset generation.
      if (this.continuityResetEmitted) {
        this.config.onEvent?.({ direction: "server", type: "session.created" });
      }
      this.continuityResetEmitted = false;
    }
    this.setupCompleteReceived = true;
  }

  private maybeActivateSession(): void {
    // The SDK delivers setupComplete before Live.connect() returns its Session.
    // Readiness requires both facts or queued audio can be drained without a transport.
    if (this.sessionConfigured || !this.connected || !this.setupCompleteReceived || !this.session) {
      return;
    }
    this.sessionConfigured = true;
    this.reconnectAttempts = 0;
    if (!this.flushPendingToolResponses()) {
      return;
    }
    this.resumingSession = false;
    for (const chunk of this.pendingAudio.drain()) {
      this.sendAudio(chunk);
    }
    this.config.onReady?.();
  }

  private handleServerContent(content: LiveServerContent): void {
    if (content.interrupted) {
      this.responseInterrupted = true;
      this.outputAudio.reset();
      this.config.onClearAudio("barge-in");
    }

    if (content.inputTranscription) {
      if (!this.appendTranscript("user", content.inputTranscription)) {
        return;
      }
    }

    if (content.outputTranscription) {
      // Keep requested outputAudioTranscription canonical; modelTurn text has no turn identity.
      if (!this.appendTranscript("assistant", content.outputTranscription)) {
        return;
      }
    }

    for (const part of content.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) {
        const canonicalAudio = canonicalizeGoogleProviderBase64(part.inlineData.data);
        if (!canonicalAudio) {
          this.failConnection(new Error("Google Live stream returned malformed base64 audio data"));
          return;
        }
        this.outputAudio.play(Buffer.from(canonicalAudio, "base64"), part.inlineData.mimeType);
      }
    }
    if (content.generationComplete || content.interrupted || content.turnComplete) {
      if (this.responseInterrupted) {
        this.outputAudio.reset();
      } else {
        this.outputAudio.flush();
      }
      this.flushPendingTranscript("assistant");
    }
    const done = isResponseDone(
      this.model,
      content.interactionStatus,
      this.responseInterrupted,
      this.config,
    );
    if (content.turnComplete && done) {
      const status = this.responseInterrupted ? "cancelled" : "completed";
      this.responseInterrupted = false;
      this.config.onResponseDone?.({ status });
    }
  }

  private appendTranscript(role: RealtimeVoiceRole, transcript: GoogleLiveTranscription): boolean {
    // Live 3.1, 3.8 and 4 emit complete input utterances without the optional finished flag.
    const completeInput = role === "user" && emitsCompleteInputTranscripts(this.model);
    if (transcript.text) {
      const pending = this.pendingTranscripts[role],
        bytes = Buffer.byteLength(transcript.text, "utf8");
      if (pending.byteCount + bytes > GOOGLE_REALTIME_MAX_PENDING_TRANSCRIPT_BYTES) {
        this.resetPendingTranscripts();
        this.failConnection(new Error(GOOGLE_REALTIME_TRANSCRIPT_OVERFLOW_MESSAGE));
        return false;
      }
      pending.text += transcript.text;
      pending.byteCount += bytes;
      if (!completeInput) {
        this.emitTranscript(role, transcript.text, false);
      }
    }
    if (transcript.finished || completeInput) {
      this.flushPendingTranscript(role);
    }
    return true;
  }

  private flushPendingTranscript(role: RealtimeVoiceRole): void {
    const completeText = this.pendingTranscripts[role].text.trim();
    this.pendingTranscripts[role] = { text: "", byteCount: 0 };
    if (completeText) {
      this.emitTranscript(role, completeText, true);
    }
  }

  private emitTranscript(role: RealtimeVoiceRole, text: string, isFinal: boolean): void {
    try {
      this.config.onTranscript?.(role, text, isFinal);
    } catch (error) {
      try {
        this.config.onError?.(
          error instanceof Error ? error : new Error("Google Live transcript callback failed"),
        );
      } catch {
        // Consumer callback failures must not abort provider cleanup.
      }
    }
  }

  private flushPendingTranscripts(): void {
    this.flushPendingTranscript("user");
    this.flushPendingTranscript("assistant");
  }

  private resetPendingTranscripts(): void {
    this.responseInterrupted = false;
    this.pendingTranscripts.user = { text: "", byteCount: 0 };
    this.pendingTranscripts.assistant = { text: "", byteCount: 0 };
  }

  private failConnection(error: Error): void {
    if (this.terminalError) {
      return;
    }
    materializeErrorStack(error);
    this.terminalError = error;
    const session = this.detachSession({ clearInputAudio: false });
    try {
      this.config.onError?.(error);
    } finally {
      try {
        session?.close();
      } finally {
        this.notifyClose("error");
      }
    }
  }

  private notifyClose(reason: "completed" | "error"): void {
    if (this.closeNotified) {
      return;
    }
    this.pendingAudio.clear();
    this.inputAudio.reset();
    this.outputAudio.reset();
    this.responseInterrupted = false;
    this.closeNotified = true;
    this.config.onClose?.(reason);
  }

  private cancelConnectAttempt(attempt: GoogleLiveConnectionAttempt | undefined): void {
    if (!attempt) {
      return;
    }
    if (this.connectAttempt === attempt) {
      this.connectAttempt = undefined;
    }
    attempt.cancel();
  }

  private handleToolCall(toolCall: LiveServerToolCall): void {
    for (const call of toolCall.functionCalls ?? []) {
      const name = call.name?.trim();
      if (!name) {
        continue;
      }
      const callId = call.id?.trim() || `google-live-${randomUUID()}`;
      if (this.seenFunctionCallIds.has(callId)) {
        continue;
      }
      // The Live protocol defines no replay window, so dropping old IDs could execute
      // a very late duplicate. End an extreme session instead of weakening dedupe.
      if (this.seenFunctionCallIds.size >= GOOGLE_REALTIME_MAX_TOOL_CALL_IDS) {
        this.failConnection(new Error("Google Live tool-call session limit exceeded"));
        return;
      }
      this.seenFunctionCallIds.add(callId);
      const hostCall = { itemId: callId, callId, name, args: call.args ?? {} };
      // An identical consult call rides along with a working first one or gets its fresh answer.
      if (!this.pendingCalls.receive(callId, name, hostCall.args, this.session)) {
        this.config.onToolCall?.(hostCall);
      }
    }
  }

  private sendToolResponse(response: FunctionResponse, answerOf?: string): boolean {
    const session = this.session;
    if (session && (!this.resumingSession || this.sessionConfigured)) {
      session.sendToolResponse({ functionResponses: [response] });
      return true;
    }
    this.queueToolResponseForReconnect(response, answerOf);
    return false;
  }

  private handleToolCallCancellation(ids: string[] | undefined): void {
    for (const rawId of ids ?? []) {
      const callId = rawId.trim();
      if (!callId) {
        continue;
      }
      const hostCallId = this.pendingCalls.cancel(callId);
      this.removePendingToolResponses(callId, hostCallId);
      if (!hostCallId) {
        continue;
      }
      // Provider cancellation invalidates any late consumer result for this call ID.
      this.config.onEvent?.({
        direction: "server",
        type: "tool.call.cancelled",
        itemId: hostCallId,
      });
    }
  }

  private resetToolCallOwnership(): void {
    this.pendingCalls.clear();
    this.seenFunctionCallIds.clear();
    this.pendingToolResponses = [];
    this.pendingToolResponseBytes = 0;
  }

  private queueToolResponseForReconnect(payload: FunctionResponse, answerOf?: string): void {
    const payloadBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    if (
      this.pendingToolResponses.length >= GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSES ||
      this.pendingToolResponseBytes + payloadBytes > GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSE_BYTES
    ) {
      throw new Error("Google Live reconnect tool-response buffer limit exceeded");
    }
    this.pendingToolResponses.push({ payload, byteLength: payloadBytes, answerOf });
    this.pendingToolResponseBytes += payloadBytes;
  }

  private removePendingToolResponses(callId: string, cancelledHostCallId?: string): void {
    const retained: GooglePendingToolResponse[] = [];
    for (const response of this.pendingToolResponses) {
      const { answerOf, payload } = response;
      // A queued answer stays while any call id waits: on flush it goes to those that still do.
      if (answerOf === undefined ? payload.id === callId : answerOf === cancelledHostCallId) {
        this.pendingToolResponseBytes -= response.byteLength;
      } else {
        retained.push(response);
      }
    }
    this.pendingToolResponses = retained;
  }

  private flushPendingToolResponses(): boolean {
    const session = this.session;
    if (!session) {
      return false;
    }
    try {
      while (this.pendingToolResponses.length > 0) {
        const response = this.pendingToolResponses[0];
        if (!response) {
          break;
        }
        if (response.answerOf === undefined) {
          session.sendToolResponse({ functionResponses: [response.payload] });
        } else {
          this.pendingCalls.sendQueuedAnswer(response.answerOf, response.payload);
        }
        this.pendingToolResponses.shift();
        this.pendingToolResponseBytes -= response.byteLength;
      }
      return true;
    } catch (error) {
      this.failConnection(
        error instanceof Error
          ? error
          : new Error("Failed to flush Google Live function responses"),
      );
      return false;
    }
  }

  private scheduleReconnect(closeDetails: string): boolean {
    if (this.reconnectAttempts >= GOOGLE_REALTIME_RECONNECT_MAX_ATTEMPTS) {
      return false;
    }
    const canResumeSession =
      this.config.sessionResumption !== false && Boolean(this.resumptionHandle);
    if (this.hasConnectedSession && !canResumeSession && !this.continuityResetEmitted) {
      // A non-resumable close ends the provider generation immediately. Reset
      // consumers before backoff so stale work cannot finish into the replacement.
      this.continuityResetEmitted = true;
      this.resetPendingTranscripts();
      this.resetToolCallOwnership();
      this.config.onEvent?.({
        direction: "client",
        type: "session.continuity.reset",
      });
    }
    const attempt = ++this.reconnectAttempts;
    const delayMs = Math.min(
      GOOGLE_REALTIME_RECONNECT_MAX_DELAY_MS,
      GOOGLE_REALTIME_RECONNECT_BASE_DELAY_MS * 2 ** (attempt - 1),
    );
    this.config.onError?.(
      new Error(
        `Google Live session closed unexpectedly (${closeDetails}); reconnecting ${attempt}/${GOOGLE_REALTIME_RECONNECT_MAX_ATTEMPTS} in ${delayMs}ms`,
      ),
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.intentionallyClosed) {
        return;
      }
      this.connect().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.config.onError?.(error instanceof Error ? error : new Error(message));
        if (!this.scheduleReconnect(`connect failed: ${message}`)) {
          this.resetToolCallOwnership();
          this.flushPendingTranscripts();
          this.notifyClose("error");
        }
      });
    }, delayMs);
    return true;
  }
}

async function createGoogleRealtimeBrowserSession(
  req: RealtimeVoiceBrowserSessionCreateRequest,
): Promise<RealtimeVoiceBrowserSession> {
  const providerConfig = normalizeProviderConfig(req.providerConfig);
  const prefixPaddingMs = asSafeIntegerInRange(req.prefixPaddingMs, { min: 0 });
  const silenceDurationMs = asSafeIntegerInRange(req.silenceDurationMs, { min: 0 });
  const config = {
    ...providerConfig,
    ...(prefixPaddingMs !== undefined ? { prefixPaddingMs } : {}),
    ...(silenceDurationMs !== undefined ? { silenceDurationMs } : {}),
  };
  const apiKey = config.apiKey || resolveGoogleEnvApiKey();
  if (!apiKey) {
    throw new Error("Google Gemini API key missing");
  }
  const model = req.model ?? config.model ?? GOOGLE_REALTIME_DEFAULT_MODEL;
  const voice =
    req.voice ??
    config.voice ??
    (isGoogleLiveTranslateModel(model) ? undefined : GOOGLE_REALTIME_DEFAULT_VOICE);
  const apiVersion =
    isGemini4LiveModel(model) || isGoogleLiveTranslateModel(model) ? "v1beta" : "v1alpha";
  const liveConfig = buildGoogleLiveConnectConfig(
    { ...config, apiKey, voice, instructions: req.instructions, tools: req.tools },
    model,
  );
  const nowMs = Date.now();
  const expireTime = new Date(nowMs + GOOGLE_REALTIME_BROWSER_SESSION_TTL_MS).toISOString();
  const newSessionExpiresAtMs = nowMs + GOOGLE_REALTIME_BROWSER_NEW_SESSION_TTL_MS;
  const newSessionExpireTime = new Date(newSessionExpiresAtMs).toISOString();
  const ai = createGoogleGenAI({
    apiKey,
    httpOptions: {
      apiVersion,
      timeout: 30_000,
    },
  });
  const token = await ai.authTokens.create({
    config: {
      uses: 1,
      expireTime,
      newSessionExpireTime,
      liveConnectConstraints: {
        model,
        config: liveConfig,
      },
    },
  });
  const clientSecret = token.name?.trim();
  if (!clientSecret) {
    throw new Error("Google Live browser session did not return an ephemeral token");
  }

  return {
    provider: "google",
    transport: "provider-websocket",
    protocol: "google-live-bidi",
    clientSecret,
    websocketUrl: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${apiVersion}.GenerativeService.BidiGenerateContentConstrained`,
    audio: {
      inputEncoding: "pcm16",
      inputSampleRateHz: GOOGLE_REALTIME_INPUT_SAMPLE_RATE,
      outputEncoding: "pcm16",
      outputSampleRateHz: 24_000,
    },
    initialMessage: {
      setup: {
        model: model.startsWith("models/") ? model : `models/${model}`,
        generationConfig: {
          responseModalities: [Modality.AUDIO],
          // The direct client also needs the negotiated tool-response mode. The token locks it.
          ...(isGemini4LiveModel(model) && liveConfig.thinkingConfig
            ? { thinkingConfig: liveConfig.thinkingConfig }
            : {}),
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    },
    model,
    ...(voice ? { voice } : {}),
    expiresAt: newSessionExpiresAtMs,
  };
}

export function buildGoogleRealtimeVoiceProvider(): RealtimeVoiceProviderPlugin {
  const resolveConfig: NonNullable<RealtimeVoiceProviderPlugin["resolveConfig"]> = ({
    cfg,
    rawConfig,
  }) => normalizeProviderConfig(rawConfig, cfg);
  const isConfigured: RealtimeVoiceProviderPlugin["isConfigured"] = ({ providerConfig }) =>
    Boolean(normalizeProviderConfig(providerConfig).apiKey || resolveGoogleEnvApiKey());
  return withGoogleLiveCapabilities({
    ...GOOGLE_REALTIME_VOICE_METADATA,
    // Retained for public synchronous SDK calls through 2026-12-31.
    resolveConfig,
    isConfigured,
    resolveConfigAsync: async (context) => resolveConfig(context),
    isConfiguredAsync: async (context) => isConfigured(context),
    createBridge: (req) => {
      const config = normalizeProviderConfig(req.providerConfig);
      const apiKey = config.apiKey || resolveGoogleEnvApiKey();
      if (!apiKey) {
        throw new Error("Google Gemini API key missing");
      }
      return new GoogleRealtimeVoiceBridge({
        ...req,
        ...config,
        ...(isGoogleLiveTranslateModel(config.model ?? "")
          ? { sessionResumption: false, contextWindowCompression: false }
          : {}),
        apiKey,
      });
    },
    createBrowserSession: createGoogleRealtimeBrowserSession,
  });
}
