import { asOptionalRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";

export const MAX_LATEST_USER_REQUEST_CHARS = 800;

export interface CompactionDetails {
  consumedBeforeEntryId?: string;
  readFiles: string[];
  modifiedFiles: string[];
  latestUnresolvedUserRequest?: string;
  qualityDegraded?: true;
  summaryRefused?: true;
  historyDropped?: true;
}

export function readConsumedBoundary(value: unknown): string | undefined {
  const id = asOptionalRecord(value)?.consumedBeforeEntryId;
  return typeof id === "string" && id.length > 0 && id.length <= 256 ? id : undefined;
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
    ...(readConsumedBoundary(details)
      ? { consumedBeforeEntryId: readConsumedBoundary(details) }
      : {}),
    readFiles: details.readFiles,
    modifiedFiles: details.modifiedFiles,
    ...(latestUnresolvedUserRequest ? { latestUnresolvedUserRequest } : {}),
    ...(details.qualityDegraded === true ? { qualityDegraded: true as const } : {}),
    ...(details.summaryRefused === true ? { summaryRefused: true as const } : {}),
    ...(details.historyDropped === true ? { historyDropped: true as const } : {}),
  };
}
