import type { RealtimeVoiceCloseOptions } from "../../../../../src/talk/provider-types.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { t } from "../../../i18n/index.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import type { GatewaySpeechPlayback, SpeechSegment } from "../../../lib/speech-playback.ts";
import { isTerminalFailureChatSendAck, type ChatSendAck } from "../chat-send-ack.ts";
import { ComposerDictationSession } from "../composer-dictation-session.ts";
import {
  waitForChatResult,
  type RealtimeTalkCallbacks,
  type RealtimeTalkTransport,
} from "./shared.ts";

export type SplitTalkOptions = {
  silenceTimeoutMs: number;
  speechMethod: "talk.speak" | "tts.speak";
  sendMessage: (message: string, runId: string) => Promise<ChatSendAck & { agentId?: string }>;
  playback: GatewaySpeechPlayback;
  maxTextLength?: number;
};

const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
const fenceOpen = /^ {0,3}(`{3,}|~{3,})[^\n]*$/gm;
// Barge-in: interrupt assistant playback when the user speaks. The level meter
// publishes ~10x/second; require consecutive hits above the threshold so transient
// noise does not interrupt, while staying within the sub-200ms interruption target.
const BARGE_IN_LEVEL_THRESHOLD = 0.4;
const BARGE_IN_CONSECUTIVE_HITS = 2;

function* segmentReply(text: string): Generator<{ index: number; segment: string }> {
  let pos = 0;
  while (pos < text.length) {
    fenceOpen.lastIndex = pos;
    const open = fenceOpen.exec(text);
    const end = open ? open.index : text.length;
    for (const part of sentenceSegmenter.segment(text.slice(pos, end))) {
      yield { index: pos + part.index, segment: part.segment };
    }
    if (!open) {
      return;
    }
    const marker = open[1] ?? "```";
    const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`, "m");
    const bodyStart = open.index + open[0].length;
    const found = close.exec(text.slice(bodyStart));
    const stop = found ? bodyStart + found.index + found[0].length : text.length;
    yield { index: open.index, segment: text.slice(open.index, stop) };
    pos = stop;
  }
}

export class SplitTalkTransport implements RealtimeTalkTransport {
  private capture: ComposerDictationSession | null = null;
  private closed: RealtimeVoiceCloseOptions["disposition"];
  private runId: string | undefined;
  private chatAbort: AbortController | undefined;
  private bargeCapture: ComposerDictationSession | null = null;
  private bargeFired = false;
  private interrupted = false;

  constructor(
    private readonly client: GatewayBrowserClient,
    private readonly sessionKey: string,
    private readonly callbacks: RealtimeTalkCallbacks,
    private readonly options: SplitTalkOptions,
    private readonly inputDeviceId?: string,
    private readonly onReplyCaptureReady?: (echoCancellation: boolean) => void,
  ) {}

  async start(): Promise<"ready" | "cancelled"> {
    this.callbacks.onVideoCapability?.(false);
    await this.listen();
    return this.closed ? "cancelled" : "ready";
  }

  stop({ disposition = "detach" }: RealtimeVoiceCloseOptions = {}): void {
    if (this.closed) {
      return;
    }
    this.closed = disposition;
    const capture = this.capture;
    this.capture = null;
    void capture?.cancel().catch(() => undefined);
    const barge = this.bargeCapture;
    this.bargeCapture = null;
    void barge?.cancel().catch(() => undefined);
    this.options.playback.stop();
    this.chatAbort?.abort();
    if (this.runId && disposition === "abort") {
      void this.abortRun(this.runId);
    }
    this.runId = undefined;
    this.callbacks.onInputLevel?.(0);
  }

  hasEchoCancellation(): boolean {
    return this.capture?.hasEchoCancellation() === true;
  }

  private async listen(afterReply = false): Promise<void> {
    if (this.closed) {
      return;
    }
    let cuePending = afterReply;
    const capture = new ComposerDictationSession(
      this.client,
      {
        onReady: () => {
          if (this.closed || this.capture !== capture) {
            return;
          }
          this.callbacks.onStatus?.("listening");
          if (cuePending && !this.closed && this.capture === capture) {
            cuePending = false;
            this.onReplyCaptureReady?.(capture.hasEchoCancellation());
          }
        },
        onError: (message) => this.fail(new Error(message)),
        onLevel: (level) => this.callbacks.onInputLevel?.(level),
        onTranscriptChange: () => undefined,
        onSilence: () => void this.completeTurn(capture),
      },
      {
        sessionKey: this.sessionKey,
        inputDeviceId: this.inputDeviceId,
        silenceTimeoutMs: this.options.silenceTimeoutMs,
      },
    );
    this.capture = capture;
    await capture.start();
  }

  private async completeTurn(capture: ComposerDictationSession): Promise<void> {
    if (this.closed || this.capture !== capture) {
      return;
    }
    this.callbacks.onStatus?.("thinking");
    try {
      const text = await capture.finish();
      if (this.closed || this.capture !== capture) {
        return;
      }
      this.capture = null;
      let afterReply = false;
      if (text) {
        afterReply = await this.speakReply(text);
      }
      if (this.closed || this.interrupted) {
        return;
      }
      await this.listen(afterReply);
    } catch (error) {
      if (this.interrupted) {
        return;
      }
      this.fail(error);
    }
  }

  private async speakReply(message: string): Promise<boolean> {
    this.interrupted = false;
    this.bargeFired = false;
    let output!: ReadableStreamDefaultController<SpeechSegment>;
    const sentences = new ReadableStream<SpeechSegment>({
      start(controller) {
        output = controller;
      },
    });
    let prefix = "";
    const queued: Array<{ text: string; withdraw: AbortController }> = [];
    const enqueue = (text: string, final: boolean) => {
      if (this.closed || this.interrupted) {
        return;
      }
      if (!text.startsWith(prefix)) {
        if (!final) {
          return;
        }
        let kept = 0;
        let unchanged = 0;
        for (const { index, segment } of segmentReply(text)) {
          if (!segment.trim()) {
            continue;
          }
          if (queued[kept]?.text !== segment.trim()) {
            break;
          }
          kept += 1;
          unchanged = index + segment.length;
        }
        for (const item of queued.splice(kept)) {
          item.withdraw.abort();
        }
        prefix = text.slice(0, unchanged);
      }
      const remainder = text.slice(prefix.length);
      for (const { index, segment } of segmentReply(remainder)) {
        if (!final && index + segment.length === remainder.length) {
          break;
        }
        prefix += segment;
        if (segment.trim()) {
          const withdraw = new AbortController();
          queued.push({ text: segment.trim(), withdraw });
          output.enqueue({ text: segment.trim(), signal: withdraw.signal });
        }
      }
    };
    this.startBargeInCapture();
    const reply = this.send(message, (text) => enqueue(text, false)).then((answer) => {
      enqueue(answer, true);
      output.close();
    });
    try {
      await Promise.all([
        reply.catch((error: unknown) => {
          if (this.interrupted) {
            return "";
          }
          throw error;
        }),
        this.options.playback.speak(
          this.client,
          sentences,
          this.options.speechMethod,
          () => !this.closed && !this.interrupted,
          this.options.maxTextLength,
        ),
      ]);
    } finally {
      if (!this.interrupted) {
        const capture = this.bargeCapture;
        this.bargeCapture = null;
        void capture?.cancel().catch(() => undefined);
      }
    }
    return queued.length > 0;
  }

  // Full-duplex barge-in: a parallel capture runs while the reply is spoken so the
  // user can interrupt. Reuses the dictation session's echo cancellation, level
  // meter, and streaming transcription; it never fails the surrounding conversation.
  private startBargeInCapture(): ComposerDictationSession | null {
    if (this.closed) {
      return null;
    }
    let hits = 0;
    const capture = new ComposerDictationSession(
      this.client,
      {
        onReady: () => undefined,
        onError: () => undefined,
        onTranscriptChange: () => undefined,
        onLevel: (level) => {
          this.callbacks.onInputLevel?.(level);
          if (this.bargeFired || this.closed || this.bargeCapture !== capture) {
            return;
          }
          hits = level >= BARGE_IN_LEVEL_THRESHOLD ? hits + 1 : 0;
          if (hits >= BARGE_IN_CONSECUTIVE_HITS) {
            this.triggerBargeIn(capture);
          }
        },
        onSilence: () => void this.completeBargeInUtterance(capture),
      },
      {
        sessionKey: this.sessionKey,
        inputDeviceId: this.inputDeviceId,
        silenceTimeoutMs: this.options.silenceTimeoutMs,
      },
    );
    this.bargeCapture = capture;
    void capture.start().catch(() => undefined);
    return capture;
  }

  private triggerBargeIn(capture: ComposerDictationSession): void {
    if (this.closed || this.bargeFired || this.bargeCapture !== capture) {
      return;
    }
    this.bargeFired = true;
    this.interrupted = true;
    this.callbacks.onStatus?.("listening");
    // stop() bumps the playback generation so cancelled audio cannot repopulate.
    this.options.playback.stop();
    this.chatAbort?.abort();
    const runId = this.runId;
    if (runId) {
      void this.abortRun(runId);
    }
  }

  private async completeBargeInUtterance(capture: ComposerDictationSession): Promise<void> {
    if (this.closed || this.bargeCapture !== capture || !this.interrupted) {
      return;
    }
    this.bargeCapture = null;
    try {
      const text = await capture.finish();
      if (this.closed) {
        return;
      }
      this.callbacks.onStatus?.("thinking");
      if (text) {
        await this.speakReply(text);
      }
      if (this.closed || this.interrupted) {
        return;
      }
      await this.listen(false);
    } catch (error) {
      if (this.interrupted) {
        return;
      }
      this.fail(error);
    }
  }

  private async send(message: string, onDelta: (text: string) => void): Promise<string> {
    const runId: string = crypto.randomUUID();
    this.runId = runId;
    const controller = new AbortController();
    this.chatAbort = controller;
    const waiting: Parameters<typeof waitForChatResult>[0] = {
      client: this.client,
      runId,
      sessionKey: this.sessionKey,
      timeoutMs: 120_000,
      timeoutMessage: t("chat.voice.replyTimedOut"),
      signal: controller.signal,
      onDelta,
    };
    const answer = waitForChatResult(waiting);
    void answer.catch(() => undefined);
    try {
      const ack = await this.options.sendMessage(message, runId);
      if (this.closed) {
        if (this.closed === "abort") {
          await this.abortRun(ack.runId);
        }
        return "";
      }
      if (isTerminalFailureChatSendAck(ack)) {
        throw new Error(t("chat.voice.replyFailed"));
      }
      waiting.runId = ack.runId;
      waiting.agentId = ack.agentId;
      this.runId = ack.runId;
      const result = await answer;
      this.runId = undefined;
      return result;
    } finally {
      controller.abort();
      if (this.chatAbort === controller) {
        this.chatAbort = undefined;
      }
    }
  }

  private async abortRun(runId: string): Promise<void> {
    await this.client
      .request("chat.abort", { sessionKey: this.sessionKey, runId })
      .catch(() => undefined);
  }

  private fail(error: unknown): void {
    if (this.closed) {
      return;
    }
    this.stop({ disposition: "detach" });
    this.callbacks.onStatus?.("error", formatUiError(error));
  }
}
