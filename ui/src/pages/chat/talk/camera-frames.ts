import type { RealtimeTalkCameraOwner } from "./camera-owner.ts";
import { captureRealtimeTalkVideoFrame, type RealtimeTalkVideoFrame } from "./video.ts";

type FramePublisherOptions<T> = {
  camera: () => RealtimeTalkCameraOwner | undefined;
  maxBytes: () => number;
  bounds?: { width: number; height: number };
  message: (frame: RealtimeTalkVideoFrame) => T;
  send: (message: T) => void | Promise<void>;
  onError: (error: unknown) => void;
};

// Schedule after the preceding send finishes. A track switch or stop invalidates a
// capture already waiting on the video element, including a late device-permission grant.
export class RealtimeTalkCameraFramePublisher<T> {
  private generation = 0;
  private timer?: ReturnType<typeof globalThis.setTimeout>;
  private running = false;
  private sent = false;

  constructor(private readonly options: FramePublisherOptions<T>) {}

  hasSentFrame(): boolean {
    return this.running && this.sent && this.options.camera()?.hasUsableTrack() === true;
  }

  start(): void {
    if (this.running || !this.options.camera()?.video) {
      return;
    }
    this.running = true;
    this.schedule(this.generation, 0);
  }

  stop(): void {
    this.generation++;
    this.running = false;
    this.sent = false;
    globalThis.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(generation: number, delayMs: number): void {
    this.timer = globalThis.setTimeout(() => void this.publish(generation), delayMs);
  }

  private async publish(generation: number): Promise<void> {
    const camera = this.options.camera();
    const video = camera?.video;
    if (generation !== this.generation) {
      return;
    }
    if (!video || !camera.hasLiveTrack()) {
      this.stop();
      return;
    }
    try {
      if (camera.hasUsableTrack()) {
        const frame = await captureRealtimeTalkVideoFrame(
          video,
          this.options.maxBytes(),
          this.options.message,
          this.options.bounds,
        );
        if (generation !== this.generation || video !== camera.video) {
          return;
        }
        if (camera.hasUsableTrack()) {
          await this.options.send(this.options.message(frame));
          if (generation !== this.generation) {
            return;
          }
          this.sent = true;
        }
      }
      this.schedule(generation, 1_000);
    } catch (error) {
      if (generation === this.generation) {
        this.stop();
        this.options.onError(error);
      }
    }
  }
}
