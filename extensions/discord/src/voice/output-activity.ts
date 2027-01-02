import { DISCORD_REALTIME_PLAYBACK_IDLE_MS } from "./realtime-player.runtime.js";

export function resolveDiscordOutputAudioDelta(
  previous: { sourceAudioBytes: number; sinkAudioBytes: number },
  sourceAudioBytes: number,
) {
  const sinkAudioBytes =
    Math.floor((previous.sourceAudioBytes + sourceAudioBytes) / 2) * 8 - previous.sinkAudioBytes;
  return { audioMs: sinkAudioBytes / 192, sourceAudioBytes, sinkAudioBytes };
}

export function hasDiscordOutputIdleSilence(
  activity: { sinkAudioBytes: number },
  lastAudiblePcmEndBytes: number,
): boolean {
  return (
    activity.sinkAudioBytes - lastAudiblePcmEndBytes >= DISCORD_REALTIME_PLAYBACK_IDLE_MS * 192
  );
}
