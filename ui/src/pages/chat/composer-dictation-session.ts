import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import { loadSettings } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { registerChatDictationEnglish } from "../../i18n/locales/en-chat-dictation.ts";
import { bytesToBase64 } from "../../lib/bytes-base64.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
import type { ComposerDictationRecoveryTarget } from "./composer-dictation-recovery.ts";
import {
  floatToG711Ulaw,
  measureRealtimeTalkAudioFrame,
  RealtimeTalkMediaStreamMeter,
  RealtimeTalkPcmInputPump,
} from "./talk/audio.ts";
import { RealtimeTalkInputOwner } from "./talk/capture.ts";
import { describeRealtimeTalkInputError } from "./talk/input.ts";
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
  onError: (message: string, preservesText: boolean) => void;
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

function applyTranscriptEvent(
  finalTranscripts: string[],
  currentPartial: string,
  payload: Record<string, unknown>,
): string | undefined {
  if (
    (payload.type !== "transcript" && payload.type !== "partial") ||
    typeof payload.text !== "string"
  ) {
    return undefined;
  }
  const text = payload.text.trim();
  if (payload.type === "partial" || payload.final !== true) {
    return text;
  }
  if (text) {
    finalTranscripts.push(text);
    return "";
  }
  return currentPartial;
}

function formatDictationError(error: unknown): string {
  if (error instanceof DOMException) {
    return describeRealtimeTalkInputError(error);
  }
  return formatUiError(error);
}

export type ComposerDictationDelivery = {
  enabled: boolean;
  realtimeTalkActive: boolean;
  onCommit: (
    text: string,
    late?: true,
    preservePreview?: true,
    recording?: { id: string; canSave: () => boolean },
  ) => void | boolean | Promise<boolean>;
};

type DictationDestination = ComposerDictationDelivery & {
  onError: (
    message: string,
    failure: { kind: "interrupted" | "recovering"; preservesText: boolean },
  ) => void;
};

export class ComposerDictationSessions {
  private readonly sessions = new Set<ComposerDictationSession>();
  private tail: Promise<unknown> = Promise.resolve();
  readonly place = placeComposerDictation;

  get size(): number {
    return this.sessions.size;
  }

  current?: ComposerDictationSession;

  constructor(
    private readonly composer: EventTarget & {
      readonly active: boolean;
      finishActive(): Promise<boolean>;
    },
    private readonly options: () => DictationDestination | undefined,
    private readonly onReady: () => void,
  ) {}

  start(
    client: GatewayBrowserClient,
    sessionKey?: string,
    recovery?: ComposerDictationRecoveryTarget,
  ) {
    const changed = () => this.composer.dispatchEvent(new Event("change"));
    const session = new ComposerDictationSession(
      client,
      {
        onError: (message, preservesText) => {
          if (this.current !== session && !this.sessions.has(session)) {
            return;
          }
          try {
            this.options()?.onError(message, { kind: "interrupted", preservesText });
          } finally {
            if (this.current === session) {
              void this.composer.finishActive();
            } else if (this.sessions.has(session)) {
              changed();
            }
          }
        },
        onTranscriptChange: changed,
        onReady: () => {
          if (this.current === session) {
            this.onReady();
          }
        },
      },
      { sessionKey, fastFirstFrame: true, recovery },
    );
    this.current = session;
    return session.start();
  }

  private async deliver(session: ComposerDictationSession, transcript: string) {
    const options = this.options();
    if (!transcript || !options?.enabled || options.realtimeTalkActive || !session.canDeliver) {
      return false;
    }
    if (session.recoveryRecordingId) {
      const saved = await options.onCommit(
        transcript,
        true,
        this.composer.active ? true : undefined,
        {
          id: session.recoveryRecordingId,
          canSave: () => session.canDeliver,
        },
      );
      return saved === false ? ("deferred" as const) : true;
    }
    await (this.composer.active
      ? options.onCommit(transcript, true, true)
      : options.onCommit(transcript, true));
    return true;
  }

  commit(session: ComposerDictationSession, wasActive: boolean): Promise<boolean | "deferred"> {
    const previous = this.tail;
    this.sessions.add(session);
    const settled = session
      .finish(true)
      .catch(() => "")
      .then(async (transcript) => {
        await previous;
        try {
          return (
            this.sessions.has(session) && wasActive && (await this.deliver(session, transcript))
          );
        } finally {
          this.sessions.delete(session);
        }
      })
      .catch(() => false);
    this.tail = settled;
    return settled;
  }

  markGatewayDisconnected(notify?: DictationDestination): void {
    let recovering = false;
    for (const session of this.sessions) {
      session.markGatewayDisconnected();
      recovering ||= Boolean(session.recoveryRecordingId);
    }
    if (notify && (recovering || this.current?.recoveryRecordingId)) {
      notify.onError(t("chat.composer.dictationDisconnected"), {
        kind: "recovering",
        preservesText: false,
      });
    }
  }

  interruptCurrent() {
    const recovering = this.current?.recoveryRecordingId;
    if (this.current?.markGatewayDisconnected() && !recovering) {
      return (options: DictationDestination) =>
        options.onError(t("chat.composer.dictationDisconnected"), {
          kind: "interrupted",
          preservesText: true,
        });
    }
    return undefined;
  }

  retire(preserveRecovery: boolean): void {
    for (const session of this.sessions) {
      void session.cancel(preserveRecovery).catch(() => undefined);
    }
    this.sessions.clear();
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

export function showDictationUnavailable(
  ready: false | "deferred" | undefined,
  openSettings?: () => void,
) {
  const setup = ready === false ? openSettings : undefined;
  showToast({
    severity: "warning",
    message:
      ready === "deferred"
        ? t("chat.composer.dictationDeferred")
        : t(ready === false ? "chat.dictation.notSetUp" : "chat.composer.talkCapabilityUnknown"),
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
    const result = await this.client.request<DictationSessionResult>("talk.session.create", {
      mode: "transcription",
      transport: "gateway-relay",
      brain: "none",
      ...(this.options?.sessionKey ? { sessionKey: this.options.sessionKey } : {}),
      ...(this.options?.recovery ? { recoverDraft: true } : {}),
    });
    this.sessionId = result.sessionId;
    this.transcriptionSessionId = result.transcriptionSessionId ?? result.sessionId;
    if (this.stopped) {
      return;
    }
    if (
      result.audio?.inputEncoding !== DICTATION_ENCODING ||
      result.audio.inputSampleRateHz !== DICTATION_SAMPLE_RATE_HZ
    ) {
      await this.closeRemote();
      throw new Error(t("chat.composer.dictationAudioUnsupported"));
    }
    this.unsubscribe = this.client.addEventListener((frame) => {
      const payload = eventPayload(frame);
      if (
        !payload ||
        payload.transcriptionSessionId !== this.transcriptionSessionId ||
        this.stopped
      ) {
        return;
      }
      const nextPartial = applyTranscriptEvent(this.finalTranscripts, this.currentPartial, payload);
      if (nextPartial !== undefined) {
        this.currentPartial = nextPartial;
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
    const recovery = this.options?.recovery;
    const recordingId = result.recoverDraft ? result.transcriptionSessionId : undefined;
    if (
      recovery &&
      recordingId &&
      (await recovery.track(
        recordingId,
        () =>
          !this.stopped &&
          this.client.connected &&
          this.client.connectionGeneration === this.connectionGeneration,
      ))
    ) {
      this.recoveryRecordingId = recordingId;
      if (this.discarded && !this.preserveRecovery) {
        await recovery.discard(recordingId);
      }
    }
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
    return text;
  }

  async cancel(preserveRecovery = false): Promise<void> {
    this.discarded = true;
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
          this.reportFailure(formatDictationError(error));
        }
      });
    }
    this.pauseFinalDrain?.();
    try {
      if (!this.discarded) {
        await this.appendChain;
      }
      await this.closeRemote();
    } finally {
      this.resumeFinalDrain?.();
    }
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
    const sessionId = this.sessionId;
    const audioBase64 = bytesToBase64(floatToG711Ulaw(samples));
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
    this.callbacks.onError(message, this.hasTranscript());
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
      const promise = this.client
        .request(
          "talk.session.close",
          { sessionId: this.sessionId, ...(discard ? { discard } : {}) },
          { timeoutMs: null },
        )
        .then(() => undefined)
        .catch(() => undefined);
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
        const nextPartial = applyTranscriptEvent(transcripts, partial, payload);
        if (nextPartial !== undefined) {
          partial = nextPartial;
          return;
        }
        if (payload.type === "error" || payload.type === "close") {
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
