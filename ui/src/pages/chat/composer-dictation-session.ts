import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import { loadSettings } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { registerChatDictationEnglish } from "../../i18n/locales/en-chat-dictation.ts";
import { bytesToBase64 } from "../../lib/bytes-base64.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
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

type DictationSessionResult = {
  sessionId: string;
  transcriptionSessionId?: string;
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

// Transcription relay events use the shared transcriptionSessionId envelope;
// the canonical TalkEvent rides alongside it as `talkEvent`.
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

/**
 * Stopped recordings that still await their final transcript. Each keeps its
 * Gateway session until settled; results are delivered in capture order, even
 * when a later recording's provider finishes first.
 */
export class ComposerDictationCommits {
  private readonly sessions = new Set<ComposerDictationSession>();
  private tail: Promise<unknown> = Promise.resolve();
  // Consumers place delivered and preview transcripts in their drafts.
  readonly place = placeComposerDictation;

  get size(): number {
    return this.sessions.size;
  }

  has(session: ComposerDictationSession): boolean {
    return this.sessions.has(session);
  }

  /** Delivers once earlier recordings settle; a retired recording resolves false. */
  add(
    session: ComposerDictationSession,
    deliver: (transcript: string) => boolean,
  ): Promise<boolean> {
    const previous = this.tail;
    this.sessions.add(session);
    const settled = session
      .finish(true)
      .catch(() => "")
      .then(async (transcript) => {
        await previous;
        return this.sessions.delete(session) && deliver(transcript);
      })
      .catch(() => false);
    this.tail = settled;
    return settled;
  }

  markGatewayDisconnected(): void {
    for (const session of this.sessions) {
      session.markGatewayDisconnected();
    }
  }

  retire(): void {
    for (const session of this.sessions) {
      void session.cancel().catch(() => undefined);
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

/**
 * Places a transcript in a draft. The captured selection holds unless a late final
 * finds the draft edited after Stop; with a newer recording's preview painted over
 * the draft, the next result chains from the captured draft instead.
 */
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
  // Stopped recordings hold their Gateway sessions until transcribed; a full
  // connection refuses the next one before its microphone opens.
  const details = asOptionalObjectRecord(asOptionalObjectRecord(error)?.details);
  return details?.code === "TALK_SESSION_CAPACITY"
    ? [t("chat.dictation.busy"), "busy"]
    : [formatDictationError(error), "start"];
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

type DictationPhase =
  | { kind: "capturing" | "finished" | "discarded" }
  | { kind: "draining"; preview: string; timer?: ReturnType<typeof globalThis.setTimeout> };

export class ComposerDictationSession {
  private readonly input = new RealtimeTalkInputOwner((detail) => this.reportFailure(detail));
  private context: AudioContext | null = null;
  private readonly inputPump = new RealtimeTalkPcmInputPump();
  private inputMeter: RealtimeTalkMediaStreamMeter | null = null;
  // Live microphone level for the listening meter; lives with the lazily loaded capture.
  readonly inputLevel = new RealtimeTalkLevelSignal();
  private unsubscribe: (() => void) | null = null;
  private sessionId: string | null = null;
  private readonly finalTranscripts: string[] = [];
  private currentPartial = "";
  private startPromise: Promise<void> | null = null;
  private appendChain: Promise<void> = Promise.resolve();
  private closeRequest: { discard: boolean; promise: Promise<void> } | null = null;
  private phase: DictationPhase = { kind: "capturing" };
  private interruption?: "failed" | "disconnected";
  private readonly result = Promise.withResolvers<string>();
  private heardSpeech = false;
  private silentSamples = 0;

  constructor(
    private readonly client: GatewayBrowserClient,
    private readonly callbacks: ComposerDictationSessionCallbacks,
    private readonly options?: {
      sessionKey?: string;
      inputDeviceId?: string;
      silenceTimeoutMs?: number;
    },
  ) {}

  start(): Promise<void> {
    this.startPromise ??= this.startInternal();
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    const inputDeviceId =
      this.options && "inputDeviceId" in this.options
        ? this.options.inputDeviceId
        : loadSettings().realtimeTalkInputDeviceId?.trim() || undefined;
    // Start the audio graph while the Gateway admits the session instead of after it.
    // stopCapture() closes the context on every exit.
    try {
      this.context = new AudioContext({ sampleRate: DICTATION_SAMPLE_RATE_HZ });
    } catch {
      this.context = null;
    }
    // Claim the Gateway session before the microphone opens. Stopped recordings
    // hold their sessions while they transcribe, so a full connection must refuse
    // here rather than after the user has started speaking.
    const result = await this.client.request<DictationSessionResult>("talk.session.create", {
      mode: "transcription",
      transport: "gateway-relay",
      brain: "none",
      ...(this.options?.sessionKey ? { sessionKey: this.options.sessionKey } : {}),
    });
    this.sessionId = result.sessionId;
    if (this.phase.kind === "finished" || this.phase.kind === "discarded") {
      return;
    }
    if (
      this.phase.kind === "capturing" &&
      (result.audio?.inputEncoding !== DICTATION_ENCODING ||
        result.audio.inputSampleRateHz !== DICTATION_SAMPLE_RATE_HZ)
    ) {
      await this.closeRemote();
      throw new Error(t("chat.composer.dictationAudioUnsupported"));
    }
    // Subscribe before the microphone prompt, and keep the same listener through Stop.
    const id = result.transcriptionSessionId ?? result.sessionId;
    this.unsubscribe = this.client.addEventListener((frame) => this.onEvent(frame, id));
    if (this.phase.kind === "draining") {
      return;
    }
    const media = await this.input.open(inputDeviceId);
    if (this.phase.kind !== "capturing" || this.interruption) {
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
    this.inputPump.start(media, context, (samples) => {
      if (this.phase.kind !== "capturing") {
        return;
      }
      this.queueAudio(samples);
      this.detectSilence(samples);
    });
    this.callbacks.onReady();
  }

  transcriptSnapshot(): string {
    return [...this.finalTranscripts, this.currentPartial].filter(Boolean).join(" ").trim();
  }

  async finish(requireTranscript?: true): Promise<string> {
    if (this.phase.kind === "capturing") {
      this.phase = { kind: "draining", preview: this.transcriptSnapshot() };
      if (this.interruption) {
        this.settle(this.phase.preview);
      } else {
        this.armDrainTimer();
      }
      void this.stopAndClose(true).catch(() => undefined);
    }
    const text = await this.result.promise;
    // Composer dictation needs a visible outcome; split Talk can quietly listen again.
    // Cancellation and already-reported provider failures keep their existing outcomes.
    if (
      requireTranscript &&
      !text &&
      this.phase.kind !== "discarded" &&
      this.interruption !== "failed"
    ) {
      this.reportFailure(
        t(
          this.interruption === "disconnected"
            ? "chat.composer.dictationDisconnected"
            : "chat.composer.dictationFailed",
        ),
      );
    }
    return text;
  }

  async cancel(): Promise<void> {
    this.settle("", "discarded");
    await this.stopAndClose(false);
  }

  private async stopAndClose(reportStartFailure: boolean): Promise<void> {
    await this.stopCapture();
    // Startup may already be waiting for a normal close; discard must interrupt it.
    if (this.phase.kind !== "discarded" || !this.sessionId) {
      await this.startPromise?.catch((error: unknown) => {
        if (reportStartFailure && !isAbortError(error)) {
          this.reportFailure(formatDictationError(error));
        }
      });
    }
    if (this.phase.kind !== "discarded") {
      await this.appendChain;
    }
    await this.closeRemote();
  }

  markGatewayDisconnected(): boolean {
    this.interruption ??= "disconnected";
    const text = this.transcriptSnapshot();
    if (this.phase.kind === "draining") {
      this.settle(text);
    }
    return Boolean(text);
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
        if (this.phase.kind === "discarded") {
          return;
        }
        await this.client.request("talk.session.appendAudio", { sessionId, audioBase64 });
      })
      .catch((error: unknown) => {
        this.reportFailure(formatDictationError(error));
      });
  }

  private reportFailure(message: string): void {
    if (this.interruption === "failed") {
      return;
    }
    this.interruption = "failed";
    // A failed finalization keeps the preview, not provisional late finals.
    const text = this.phase.kind === "draining" ? this.phase.preview : this.transcriptSnapshot();
    if (this.phase.kind === "draining") {
      this.settle(text);
    }
    this.callbacks.onError(message, Boolean(text));
  }

  private async stopCapture(): Promise<void> {
    this.input.stop();
    this.inputPump.stop();
    this.inputMeter?.stop();
    this.inputMeter = null;
    const context = this.context;
    this.context = null;
    await context?.close();
  }

  private closeRemote(): Promise<void> {
    if (!this.sessionId) {
      return Promise.resolve();
    }
    const discard = this.phase.kind === "discarded";
    if (!this.closeRequest || (discard && !this.closeRequest.discard)) {
      // Buffered STT finalizes during close; its media owner bounds the request.
      // The browser's late-event grace starts only after that work completes.
      if (this.phase.kind === "draining") {
        globalThis.clearTimeout(this.phase.timer);
      }
      const promise = this.client
        .request(
          "talk.session.close",
          { sessionId: this.sessionId, ...(discard ? { discard } : {}) },
          { timeoutMs: null },
        )
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => this.armDrainTimer());
      this.closeRequest = { discard, promise };
    }
    return this.closeRequest.promise;
  }

  private armDrainTimer(): void {
    if (this.phase.kind === "draining") {
      this.phase.timer = globalThis.setTimeout(
        () => this.settle(this.transcriptSnapshot()),
        FINAL_TRANSCRIPT_MAX_WAIT_MS,
      );
    }
  }

  private settle(text: string, kind: "finished" | "discarded" = "finished"): void {
    if (this.phase.kind === "draining") {
      globalThis.clearTimeout(this.phase.timer);
    }
    this.phase = { kind };
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.result.resolve(text);
  }

  private onEvent(frame: GatewayEventFrame, id: string): void {
    const payload = eventPayload(frame);
    if (!payload || payload.transcriptionSessionId !== id) {
      return;
    }
    const draining = this.phase.kind === "draining";
    if (
      (payload.type === "transcript" || payload.type === "partial") &&
      typeof payload.text === "string"
    ) {
      const text = payload.text.trim();
      if (payload.type === "partial" || payload.final !== true) {
        if (draining) {
          return;
        }
        this.currentPartial = text;
      } else if (text) {
        this.finalTranscripts.push(text);
        this.currentPartial = "";
      }
      if (!draining) {
        this.callbacks.onTranscriptChange();
      }
    } else if (
      payload.type === "error" ||
      (payload.type === "close" && payload.reason === "error")
    ) {
      this.reportFailure(
        formatUiExternalText(
          typeof payload.message === "string" ? payload.message : undefined,
          t(
            payload.type === "close" && !draining
              ? "chat.composer.dictationDisconnected"
              : "chat.composer.dictationFailed",
          ),
        ),
      );
    } else if (draining && payload.type === "close") {
      this.settle(this.transcriptSnapshot());
    }
  }
}
