import { parseDateStringTimestampMs } from "@openclaw/normalization-core/number-coercion";

export function createTranscriptSpeechOrder<T>() {
  const ordered: T[] = [];
  const timed: { start: number; turn: T }[] = [];
  function flushTimed() {
    timed.sort((a, b) => a.start - b.start);
    for (const { turn } of timed) {
      ordered.push(turn);
    }
    timed.length = 0;
  }
  return {
    add(turn: T, startedAt: string | null | undefined) {
      const start =
        startedAt && /(?:z|gmt|utc|[+-]\d{2}:?\d{2})$/iu.test(startedAt.trim())
          ? parseDateStringTimestampMs(startedAt.trim())
          : undefined;
      if (start === undefined) {
        flushTimed();
        ordered.push(turn);
      } else {
        timed.push({ start, turn });
      }
    },
    finish() {
      flushTimed();
      return ordered;
    },
  };
}

export function orderTranscriptSpeech<T extends { startedAt?: string | null }>(
  turns: readonly T[],
): T[] {
  const speech = createTranscriptSpeechOrder<T>();
  for (const turn of turns) {
    speech.add(turn, turn.startedAt);
  }
  return speech.finish();
}
