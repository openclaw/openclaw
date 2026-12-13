/**
 * A short looping audio indicator played to the caller while the agent is
 * processing a turn, so a slow answer is not dead silence. It stops the
 * instant the agent starts speaking.
 *
 * The loop is 8 kHz mu-law, replayed 20 ms (160-byte) frames at a time. The
 * controller owns its own send path so the loop is never counted as assistant
 * speech by the idle / speech-accounting layer.
 */

export const PROCESSING_AUDIO_FRAME_BYTES = 160; // 20 ms of 8 kHz mu-law
export const PROCESSING_AUDIO_FRAME_MS = 20;

export type ProcessingAudioController = {
  /** Begin looping. Idempotent while already active. */
  start(): void;
  /** Stop looping and clear any queued loop audio. */
  stop(): void;
  /** True while the loop is active. */
  isActive(): boolean;
};

export function createProcessingAudioController(params: {
  /** Send one 20 ms mu-law frame to the carrier. Must bypass speech accounting. */
  sendFrame(frame: Buffer): void;
  /** Clear queued loop audio on the carrier (barge-in / stop). */
  clear(): void;
  /** The mu-law loop buffer (8 kHz). Replayed from the start after it ends. */
  loop: Buffer;
  onStateChange?(active: boolean): void;
}): ProcessingAudioController {
  let timer: ReturnType<typeof setInterval> | undefined;
  let offset = 0;

  const stop = (): void => {
    if (timer === undefined) {
      return;
    }
    clearInterval(timer);
    timer = undefined;
    offset = 0;
    params.clear();
    params.onStateChange?.(false);
  };

  const pump = (): void => {
    // Restart at the loop seam instead of sending a short final frame.
    if (offset + PROCESSING_AUDIO_FRAME_BYTES > params.loop.length) {
      offset = 0;
    }
    const frame = params.loop.subarray(offset, offset + PROCESSING_AUDIO_FRAME_BYTES);
    offset += PROCESSING_AUDIO_FRAME_BYTES;
    params.sendFrame(Buffer.from(frame));
  };

  return {
    start(): void {
      if (timer !== undefined || params.loop.length === 0) {
        return;
      }
      pump();
      timer = setInterval(pump, PROCESSING_AUDIO_FRAME_MS);
      params.onStateChange?.(true);
    },
    stop,
    isActive: () => timer !== undefined,
  };
}
