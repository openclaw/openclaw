import { asOptionalRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";

export const MAX_LATEST_USER_REQUEST_CHARS = 800;

export interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
  latestUnresolvedUserRequest?: string;
  qualityDegraded?: true;
  summaryRefused?: true;
  historyDropped?: true;
  discardSearchReplayThrough?: number;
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
  return {
    readFiles: details.readFiles,
    modifiedFiles: details.modifiedFiles,
    ...(latestUnresolvedUserRequest ? { latestUnresolvedUserRequest } : {}),
    ...(details.qualityDegraded === true ? { qualityDegraded: true as const } : {}),
    ...(details.summaryRefused === true ? { summaryRefused: true as const } : {}),
    ...(details.historyDropped === true ? { historyDropped: true as const } : {}),
    ...(typeof details.discardSearchReplayThrough === "number" &&
    Number.isSafeInteger(details.discardSearchReplayThrough)
      ? { discardSearchReplayThrough: details.discardSearchReplayThrough }
      : {}),
  };
}
