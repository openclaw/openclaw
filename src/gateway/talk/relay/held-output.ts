import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";

type HeldOutput = { deliver: () => void; audio?: true; captionReceivedAtMs?: number };

/**
 * Delays provider output while a forced consult decides who answers the person.
 *
 * A provider that always answers audio (Google Live) starts speaking when the person
 * stops, before the forced consult for that transcript begins. The relay cannot tell
 * that reply from one it requested, so it never chooses to drop output. Held audio is
 * dropped only when playback is cleared, by the provider or by a local cancel, which
 * makes the client flush it unplayed anyway. Everything else is delivered in order:
 * transcripts and marks always, audio by the next provider callback or the deadline. The
 * hold therefore behaves like a slower provider connection.
 */
export class TalkRealtimeRelayHeldOutput {
  private held: HeldOutput[] | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private replying = false;
  private requested = false;

  /**
   * `replyStartHoldMs` holds the start of a reply nobody asked for, because the
   * transcript of the speech it answers can trail its first audio.
   *
   * `deliverUnplayedCaption` delivers a caption whose audio was cleared while held. That
   * caption was not played late, so whatever dates it should use when it was received.
   */
  constructor(
    private readonly replyStartHoldMs = 0,
    private readonly deliverUnplayedCaption: (deliver: () => void, receivedAtMs: number) => void = (
      deliver,
    ) => deliver(),
  ) {}

  /** Hold provider output for at most `maxMs` from now; output already held stays held. */
  hold(maxMs: number): void {
    this.held ??= [];
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.release(), maxMs);
    this.timer.unref?.();
  }

  /** Deliver held output in order and stop holding. */
  release(): void {
    for (const output of this.take()) {
      output.deliver();
    }
  }

  /**
   * Playback is being cleared. Held audio would be flushed unheard, so it is dropped;
   * everything else held is delivered first, as it would have been without the hold.
   */
  clearAudio(): void {
    for (const output of this.take()) {
      if (output.captionReceivedAtMs !== undefined) {
        this.deliverUnplayedCaption(output.deliver, output.captionReceivedAtMs);
      } else if (!output.audio) {
        output.deliver();
      }
    }
    this.replying = false;
  }

  /** The relay asked the provider to speak: that reply is not delayed unless output is held. */
  settle(): void {
    this.requested = true;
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
          onAudio: (audio, metadata) => {
            if (!this.replying && !this.held) {
              if (!this.requested && this.replyStartHoldMs > 0) {
                this.hold(this.replyStartHoldMs);
              }
              this.requested = false;
            }
            this.replying = true;
            this.defer({ audio: true, deliver: () => request.onAudio(audio, metadata) });
          },
          onMark: (markName, acknowledge) =>
            this.defer({ deliver: () => request.onMark?.(markName, acknowledge) }),
          onTranscript: (role, ...transcript) => {
            if (role === "assistant") {
              this.defer({
                captionReceivedAtMs: Date.now(),
                deliver: () => request.onTranscript?.(role, ...transcript),
              });
              return;
            }
            // The person's words pass held output: they decide whether it stays held.
            request.onTranscript?.(role, ...transcript);
          },
          onClearAudio: (reason) => {
            this.clearAudio();
            request.onClearAudio(reason);
          },
          onEvent: deliverBefore((event) => {
            // Forced routing turns automatic replies off. A provider that announces its
            // responses honours that, so a response it announces was asked for.
            this.requested ||= event.direction === "server" && event.type === "response.created";
            request.onEvent?.(event);
          }),
          onResponseDone: deliverBefore((outcome) => {
            this.replying = false;
            request.onResponseDone?.(outcome);
          }),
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

/**
 * Records a caption whose audio was cleared unplayed and dates it by its arrival. Echo
 * matching looks back from when a caption was recorded. The hold delayed this one but
 * played none of it late, so its window must not move with the delay.
 */
export function dateCaptionByArrival(
  transcript: readonly { role: string; at: string }[],
  deliver: () => void,
  receivedAtMs: number,
): void {
  const last = transcript.at(-1);
  deliver();
  const recorded = transcript.at(-1);
  if (recorded && recorded !== last && recorded.role === "assistant") {
    recorded.at = new Date(receivedAtMs).toISOString();
  }
}
