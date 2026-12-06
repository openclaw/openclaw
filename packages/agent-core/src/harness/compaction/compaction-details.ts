/** The details a generated compaction boundary persists. */
import { asOptionalRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";

/** Longest run-owned request a boundary carries; longer persisted values are dropped on read. */
export const MAX_LATEST_USER_REQUEST_CHARS = 800;

/** File-operation details stored on generated compaction entries. */
export interface CompactionDetails {
  /** Files read in the compacted history. */
  readFiles: string[];
  /** Files modified in the compacted history. */
  modifiedFiles: string[];
  /** Run-owned request that remains active across another compaction generation. */
  latestUnresolvedUserRequest?: string;
  /** The best available summary was committed without passing the safeguard audit. */
  qualityDegraded?: true;
  /** Recent history was retained without a new summary after a provider refusal. */
  summaryRefused?: true;
  /**
   * Deterministic model-switch handoff: the summary is a bounded selection of history, not
   * a model-written checkpoint. Compactors summarize past it from the previous checkpoint.
   */
  modelSwitchHandoff?: { to: string; from?: string };
}

export function parseCompactionDetails(value: unknown): CompactionDetails | undefined {
  const details = asOptionalRecord(value);
  if (!details || !isStringArray(details.readFiles) || !isStringArray(details.modifiedFiles)) {
    return undefined;
  }
  const request = details.latestUnresolvedUserRequest;
  const latestUnresolvedUserRequest =
    typeof request === "string" && request.length <= MAX_LATEST_USER_REQUEST_CHARS
      ? request
      : undefined;
  const handoff = asOptionalRecord(details.modelSwitchHandoff);
  return {
    readFiles: details.readFiles,
    modifiedFiles: details.modifiedFiles,
    ...(latestUnresolvedUserRequest ? { latestUnresolvedUserRequest } : {}),
    ...(details.qualityDegraded === true ? { qualityDegraded: true as const } : {}),
    ...(details.summaryRefused === true ? { summaryRefused: true as const } : {}),
    ...(typeof handoff?.to === "string"
      ? {
          modelSwitchHandoff: {
            to: handoff.to,
            ...(typeof handoff.from === "string" ? { from: handoff.from } : {}),
          },
        }
      : {}),
  };
}
