import type { AudioPlayer, AudioResource } from "@discordjs/voice";
import type { DiscordAudioWorkerOptions } from "./audio-worker-protocol.js";
import { loadDiscordVoiceSdk } from "./sdk-runtime.js";

export const DISCORD_REALTIME_PLAYBACK_IDLE_MS = 2_000;

export type DiscordRealtimePlayerRequest = {
  isReady: () => boolean;
  createResource: () => AudioResource;
  onStart: () => void;
  onRetiring: () => boolean;
  onIdle: () => void;
  onError: (error: unknown) => void;
};

export class DiscordRealtimePlayer {
  private current: DiscordRealtimePlayerRequest | undefined;
  private queue: DiscordRealtimePlayerRequest[] = [];
  private changing = false;
  private closed = false;
  private holds = 0;

  hold(hold: boolean): void {
    this.holds = Math.max(0, this.holds + (hold ? 1 : -1));
    this.drain();
  }
  private readonly onIdle = () => {
    const request = this.current;
    this.current = undefined;
    if (request) {
      this.transition(() => request.onIdle());
    }
  };

  constructor(
    private readonly player: AudioPlayer,
    readonly timeoutConfig?: Pick<DiscordAudioWorkerOptions, "timeouts">,
  ) {
    const stop = player.stop.bind(player);
    player.stop = (force) => {
      const request = this.current;
      if (request && !force && !request.onRetiring()) {
        return false;
      }
      return stop(force);
    };
    player.on(loadDiscordVoiceSdk().AudioPlayerStatus.Idle, this.onIdle);
  }

  enqueue(request: DiscordRealtimePlayerRequest): void {
    if (this.closed || this.current === request) {
      return;
    }
    if (!this.queue.includes(request)) {
      this.queue.push(request);
    }
    this.drain();
  }

  isRetiring(request: DiscordRealtimePlayerRequest): boolean {
    if (this.current !== request) {
      return false;
    }
    const state = this.player.state;
    return (
      state.status !== loadDiscordVoiceSdk().AudioPlayerStatus.Idle &&
      state.resource.silenceRemaining >= 0
    );
  }

  cancel(request: DiscordRealtimePlayerRequest): void {
    this.queue = this.queue.filter((queued) => queued !== request);
    if (this.current !== request) {
      this.drain();
      return;
    }
    this.current = undefined;
    this.transition(() => this.player.stop(true));
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.queue = [];
    this.current = undefined;
    this.player.off(loadDiscordVoiceSdk().AudioPlayerStatus.Idle, this.onIdle);
    this.player.stop(true);
  }

  transition(action: () => void): void {
    const wasChanging = this.changing;
    this.changing = true;
    try {
      action();
    } finally {
      this.changing = wasChanging;
      this.drain();
    }
  }

  private drain(): void {
    if (this.closed || this.changing || this.current || this.holds > 0) {
      return;
    }
    const next = this.queue[0];
    if (!next?.isReady()) {
      return;
    }
    this.queue.shift();
    this.current = next;
    this.transition(() => {
      try {
        this.player.play(next.createResource());
        next.onStart();
      } catch (error) {
        this.current = undefined;
        this.player.stop(true);
        next.onError(error);
      }
    });
  }
}
