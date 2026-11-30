import type { RealtimeVoiceCloseOptions } from "../../../../../src/talk/provider-types.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { t } from "../../../i18n/index.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import type { GatewaySpeechPlayback } from "../../../lib/speech-playback.ts";
import { isTerminalFailureChatSendAck, type ChatSendAck } from "../chat-send-ack.ts";
import { ComposerDictationSession } from "../composer-dictation-session.ts";
import {
  waitForChatResult,
  type RealtimeTalkCallbacks,
  type RealtimeTalkTransport,
} from "./shared.ts";
import { PlaybackSpeechInterrupt, type SpeechInterruptHandoff } from "./speech-interrupt.ts";

export type SplitTalkOptions = {
  silenceTimeoutMs: number;
  speechMethod: "talk.speak" | "tts.speak";
  sendMessage: (message: string, runId: string) => Promise<ChatSendAck>;
  playback: GatewaySpeechPlayback;
  maxTextLength?: number;
  /** Barge-in: cut reply playback when the user speaks over it. Defaults on (unset). */
  interruptOnSpeech?: boolean;
};

/** Split Talk uses the same capture, chat, and speech owners as the composer. */
export class SplitTalkTransport implements RealtimeTalkTransport {
  private capture: ComposerDictationSession | null = null;
  private closed: RealtimeVoiceCloseOptions["disposition"];
  private runId: string | undefined;
  private chatAbort: AbortController | undefined;
  private monitor: PlaybackSpeechInterrupt | null = null;

  constructor(
    private readonly client: GatewayBrowserClient,
    private readonly sessionKey: string,
    private readonly callbacks: RealtimeTalkCallbacks,
    private readonly options: SplitTalkOptions,
    private readonly inputDeviceId?: string,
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
    const monitor = this.monitor;
    this.monitor = null;
    monitor?.stop();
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

  private async listen(handoff?: SpeechInterruptHandoff | null): Promise<void> {
    if (this.closed) {
      handoff?.release();
      return;
    }
    const capture = new ComposerDictationSession(
      this.client,
      {
        onReady: () => this.callbacks.onStatus?.("listening"),
        onError: (message) => this.fail(new Error(message)),
        onLevel: (level) => this.callbacks.onInputLevel?.(level),
        onTranscriptChange: () => undefined,
        onSilence: () => void this.completeTurn(capture),
      },
      {
        sessionKey: this.sessionKey,
        inputDeviceId: this.inputDeviceId,
        silenceTimeoutMs: this.options.silenceTimeoutMs,
        ...(handoff ? { handoff } : {}),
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
      let handoff: SpeechInterruptHandoff | null = null;
      if (text) {
        const answer = await this.send(text);
        if (this.closed) {
          return;
        }
        if (answer) {
          handoff = await this.playReply(answer);
        }
      }
      if (this.closed) {
        handoff?.release();
        return;
      }
      await this.listen(handoff);
    } catch (error) {
      this.fail(error);
    }
  }

  /** Plays the reply, listening for barge-in unless interruptOnSpeech is false. */
  private async playReply(answer: string): Promise<SpeechInterruptHandoff | null> {
    const playback = this.options.playback;
    const speak = () =>
      playback.speak(
        this.client,
        answer,
        this.options.speechMethod,
        () => !this.closed,
        this.options.maxTextLength,
      );
    if (this.options.interruptOnSpeech === false) {
      await speak();
      return null;
    }
    // Cancel only the current speech; Talk keeps shared playback ownership so a
    // later Read aloud still supersedes the call. Split Talk awaits the full answer
    // before speaking, so the run is finished and barge-in only cuts playback.
    const monitor = new PlaybackSpeechInterrupt(() => playback.interruptSpeech(), {
      inputDeviceId: this.inputDeviceId,
    });
    this.monitor = monitor;
    try {
      await monitor.start();
      if (this.closed) {
        return null;
      }
      await speak();
      return monitor.handoff();
    } finally {
      monitor.stop();
      if (this.monitor === monitor) {
        this.monitor = null;
      }
    }
  }

  private async send(message: string): Promise<string> {
    const runId: string = crypto.randomUUID();
    this.runId = runId;
    const controller = new AbortController();
    this.chatAbort = controller;
    const waiting = {
      client: this.client,
      runId,
      timeoutMs: 120_000,
      timeoutMessage: t("chat.voice.replyTimedOut"),
      signal: controller.signal,
    };
    // A terminal event can precede the admission ACK; subscribe before sending.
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
    // Status callbacks can synchronously stop Talk; commit detachment first.
    this.stop({ disposition: "detach" });
    this.callbacks.onStatus?.("error", formatUiError(error));
  }
}
