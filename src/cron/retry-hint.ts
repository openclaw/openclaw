import type { FailoverReason } from "../agents/failover/signal.js";

export type CronRetryOn = "rate_limit" | "overloaded" | "network" | "timeout" | "server_error";

type CronRetryHint = {
  retryable: boolean;
  category?: CronRetryOn;
};

type CronRetryHintInput = {
  error: string | undefined;
  retryOn?: CronRetryOn[];
  classifiedReason?: FailoverReason | null;
  executionStarted?: boolean;
};

const SERVER_ERROR_PATTERN =
  /\b(?:https?|status(?:[ _]code)?|response(?:[ _]code)?|http(?:[ _]status)?)\b[\s:=#"']{0,4}5\d{2}\b|\b5\d{2}\b[\s:)\].,-]*(?:internal server error|server error|bad gateway|service unavailable|gateway time-?out)\b|\binternal server error\b|\bbad gateway\b|\bservice unavailable\b|\bgateway time-?out\b|\b5xx\b|^\s*5\d{2}\s*$/i;

const RATE_LIMIT_PATTERN =
  /\b(?:https?(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?|response(?:[ _-]?code)?|http(?:[ _-]?status)?)\b[\s:=#"'(]{0,6}429\b|\b(?:provider\s+)?api[ _-]?error\b[\s:=#"'(]{0,6}429\b|\b(?:requested\s+)?url\s+returned\s+error\b[\s:=#"'(]{0,6}429\b|\b429\b[\s:)\].,-]*(?:rate[_ -]?limit(?:ed|ing)?(?:[_ -](?:error|exceeded|reached))?|too many requests|resource has been exhausted|quota(?:\s+(?:exceeded|exhausted|depleted|reached))?)\b|\brate[_ -]?limit(?:ed|ing)?(?:[_ -](?:error|exceeded|reached))?\b|\btoo many requests\b|\bresource has been exhausted\b|\btokens per day\b|^\s*429\s*$/i;

const SESSION_LIFECYCLE_CLAIM_ERROR_PATTERN =
  /^(?:(?:CronSessionLifecycleClaimError|Error): )?Session "[^"\n]+" (?:changed|was deleted) while starting work(?: \([a-z ]+\))?\. Retry\.$/;

const TRANSIENT_PATTERNS: Record<CronRetryOn, RegExp> = {
  rate_limit: RATE_LIMIT_PATTERN,
  overloaded:
    /^\s*529(?:\s*$|[\s:)\].,-]*(?:api\b.*\bbusy\b|(?:please\s+)?try\s+again\b))|\b(?:https?(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?|response(?:[ _-]?code)?|http(?:[ _-]?status)?|(?:provider\s+)?api[ _-]?error|(?:requested\s+)?url\s+returned\s+error)\b[\s:=#"'(]{0,6}529\b|\boverloaded(?:_error)?\b|high demand|temporar(?:ily|y) overloaded|capacity exceeded/i,
  network:
    /(network|fetch failed|socket|econnreset|econnrefused|eai_again|enetdown|ehostunreach|ehostdown|enetreset|enetunreach|epipe)/i,
  timeout: /(timeout|timed out|stalled before execution start|etimedout)/i,
  server_error: SERVER_ERROR_PATTERN,
};

export function resolveCronExecutionRetryHint(input: CronRetryHintInput): CronRetryHint {
  const { error, retryOn, classifiedReason, executionStarted } = input;
  const keys = retryOn?.length ? retryOn : (Object.keys(TRANSIENT_PATTERNS) as CronRetryOn[]);
  const classified = classifiedReason === "interrupted" ? "timeout" : classifiedReason;
  if (classified) {
    return keys.includes(classified as CronRetryOn)
      ? { retryable: true, category: classified as CronRetryOn }
      : { retryable: false };
  }
  if (!error) {
    return { retryable: false };
  }
  if (SESSION_LIFECYCLE_CLAIM_ERROR_PATTERN.test(error)) {
    return { retryable: executionStarted !== true };
  }
  for (const key of keys) {
    if (TRANSIENT_PATTERNS[key]?.test(error)) {
      return { retryable: true, category: key };
    }
  }
  return { retryable: false };
}
