const MAX_DRAFT_DICTATION_RECORDING_IDS = 64;

export function mergeDraftDictationReceipts(
  previous?: readonly string[],
  next?: readonly string[],
): readonly string[] | undefined {
  return next?.length
    ? [...new Set([...(previous ?? []), ...next])].slice(-MAX_DRAFT_DICTATION_RECORDING_IDS)
    : previous;
}
