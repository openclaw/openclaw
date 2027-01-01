import type { RealtimeVoiceCloseOptions } from "../../../../../src/talk/provider-types.js";
import { isCodeHeavySpeechText, normalizeSpeechText } from "../../../../../src/tts/speech-text.js";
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
      await this.listen(afterReply);
    } catch (error) {
      this.fail(error);
    }
  }

  private async speakReply(message: string): Promise<boolean> {
    let output!: ReadableStreamDefaultController<SpeechSegment>;
    const sentences = new ReadableStream<SpeechSegment>({
      start(controller) {
        output = controller;
      },
    });
    let prefix = "";
    const queued: Array<{ paragraph: boolean; text: string; withdraw?: AbortController }> = [];
    const enqueue = (text: string, final: boolean) => {
      if (this.closed) {
        return;
      }
      if (!text.startsWith(prefix)) {
        if (!final) {
          return;
        }
        const parts = Array.from(segmentReply(text)).filter((part) => part.segment.trim());
        let start = 0;
        let kept = 0;
        let leading = 0;
        for (const [index, clip] of queued.entries()) {
          if (index && !clip.paragraph) {
            continue;
          }
          let count = 0;
          while (
            count < parts.length &&
            queued[index + count]?.text === parts[count]?.segment.trim()
          ) {
            count += 1;
          }
          if (index === 0) {
            leading = count;
          }
          if (count > kept) {
            start = index;
            kept = count;
          }
          if (kept === parts.length || kept >= queued.length - index - 1) {
            break;
          }
        }
        for (const item of queued.splice(leading, start)) {
          item.withdraw?.abort();
        }
        for (const item of queued.splice(kept)) {
          item.withdraw?.abort();
        }
        const last = parts[kept - 1];
        prefix = last ? text.slice(0, last.index + last.segment.length) : "";
      }
      const remainder = text.slice(prefix.length);
      for (const { index, segment } of segmentReply(remainder)) {
        if (!final && index + segment.length === remainder.length) {
          break;
        }
        const paragraph = prefix.endsWith("\n\n");
        prefix += segment;
        const clip = segment.trim();
        if (clip) {
          const spokenAsCue =
            this.options.speechMethod === "talk.speak" && isCodeHeavySpeechText(clip);
          if (!spokenAsCue && !/[\p{L}\p{N}]/u.test(normalizeSpeechText(clip))) {
            queued.push({ paragraph, text: clip });
            continue;
          }
          const withdraw = new AbortController();
          queued.push({ paragraph, text: clip, withdraw });
          output.enqueue({ text: clip, signal: withdraw.signal });
        }
      }
    };
    let streamed = "";
    let committed = "";
    const reply = this.send(message, (text) => {
      if (!text) {
        committed = streamed;
        return;
      }
      if (
        committed &&
        (/(?:\p{Nd}[.:．：]|(?:^|\s)\p{L}[.．])$/u.test(committed) ||
          !/[\p{Sentence_Terminal}…:：]["'_*~`\p{Pe}\p{Pf}\s\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\uFE0F\u200D]*$/u.test(
            committed,
          ))
      ) {
        return;
      }
      streamed = committed ? `${committed}\n\n${text}` : text;
      enqueue(streamed, false);
    }).then((answer) => {
      enqueue(answer, true);
      output.close();
    });
    await Promise.all([
      reply,
      this.options.playback.speak(
        this.client,
        sentences,
        this.options.speechMethod,
        () => !this.closed,
        this.options.maxTextLength,
      ),
    ]);
    return queued.some((clip) => clip.withdraw);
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
