import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import { loadSettings } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { registerChatDictationEnglish } from "../../i18n/locales/en-chat-dictation.ts";
import { bytesToBase64 } from "../../lib/bytes-base64.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import type { GatewaySpeechPlayback } from "../../lib/speech-playback.ts";
import { showToast } from "../../lib/toast.ts";
import type { ComposerDictationRecoveryTarget } from "./composer-dictation-recovery.ts";
import {
  floatToG711Ulaw,
  measureRealtimeTalkAudioFrame,
  RealtimeTalkMediaStreamMeter,
  RealtimeTalkPcmInputPump,
} from "./talk/audio.ts";
import { describeRealtimeTalkInputError, RealtimeTalkInputOwner } from "./talk/input.ts";
import { RealtimeTalkLevelSignal } from "./talk/level.ts";

registerEnglishCatalog(registerChatDictationEnglish);

const FINAL_TRANSCRIPT_MAX_WAIT_MS = 10_000;
const DICTATION_ENCODING = "g711_ulaw";
const DICTATION_SAMPLE_RATE_HZ = 8000;
const DICTATION_FIRST_FRAME_SAMPLES = 256;
const DICTATION_RELAY_PACKET_SAMPLES = 4096;

type DictationSessionResult = {
  sessionId: string;
  transcriptionSessionId?: string;
  recoverDraft?: true;
  audio?: {
    inputEncoding?: unknown;
    inputSampleRateHz?: unknown;
  };
};

type ComposerDictationSessionCallbacks = {
  onError: (message: string, preservesText: boolean) => void | (() => void);
  onLevel?: (level: number) => void;
  onTranscriptChange: () => void;
  onReady: () => void;
  onSilence?: () => void;
};

function eventPayload(frame: GatewayEventFrame) {
  if (frame.event !== "talk.event" || !frame.payload || typeof frame.payload !== "object") {
    return null;
  }
  return asOptionalObjectRecord(frame.payload) ?? null;
}

function formatDictationError(error: unknown): string {
  if (error instanceof DOMException) {
    return describeRealtimeTalkInputError(error);
  }
  return formatUiError(error);
}

export class ComposerDictationCommits {
  private readonly sessions = new Set<ComposerDictationSession>();
  private tail: Promise<unknown> = Promise.resolve();
  readonly place = placeComposerDictation;

  get size(): number {
    return this.sessions.size;
  }

  get transcribing(): boolean {
    return [...this.sessions].some((session) => !session.recovery || session.retrying);
  }

  get recovery(): ComposerDictationSession | undefined {
    return [...this.sessions].find((session) => session.recovery);
  }

  retireRecoveries(): void {
    for (const session of this.sessions) {
      if (session.recovery) {
        this.sessions.delete(session);
        void session.cancel().catch(() => undefined);
      }
    }
  }

  has(session: ComposerDictationSession): boolean {
    return this.sessions.has(session);
  }

  add(
    session: ComposerDictationSession,
    deliver: (transcript: string) => boolean | "deferred" | Promise<boolean | "deferred">,
    result = session.finish(true),
  ): Promise<boolean | "deferred"> {
    const previous = this.tail;
    this.sessions.add(session);
    const settled = result
      .catch(() => "")
      .then(async (transcript) => {
        await previous;
        session.retrying = false;
        if (!this.sessions.has(session)) {
          return false;
        }
        session.recovery = !transcript && session.hasRecording ? session : undefined;
        try {
          return await deliver(transcript);
        } finally {
          if (!session.recovery) {
            this.sessions.delete(session);
          }
        }
      })
      .catch(() => false);
    this.tail = settled;
    return settled;
  }

  markGatewayDisconnected(): boolean {
    let recovering = false;
    for (const session of this.sessions) {
      session.markGatewayDisconnected();
      recovering ||= Boolean(session.recoveryRecordingId);
    }
    return recovering;
  }

  retire(preserveRecovery = false, recording?: ComposerDictationSession): void {
    for (const session of this.sessions) {
      if (!recording || recording === session) {
        this.sessions.delete(session);
        void session.cancel(preserveRecovery).catch(() => undefined);
      }
    }
  }
}

type DictationSelection = { start: number; end: number; value: string };

function insertComposerDictation(
  { value, start: selectionStart, end: selectionEnd }: DictationSelection,
  transcript: string,
  maxLength = -1,
): { value: string; caret: number } {
  const spoken = transcript.trim();
  if (!spoken) {
    return { value, caret: selectionEnd };
  }
  const start = Math.max(0, Math.min(selectionStart, value.length));
  const end = Math.max(start, Math.min(selectionEnd, value.length));
  const before = value.slice(0, start);
  const after = value.slice(end);
  const leadingSpace = before && !/\s$/.test(before) && !/^\s|^[,.;:!?)]/.test(spoken) ? " " : "";
  const trailingSpace =
    after && !/^\s|^[,.;:!?)]/.test(after) && !/[\s([{]$/.test(spoken) ? " " : "";
  const replacement = `${leadingSpace}${spoken}${trailingSpace}`;
  const inserted =
    maxLength < 0
      ? replacement
      : truncateUtf16Safe(replacement, maxLength - before.length - after.length);
  return {
    value: `${before}${inserted}${after}`,
    caret: before.length + inserted.length,
  };
}

export function placeComposerDictation(
  transcript: string,
  captured: DictationSelection | null,
  live: DictationSelection & { maxLength?: number },
  late?: true,
  preservePreview?: true,
): { value: string; caret: number; changed: boolean; captured: DictationSelection | null } {
  const selection =
    captured && (preservePreview || !late || captured.value === live.value) ? captured : live;
  const insertion = insertComposerDictation(selection, transcript, live.maxLength);
  return {
    ...insertion,
    changed: insertion.value !== selection.value,
    captured: preservePreview
      ? { start: insertion.caret, end: insertion.caret, value: insertion.value }
      : null,
  };
}

export function describeDictationStartError(error: unknown): [string, "busy" | "start"] {
  const details = asOptionalObjectRecord(asOptionalObjectRecord(error)?.details);
  return details?.code === "TALK_SESSION_CAPACITY"
    ? [t("chat.dictation.busy"), "busy"]
    : [formatDictationError(error), "start"];
}

export function showDictationUnavailable(ready: false | undefined, openSettings?: () => void) {
  const setup = ready === false ? openSettings : undefined;
  showToast({
    severity: "warning",
    message: t(ready === false ? "chat.dictation.notSetUp" : "chat.composer.talkCapabilityUnknown"),
    actionLabel: setup ? t("chat.dictation.setUp") : undefined,
    onAction: setup,
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export class ComposerDictationSession {
  private readonly input = new RealtimeTalkInputOwner((detail) => this.reportFailure(detail));
  private context: AudioContext | null = null;
  private readonly inputPump = new RealtimeTalkPcmInputPump();
  private inputMeter: RealtimeTalkMediaStreamMeter | null = null;
  readonly inputLevel = new RealtimeTalkLevelSignal();
  private unsubscribe: (() => void) | null = null;
  private sessionId: string | null = null;
  private transcriptionSessionId: string | null = null;
  recoveryRecordingId?: string;
  private readonly finalTranscripts: string[] = [];
  private currentPartial = "";
  private startPromise: Promise<void> | null = null;
  private appendChain: Promise<void> = Promise.resolve();
  private closeRequest: { discard: boolean; promise: Promise<void> } | null = null;
  private stopped = false;
  private discarded = false;
  private preserveRecovery = false;
  private failed = false;
  private readonly recording: string[] = [];
  recovery: ComposerDictationSession | undefined;
  retrying = false;
  private dismissFailure: (() => void) | undefined;
  private gatewayDisconnected = false;
  private settleLateFinalDrain: ((discard: boolean) => void) | null = null;
  private pauseFinalDrain: (() => void) | null = null;
  private resumeFinalDrain: (() => void) | null = null;
  private heardSpeech = false;
  private silentSamples = 0;
  private pendingAudio?: Float32Array;
  private pendingSamples = 0;
  private readonly connectionGeneration: number;

  constructor(
    private readonly client: GatewayBrowserClient,
    private readonly callbacks: ComposerDictationSessionCallbacks,
    private readonly options?: {
      sessionKey?: string;
      inputDeviceId?: string;
      silenceTimeoutMs?: number;
      fastFirstFrame?: boolean;
      recovery?: ComposerDictationRecoveryTarget;
    },
  ) {
    this.connectionGeneration = client.connectionGeneration;
  }

  get recoveryInterrupted(): boolean {
    return Boolean(
      this.recoveryRecordingId &&
      (this.gatewayDisconnected ||
        !this.client.connected ||
        this.connectionGeneration !== this.client.connectionGeneration),
    );
  }

  get canDeliver(): boolean {
    return !this.discarded && !this.recoveryInterrupted;
  }

  start(): Promise<void> {
    this.startPromise ??= this.startInternal();
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    const inputDeviceId =
      this.options && "inputDeviceId" in this.options
        ? this.options.inputDeviceId
        : loadSettings().realtimeTalkInputDeviceId?.trim() || undefined;
    try {
      this.context = new AudioContext({ sampleRate: DICTATION_SAMPLE_RATE_HZ });
    } catch {
      this.context = null;
    }
    await this.createRemote();
    if (this.stopped) {
      return;
    }
    await this.startCapture(inputDeviceId);
  }

  private async createRemote(): Promise<void> {
    const result = await this.client.request<DictationSessionResult>("talk.session.create", {
      mode: "transcription",
      transport: "gateway-relay",
      brain: "none",
      ...(this.options?.sessionKey ? { sessionKey: this.options.sessionKey } : {}),
      ...(this.options?.recovery ? { recoverDraft: true } : {}),
    });
    this.sessionId = result.sessionId;
    this.transcriptionSessionId = result.transcriptionSessionId ?? result.sessionId;
    if (
      result.audio?.inputEncoding !== DICTATION_ENCODING ||
      result.audio.inputSampleRateHz !== DICTATION_SAMPLE_RATE_HZ
    ) {
      await this.closeRemote();
      throw new Error(t("chat.composer.dictationAudioUnsupported"));
    }
    const recovery = this.options?.recovery;
    const recordingId = result.recoverDraft ? result.transcriptionSessionId : undefined;
    if (
      recovery &&
      recordingId &&
      (await recovery.track(
        recordingId,
        () =>
          (!this.stopped || this.retrying) &&
          !this.discarded &&
          this.client.connected &&
          this.client.connectionGeneration === this.connectionGeneration,
      ))
    ) {
      this.recoveryRecordingId = recordingId;
      if (this.discarded && !this.preserveRecovery) {
        await recovery.discard(recordingId);
      }
    }
  }

  private async startCapture(inputDeviceId: string | undefined): Promise<void> {
    this.unsubscribe = this.client.addEventListener((frame) => {
      const payload = eventPayload(frame);
      if (
        !payload ||
        payload.transcriptionSessionId !== this.transcriptionSessionId ||
        this.stopped
      ) {
        return;
      }
      if (
        (payload.type === "transcript" || payload.type === "partial") &&
        typeof payload.text === "string"
      ) {
        const text = payload.text.trim();
        if (payload.type === "partial" || payload.final !== true) {
          this.currentPartial = text;
        } else if (text) {
          this.finalTranscripts.push(text);
          this.currentPartial = "";
        }
        this.callbacks.onTranscriptChange();
        return;
      }
      if (payload.type === "error") {
        this.reportFailure(
          formatUiExternalText(
            typeof payload.message === "string" ? payload.message : undefined,
            t("chat.composer.dictationFailed"),
          ),
        );
        return;
      }
      if (payload.type === "close" && payload.reason === "error") {
        this.reportFailure(t("chat.composer.dictationDisconnected"));
      }
    });
    if (
      this.stopped ||
      this.failed ||
      this.gatewayDisconnected ||
      !this.client.connected ||
      this.client.connectionGeneration !== this.connectionGeneration
    ) {
      return;
    }
    const media = await this.input.open(inputDeviceId);
    if (this.stopped || this.failed) {
      return;
    }
    if (this.context?.sampleRate !== DICTATION_SAMPLE_RATE_HZ) {
      throw new Error(t("chat.composer.dictationBrowserAudioUnsupported"));
    }
    const context = this.context;
    this.inputMeter = new RealtimeTalkMediaStreamMeter((level) => {
      this.inputLevel.set(level);
      this.callbacks.onLevel?.(level);
    });
    this.inputMeter.start(media, context);
    const fastFirstFrame = this.options?.fastFirstFrame;
    let firstFrame = fastFirstFrame;
    this.inputPump.start(
      media,
      context,
      (samples) => {
        if (this.stopped || !samples.length) {
          return;
        }
        if (firstFrame || !fastFirstFrame) {
          this.queueAudio(samples);
        } else {
          this.pendingAudio ??= new Float32Array(DICTATION_RELAY_PACKET_SAMPLES);
          this.pendingAudio.set(samples, this.pendingSamples);
          this.pendingSamples += samples.length;
          if (this.pendingSamples === this.pendingAudio.length) {
            this.queueAudio(this.pendingAudio);
            this.pendingSamples = 0;
          }
        }
        if (firstFrame) {
          firstFrame = false;
          this.callbacks.onReady();
        }
        this.detectSilence(samples);
      },
      fastFirstFrame ? DICTATION_FIRST_FRAME_SAMPLES : undefined,
    );
    if (!fastFirstFrame) {
      this.callbacks.onReady();
    }
  }

  hasEchoCancellation(): boolean {
    return this.input.hasEchoCancellation();
  }

  transcriptSnapshot(): string {
    return [...this.finalTranscripts, this.currentPartial].filter(Boolean).join(" ").trim();
  }

  async finish(requireTranscript?: true): Promise<string> {
    const transcript =
      this.gatewayDisconnected || this.failed ? this.transcriptSnapshot() : this.waitForLateFinal();
    void this.stopAndClose(true).catch(() => undefined);
    const text = await transcript;
    if (this.recoveryInterrupted) {
      this.recording.length = 0;
      return "";
    }
    if (requireTranscript && !text && !this.discarded && !this.failed) {
      this.reportFailure(
        t(
          this.gatewayDisconnected
            ? "chat.composer.dictationDisconnected"
            : "chat.composer.dictationFailed",
        ),
      );
    }
    if (text || !requireTranscript) {
      this.recording.length = 0;
    }
    return text;
  }

  get hasRecording(): boolean {
    return !this.discarded && this.recording.length > 0;
  }

  async retry(playback: GatewaySpeechPlayback, superseded: () => void): Promise<string> {
    playback.prepare(this.client, superseded);
    this.retrying = true;
    this.callbacks.onTranscriptChange();
    this.gatewayDisconnected = false;
    await this.stopAndClose(false);
    if (this.discarded || this.gatewayDisconnected) {
      return "";
    }
    if (this.recoveryRecordingId) {
      await this.options?.recovery?.discard(this.recoveryRecordingId);
      this.recoveryRecordingId = undefined;
    }
    this.failed = false;
    this.sessionId = null;
    this.transcriptionSessionId = null;
    this.closeRequest = null;
    this.finalTranscripts.length = 0;
    this.currentPartial = "";
    this.startPromise = this.createRemote().then(() => {
      if (this.discarded || this.gatewayDisconnected) {
        return;
      }
      this.pauseFinalDrain?.();
      for (const audio of this.recording) {
        this.appendAudio(audio);
      }
    });
    const transcript = await this.finish(true);
    if (transcript) {
      this.dismissFailure?.();
      this.dismissFailure = undefined;
    }
    return transcript;
  }

  async cancel(preserveRecovery = false): Promise<void> {
    this.discarded = true;
    this.recovery = undefined;
    this.recording.length = 0;
    this.preserveRecovery = preserveRecovery;
    if (this.recoveryRecordingId && !preserveRecovery) {
      void this.options?.recovery?.discard(this.recoveryRecordingId);
    }
    this.settleLateFinalDrain?.(true);
    if (this.recoveryRecordingId && this.client.connected && !this.gatewayDisconnected) {
      void this.closeRemote();
    }
    await this.stopAndClose(false);
  }

  private async stopAndClose(reportStartFailure: boolean): Promise<void> {
    await this.stopCapture();
    if (!this.discarded || !this.sessionId) {
      await this.startPromise?.catch((error: unknown) => {
        if (reportStartFailure && !isAbortError(error)) {
          this.reportFailure(describeDictationStartError(error)[0]);
        }
      });
    }
    if (!this.discarded) {
      await this.appendChain;
    }
    await this.closeRemote();
  }

  markGatewayDisconnected(): boolean {
    this.gatewayDisconnected = true;
    this.settleLateFinalDrain?.(false);
    return this.hasTranscript();
  }

  private detectSilence(samples: Float32Array): void {
    if (!this.options?.silenceTimeoutMs || !this.callbacks.onSilence) {
      return;
    }
    if (measureRealtimeTalkAudioFrame(samples).rms >= 0.015) {
      this.heardSpeech = true;
      this.silentSamples = 0;
    } else if (this.heardSpeech) {
      this.silentSamples += samples.length;
      if (this.silentSamples >= (this.options.silenceTimeoutMs * DICTATION_SAMPLE_RATE_HZ) / 1000) {
        this.heardSpeech = false;
        this.callbacks.onSilence();
      }
    }
  }

  private queueAudio(samples: Float32Array): void {
    if (!this.sessionId) {
      return;
    }
    const audioBase64 = bytesToBase64(floatToG711Ulaw(samples));
    this.recording.push(audioBase64);
    this.appendAudio(audioBase64);
  }

  private appendAudio(audioBase64: string): void {
    const sessionId = this.sessionId;
    this.appendChain = this.appendChain
      .then(async () => {
        if (this.discarded || this.recoveryInterrupted) {
          return;
        }
        await this.client.request("talk.session.appendAudio", { sessionId, audioBase64 });
      })
      .catch((error: unknown) => {
        this.reportFailure(formatDictationError(error));
      });
  }

  private reportFailure(message: string): void {
    if (this.failed) {
      return;
    }
    this.failed = true;
    if (this.recoveryInterrupted) {
      this.markGatewayDisconnected();
      return;
    }
    this.settleLateFinalDrain?.(false);
    this.dismissFailure?.();
    this.dismissFailure = this.callbacks.onError(message, this.hasTranscript()) || undefined;
  }

  private hasTranscript(): boolean {
    return this.finalTranscripts.length > 0 || Boolean(this.currentPartial);
  }

  private async stopCapture(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (!this.discarded && this.pendingAudio && this.pendingSamples > 0) {
      this.queueAudio(this.pendingAudio.subarray(0, this.pendingSamples));
    }
    this.pendingAudio = undefined;
    this.pendingSamples = 0;
    this.input.stop();
    this.inputPump.stop();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.inputMeter?.stop();
    this.inputMeter = null;
    await this.context?.close();
    this.context = null;
  }

  private closeRemote(): Promise<void> {
    if (!this.sessionId || this.recoveryInterrupted) {
      return Promise.resolve();
    }
    const discard = this.discarded && !(this.preserveRecovery && this.recoveryRecordingId);
    if (!this.closeRequest || (discard && !this.closeRequest.discard)) {
      this.pauseFinalDrain?.();
      const promise = this.client
        .request(
          "talk.session.close",
          { sessionId: this.sessionId, ...(discard ? { discard } : {}) },
          { timeoutMs: null },
        )
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => this.resumeFinalDrain?.());
      this.closeRequest = { discard, promise };
    }
    return this.closeRequest.promise;
  }

  private waitForLateFinal(): Promise<string> {
    return new Promise((resolve) => {
      const initialTranscript = this.transcriptSnapshot();
      const transcripts: string[] = [...this.finalTranscripts];
      let partial = this.currentPartial;
      let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
      let unsubscribe = () => {};
      const finish = (text: string) => {
        globalThis.clearTimeout(timer);
        unsubscribe();
        this.settleLateFinalDrain = null;
        this.pauseFinalDrain = null;
        this.resumeFinalDrain = null;
        resolve(text);
      };
      const transcript = () => [...transcripts, partial].filter(Boolean).join(" ").trim();
      this.pauseFinalDrain = () => globalThis.clearTimeout(timer);
      this.resumeFinalDrain = () => {
        timer = globalThis.setTimeout(() => finish(transcript()), FINAL_TRANSCRIPT_MAX_WAIT_MS);
      };
      this.resumeFinalDrain();
      unsubscribe = this.client.addEventListener((frame) => {
        const payload = eventPayload(frame);
        if (!payload || payload.transcriptionSessionId !== this.transcriptionSessionId) {
          return;
        }
        if (
          payload.type === "transcript" &&
          payload.final === true &&
          typeof payload.text === "string" &&
          payload.text.trim()
        ) {
          transcripts.push(payload.text.trim());
          partial = "";
        } else if (payload.type === "error" || payload.type === "close") {
          if (payload.type === "error" || payload.reason === "error") {
            this.reportFailure(
              formatUiExternalText(
                typeof payload.message === "string" ? payload.message : undefined,
                t("chat.composer.dictationFailed"),
              ),
            );
          } else {
            finish(transcript());
          }
        }
      });
      this.settleLateFinalDrain = (discard) =>
        finish(discard ? "" : this.failed ? initialTranscript : transcript());
    });
  }
}
