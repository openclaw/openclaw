import { asOptionalRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";

export const MAX_LATEST_USER_REQUEST_CHARS = 800;

export interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
  latestUnresolvedUserRequest?: string;
  qualityDegraded?: true;
  summaryRefused?: true;
  historyDropped?: true;
  searchReplayCutoffs?: Record<string, number>;
}

export function parseCompactionDetails(value: unknown): CompactionDetails | undefined {
  const details = asOptionalRecord(value);
  if (!details || !isStringArray(details.readFiles) || !isStringArray(details.modifiedFiles)) {
    return undefined;
  }
  const searchReplayCutoffs = Object.fromEntries(
    Object.entries(asOptionalRecord(details.searchReplayCutoffs) ?? {}).filter(
      (entry): entry is [string, number] =>
        /^[a-z0-9]{2,16}$/.test(entry[0]) &&
        typeof entry[1] === "number" &&
        Number.isSafeInteger(entry[1]),
    ),
  );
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
    ...(Object.keys(searchReplayCutoffs).length ? { searchReplayCutoffs } : {}),
  };
}
