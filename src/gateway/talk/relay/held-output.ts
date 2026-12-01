import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";

type HeldOutput = { deliver: () => void; audio?: true };

/**
 * Delays provider output while a forced consult decides who answers the person.
 *
 * A provider that always answers audio (Google Live) starts speaking when the person
 * stops, before the forced consult for that transcript begins. The relay cannot tell
 * that reply from one it requested, so it never chooses to drop output. Held audio is
 * dropped only when the provider cancels it, which makes the client flush it unplayed
 * anyway. Everything else is delivered in order: transcripts and marks always, audio by
 * the next provider callback or the deadline. The hold therefore behaves like a slower
 * provider connection.
 */
export class TalkRealtimeRelayHeldOutput {
  private held: HeldOutput[] | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** Hold provider output for at most `maxMs`; output of an earlier hold is delivered first. */
  hold(maxMs: number): void {
    this.release();
    this.held = [];
    this.timer = setTimeout(() => this.release(), maxMs);
    this.timer.unref?.();
  }

  /** Deliver held output in order and stop holding. */
  release(): void {
    for (const output of this.take()) {
      output.deliver();
    }
  }

  /** Stop holding when nothing is held, so output the relay requests next is not delayed. */
  settle(): void {
    if (this.held?.length === 0) {
      this.take();
    }
  }

  bind(provider: RealtimeVoiceProviderPlugin): RealtimeVoiceProviderPlugin {
    return {
      ...provider,
      createBridge: (request) => {
        const deliverBefore =
          <Args extends unknown[]>(forward: ((...args: Args) => void) | undefined) =>
          (...args: Args) => {
            this.release();
            forward?.(...args);
          };
        return provider.createBridge({
          ...request,
          onAudio: (audio, metadata) =>
            this.defer({ audio: true, deliver: () => request.onAudio(audio, metadata) }),
          onMark: (markName, acknowledge) =>
            this.defer({ deliver: () => request.onMark?.(markName, acknowledge) }),
          onTranscript: (role, ...transcript) => {
            if (role === "assistant") {
              this.defer({ deliver: () => request.onTranscript?.(role, ...transcript) });
              return;
            }
            this.release();
            request.onTranscript?.(role, ...transcript);
          },
          onClearAudio: (reason) => {
            for (const output of this.take()) {
              if (!output.audio) {
                output.deliver();
              }
            }
            request.onClearAudio(reason);
          },
          onEvent: deliverBefore(request.onEvent),
          onResponseDone: deliverBefore(request.onResponseDone),
          onToolCall: deliverBefore(request.onToolCall),
          onReady: deliverBefore(request.onReady),
          onError: deliverBefore(request.onError),
          onClose: deliverBefore(request.onClose),
        });
      },
    };
  }

  private defer(output: HeldOutput): void {
    if (this.held) {
      this.held.push(output);
    } else {
      output.deliver();
    }
  }

  private take(): HeldOutput[] {
    const held = this.held ?? [];
    this.held = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    return held;
  }
}
