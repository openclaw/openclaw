import {
  MAX_DATE_TIMESTAMP_MS,
  resolveExpiresAtMsFromEpochSeconds,
} from "openclaw/plugin-sdk/number-runtime";
import {
  clampPercent,
  PROVIDER_LABELS,
  type ProviderUsageSnapshot,
  type UsageWindow,
} from "openclaw/plugin-sdk/provider-usage";
import {
  normalizeOptionalString,
  parseStrictFiniteNumber,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import {
  formatCalendarResetTime,
  formatRelativeDuration,
  formatResetDuration,
  readCodexUsageRetry,
} from "./rate-limit-time.js";

const CODEX_LIMIT_ID = "codex";
// Codex exposes Reserve as a distinct backend-authorized route, not ordinary Luna usage.
const CODEX_RESERVE_ROUTE = "gpt-reserve";
const CODEX_RESERVE_USAGE_NOTICE =
  "Luna Reserve is a separate, backend-authorized route. Ordinary Luna does not use this reserve, even with Fast off. An unused reserve does not establish eligibility or per-request billing. Ordinary usage may consume credits after included limits are reached.";
const LIMIT_WINDOW_KEYS = ["primary", "secondary"] as const;
const ONE_DAY_MS = 24 * 60 * 60_000;
const DAY_WINDOW_MINUTES = 24 * 60;
const WEEKLY_WINDOW_MINUTES = 7 * DAY_WINDOW_MINUTES;
const WEEKLY_RESET_GAP_MS = 3 * ONE_DAY_MS;
// Native usageLimitExceeded also covers API quota and plans without Codex access.
const CODEX_USAGE_LIMIT_MESSAGE_PREFIX = "Codex reported a usage or quota limit.";
const CODEX_USAGE_LIMIT_STATE_MISMATCH_MESSAGE =
  "Codex rejected the request with a usage-limit error, but its current account usage does not report an exhausted limit.";

// These are the recovery messages emitted by Codex's UsageLimitReachedError.
const workspaceLimitMessages = [
  [
    "workspace_owner_credits_depleted",
    "Your workspace is out of credits. Add credits to continue.",
  ],
  [
    "workspace_member_credits_depleted",
    "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
  ],
  [
    "workspace_owner_usage_limit_reached",
    "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
  ],
  [
    "workspace_member_usage_limit_reached",
    "You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.",
  ],
] as const;
const billingMessage = "Quota exceeded. Check your plan and billing details.";
const planUpgradeMessage =
  "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.";

// Sparse updates may omit fields; an invalid optional value must not discard
// the other window or account metadata.
const optionalNumber = z.number().optional().catch(undefined);
const optionalBoolean = z.boolean().optional().catch(undefined);
const rateLimitWindowSchema = z
  .object({
    usedPercent: optionalNumber,
    resetsAt: optionalNumber,
    windowDurationMins: optionalNumber,
  })
  .transform((window) => ({
    usedPercent: window.usedPercent,
    resetsAtMs:
      resolveExpiresAtMsFromEpochSeconds(window.resetsAt, { maxMs: MAX_DATE_TIMESTAMP_MS }) ?? 0,
    windowDurationMins: window.windowDurationMins,
  }))
  .optional()
  .catch(undefined);
const creditsSchema = z
  .object({
    hasCredits: optionalBoolean,
    unlimited: optionalBoolean,
    balance: z.preprocess(parseStrictFiniteNumber, optionalNumber),
  })
  .optional()
  .catch(undefined);
const rateLimitSnapshotSchema = z
  .looseObject({
    primary: rateLimitWindowSchema,
    secondary: rateLimitWindowSchema,
    credits: creditsSchema,
  })
  .transform((snapshot) => ({
    primary: snapshot.primary,
    secondary: snapshot.secondary,
    credits: snapshot.credits,
    limitId: normalizeOptionalString(snapshot.limitId),
    limitName: normalizeOptionalString(snapshot.limitName),
    planType: normalizeOptionalString(snapshot.planType),
    rateLimitReachedType: normalizeOptionalString(snapshot.rateLimitReachedType),
  }));
type RateLimitSnapshot = z.infer<typeof rateLimitSnapshotSchema>;

type LimitWindowKey = (typeof LIMIT_WINDOW_KEYS)[number];

type RateLimitReset = NonNullable<z.infer<typeof rateLimitWindowSchema>>;

type RateLimitWindowEntry = {
  key: LimitWindowKey;
  window: RateLimitReset;
};

export type CodexAccountUsageSummary = {
  usageLine?: string;
  blocked: boolean;
  blockedUntilText?: string;
  blockedResetRelative?: string;
  blockingPeriod?: string;
  blockingReason?: string;
};

type CodexUsageLimitInput = {
  message?: string | null;
  codexErrorInfo?: JsonValue | null;
  rateLimits?: JsonValue;
  /** Omitted for a cached snapshot. */
  rateLimitsSource?: "request" | "account";
  nowMs?: number;
};

export type CodexUsageLimitNotice = {
  message: string;
  nativeUsageLimit?: string;
  resetAtMs?: number;
  retry?: ReturnType<typeof readCodexUsageRetry>;
  requestLimitId?: string;
  namedLimitId?: string;
  needsRateLimits: boolean;
  code?: string;
};

export function resolveCodexUsageLimitNotice(
  params: CodexUsageLimitInput,
  previous?: Pick<CodexUsageLimitNotice, "retry" | "requestLimitId" | "namedLimitId">,
): CodexUsageLimitNotice | undefined {
  if (params.codexErrorInfo !== "usageLimitExceeded") {
    return undefined;
  }
  const message = normalizeOptionalString(params.message);
  const nowMs = params.nowMs ?? Date.now();
  const ordinaryUsageAllowed = readOrdinaryUsageAllowed(params.rateLimits);
  const snapshots = collectCodexRateLimitSnapshots(params.rateLimits);
  const named = /^you[’']ve hit your usage limit for (.+?)\. (?=Switch to another model)/iu.exec(
    message ?? "",
  )?.[1];
  const requestLimitId =
    (params.rateLimitsSource === "request" && isJsonObject(params.rateLimits)
      ? normalizeOptionalString(params.rateLimits.limitId)
      : undefined) ?? previous?.requestLimitId;
  const scoped = selectRefusalBuckets(snapshots, {
    message,
    name: named,
    requestLimitId,
    namedLimitId: previous?.namedLimitId,
  });
  const modelLimit = Boolean(named || (requestLimitId && requestLimitId !== CODEX_LIMIT_ID));
  const candidates = scoped.filter(snapshotHasDisplayableData);
  const blocking = selectBlockingRateLimitSnapshot(candidates, ordinaryUsageAllowed);
  const workspaceReason = workspaceLimitMessages.find(([, text]) => message?.startsWith(text));
  const nativeUsageLimit = message?.match(/^you[’']ve (?:hit|reached) your usage limit\b/iu)?.[0];
  const snapshotCode = (blocking ?? candidates[0])?.rateLimitReachedType;
  // Account state can outlive the refusal that produced it. Discard a conflicting
  // bucket until the error's own snapshot or a fresh read supplies a timed window.
  const conflictingSnapshot =
    nativeUsageLimit &&
    snapshotCode &&
    snapshotCode !== "rate_limit_reached" &&
    params.rateLimitsSource !== "request";
  const code = workspaceReason?.[0] ?? (conflictingSnapshot ? undefined : snapshotCode);
  const mismatch =
    params.rateLimitsSource === "account" &&
    !blocking &&
    (modelLimit
      ? candidates.length > 0
      : ordinaryUsageAllowed === true ||
        (ordinaryUsageAllowed === undefined && candidates.length > 0));
  const prefix = mismatch
    ? CODEX_USAGE_LIMIT_STATE_MISMATCH_MESSAGE
    : CODEX_USAGE_LIMIT_MESSAGE_PREFIX;
  // Native QuotaExceeded, UsageNotIncluded and workspace spending failures share
  // usageLimitExceeded with timed usage windows. Their remedies do not expire at a window reset.
  const timedUsage = (!code || code === "rate_limit_reached") && (!message || nativeUsageLimit);
  if (!timedUsage) {
    const advice =
      [billingMessage, planUpgradeMessage].find((text) => message?.startsWith(text)) ??
      workspaceReason?.[1] ??
      workspaceLimitMessages.find(([reason]) => reason === code)?.[1] ??
      "Check your plan and billing details.";
    return { message: `${prefix} ${advice}`, needsRateLimits: false, code };
  }
  const entries = blocking && !conflictingSnapshot ? readWindowEntries(blocking) : [];
  const exhausted = selectExhaustedWindow(entries, blocking?.rateLimitReachedType, nowMs);
  const observedReset =
    exhausted && exhausted.window.resetsAtMs > nowMs ? exhausted.window.resetsAtMs : undefined;
  // The in-turn update marker covers ordinary Codex only. A named bucket can
  // still supply display context without setting Retry-After or blocking a profile.
  const windowMatchesRequest =
    blocking && (isCodexLimitSnapshot(blocking) || params.rateLimitsSource !== undefined);
  const retry = previous?.retry ?? readCodexUsageRetry(message, nowMs);
  const deadline = retry?.atMs ?? observedReset;
  const resetAtMs = windowMatchesRequest && exhausted ? deadline : undefined;
  const parts: string[] = [prefix];
  if (exhausted && blocking && (isCodexLimitSnapshot(blocking) || modelLimit)) {
    const period =
      exhausted.window.windowDurationMins === 5 * 60
        ? "5-hour"
        : formatBlockingLimitPeriod(exhausted, entries);
    const label = modelLimit && !blocking.limitName ? undefined : formatLimitLabel(blocking);
    const limit = [windowMatchesRequest && period, label, "limit"].filter(Boolean).join(" ");
    parts.push(`You’ve reached ${label ? "your" : "this model’s"} ${limit}.`);
  }
  if (retry && (retry.atMs !== undefined || resetAtMs === undefined)) {
    parts.push(`Codex says to try again ${retry.hint}.`);
  } else if (resetAtMs !== undefined) {
    parts.push(
      `Next reset in ${formatRelativeDuration(resetAtMs - nowMs)}, ${formatCalendarResetTime(resetAtMs, nowMs)}.`,
    );
  } else if (named && observedReset !== undefined) {
    parts.push(`Codex last reported a reset for ${formatCalendarResetTime(observedReset, nowMs)}.`);
  } else if (!mismatch) {
    parts.push("OpenClaw could not determine a reset time from Codex.");
  }
  // Keep the recovery action ahead of promotional prose. The 300-character
  // reply budget also has to fit the host’s tool-side-effect note.
  const upgrade = message?.match(/\bupgrade to (Plus|Pro)\b/iu);
  if (message && /\b(?:purchase|buy) (?:more )?credits\b/iu.test(message)) {
    const url = message.match(/https:\/\/chatgpt\.com\/(?:codex\/)?settings\/usage(?=\s|$)/u)?.[0];
    parts.push(
      url ? `To purchase more credits, visit ${url}.` : "You can purchase more credits in ChatGPT.",
    );
  } else if (upgrade) {
    parts.push(`You can upgrade to ${upgrade[1]} in ChatGPT.`);
  } else if (message?.includes("send a request to your admin")) {
    parts.push("Ask your admin for more access.");
  } else if (mismatch && !retry) {
    parts.push("Retry the request, switch Codex accounts, or choose another model.");
  } else {
    parts.push("You can switch Codex accounts or choose another model.");
  }
  return {
    message: parts.join(" "),
    nativeUsageLimit,
    resetAtMs,
    retry,
    requestLimitId,
    namedLimitId:
      named && !requestLimitId && scoped.length <= 1
        ? (scoped[0]?.limitId ?? previous?.namedLimitId)
        : undefined,
    needsRateLimits: params.rateLimitsSource !== "account" && resetAtMs === undefined,
    code,
  };
}

export function formatCodexUsageLimitErrorMessage(
  params: CodexUsageLimitInput,
): string | undefined {
  return resolveCodexUsageLimitNotice(params)?.message;
}

export function summarizeCodexRateLimits(
  value: JsonValue | undefined,
  nowMs = Date.now(),
): string | undefined {
  const snapshots = collectCodexRateLimitSnapshots(value).filter(snapshotHasDisplayableData);
  if (snapshots.length === 0) {
    return undefined;
  }
  const summaries = snapshots
    .slice(0, 4)
    .map((snapshot) => summarizeRateLimitSnapshot(snapshot, nowMs))
    .filter((summary): summary is string => summary !== undefined);
  if (summaries.length === 0) {
    return undefined;
  }
  return [summaries.join("; "), reserveUsageNotice(snapshots)].filter(Boolean).join(". ");
}

export function hasCodexRateLimitSnapshots(value: JsonValue | undefined): boolean {
  return collectCodexRateLimitSnapshots(value).length > 0;
}

export function summarizeCodexAccountRateLimits(
  value: JsonValue | undefined,
  nowMs = Date.now(),
): string[] | undefined {
  const summary = summarizeCodexAccountUsage(value, nowMs);
  if (!summary) {
    return undefined;
  }
  if (!summary.blocked) {
    return ["Codex is available."];
  }
  return [
    summary.blockedUntilText
      ? `Codex is paused until ${summary.blockedUntilText}.`
      : "Codex is paused by a usage limit.",
    summary.blockingReason
      ? `Your ${summary.blockingReason}.`
      : "Your Codex usage limit is reached.",
  ];
}

export function summarizeCodexAccountUsage(
  value: JsonValue | undefined,
  nowMs = Date.now(),
): CodexAccountUsageSummary | undefined {
  const ordinaryUsageAllowed = readOrdinaryUsageAllowed(value);
  if (ordinaryUsageAllowed === null) {
    return undefined;
  }
  const snapshot = collectCodexRateLimitSnapshots(value).find(isCodexLimitSnapshot);
  if (ordinaryUsageAllowed !== undefined) {
    return {
      usageLine: snapshot ? formatUsageLine(snapshot) : undefined,
      blocked: !ordinaryUsageAllowed,
      ...(!ordinaryUsageAllowed ? { blockingReason: "Codex usage limit is reached" } : {}),
    };
  }
  return snapshot && snapshotHasDisplayableData(snapshot)
    ? summarizeRateLimitUsage(
        snapshot,
        snapshotHasLimitBlock(snapshot) ? snapshot : undefined,
        nowMs,
      )
    : undefined;
}

function summarizeRateLimitUsage(
  usageSnapshot: RateLimitSnapshot,
  blockingSnapshot: RateLimitSnapshot | undefined,
  nowMs: number,
): CodexAccountUsageSummary {
  const blockingEntries = blockingSnapshot ? readWindowEntries(blockingSnapshot) : [];
  const blockingWindowEntry = selectRateLimitWindowEntry(blockingEntries, nowMs);
  const blockingWindow = blockingWindowEntry?.window;
  const blockingReset =
    blockingWindow && blockingWindow.resetsAtMs > nowMs ? blockingWindow : undefined;
  const blockingPeriod = formatBlockingLimitPeriod(blockingWindowEntry, blockingEntries);
  const blockingReason = blockingPeriod
    ? `${blockingPeriod} Codex usage limit is reached`
    : blockingSnapshot
      ? "Codex usage limit is reached"
      : undefined;
  return {
    usageLine: formatUsageLine(usageSnapshot),
    blocked: Boolean(blockingSnapshot),
    ...(blockingReset
      ? {
          blockedUntilText: `${formatCalendarResetTime(blockingReset.resetsAtMs, nowMs)} (in ${formatRelativeDuration(blockingReset.resetsAtMs - nowMs)})`,
          blockedResetRelative: `in ${formatRelativeDuration(blockingReset.resetsAtMs - nowMs)}`,
        }
      : {}),
    ...(blockingPeriod ? { blockingPeriod } : {}),
    ...(blockingReason ? { blockingReason } : {}),
  };
}

export function buildCodexAppServerUsageSnapshot(
  value: unknown,
  options: { accountDetails?: boolean } = {},
): ProviderUsageSnapshot {
  const snapshots = collectCodexRateLimitSnapshots(value);
  const snapshot = snapshots.find(isCodexLimitSnapshot) ?? snapshots[0];
  const entries = snapshot ? readWindowEntries(snapshot) : [];
  const windows = entries
    .map((entry) => readProviderUsageWindow(entry, entries))
    .filter((window): window is UsageWindow => Boolean(window));
  const summary = reserveUsageNotice(snapshots);
  const result: ProviderUsageSnapshot = {
    ...(summary ? { summary } : {}),
    provider: "openai",
    displayName: PROVIDER_LABELS.openai,
    windows,
    ...(snapshot ? { plan: resolveCodexProviderUsagePlan(snapshot) } : {}),
  };
  if (options.accountDetails && snapshot) {
    result.plan = snapshot.planType;
    for (const extra of snapshots) {
      if (extra === snapshot) {
        continue;
      }
      const extraEntries = readWindowEntries(extra);
      for (const entry of extraEntries) {
        const window = readProviderUsageWindow(entry, extraEntries);
        if (window) {
          windows.push({ ...window, groupLabel: formatLimitLabel(extra) });
        }
      }
    }
    const credits = snapshot.credits;
    const balance = credits?.balance;
    if (balance !== undefined && balance >= 0 && credits?.unlimited !== true) {
      result.billing = [{ type: "balance", amount: balance, unit: "credits" }];
    }
  }
  return result;
}

function selectRefusalBuckets(
  snapshots: RateLimitSnapshot[],
  {
    message,
    name,
    requestLimitId,
    namedLimitId,
  }: {
    message?: string;
    name?: string;
    requestLimitId?: string;
    namedLimitId?: string;
  },
): RateLimitSnapshot[] {
  if (!name) {
    if (requestLimitId) {
      return snapshots.filter((s) => (s.limitId ?? CODEX_LIMIT_ID) === requestLimitId);
    }
    return message ? snapshots.filter(isCodexLimitSnapshot) : snapshots;
  }
  // A request ID belongs to this refusal. An ID learned by matching a display
  // name is only a fallback for snapshots that omit the name.
  const byName = snapshots.filter(
    (s) => s.limitName === name && (!requestLimitId || !s.limitId || s.limitId === requestLimitId),
  );
  if (byName.length) {
    return byName;
  }
  const id = requestLimitId ?? namedLimitId;
  return id
    ? snapshots.filter(
        (s) =>
          s.limitId === id && !s.limitName && !isCodexLimitSnapshot(s) && !isReserveSnapshot(s),
      )
    : [];
}

function selectBlockingRateLimitSnapshot(
  snapshots: RateLimitSnapshot[],
  ordinaryUsageAllowed?: boolean | null,
): RateLimitSnapshot | undefined {
  const blockedSnapshots = snapshots.filter(
    (snapshot) =>
      snapshotHasLimitBlock(snapshot) &&
      ((ordinaryUsageAllowed !== true && ordinaryUsageAllowed !== null) ||
        !isCodexLimitSnapshot(snapshot)),
  );
  return blockedSnapshots.find(isCodexLimitSnapshot) ?? blockedSnapshots[0];
}

function summarizeRateLimitSnapshot(
  snapshot: RateLimitSnapshot,
  nowMs: number,
): string | undefined {
  const label = formatLimitLabel(snapshot);
  const windows = LIMIT_WINDOW_KEYS.flatMap((key) => {
    const window = snapshot[key];
    return window ? [`${key} ${formatRateLimitWindowDetails(window, nowMs)}`] : [];
  });
  const reachedType = snapshot.rateLimitReachedType;
  const suffix = reachedType ? ` (${formatReachedType(reachedType)})` : "";
  if (windows.length > 0) {
    return `${label}: ${windows.join(" · ")}${suffix}`;
  }
  if (reachedType) {
    return `${label}: ${formatReachedType(reachedType)}`;
  }
  return undefined;
}

function collectCodexRateLimitSnapshots(value: unknown): RateLimitSnapshot[] {
  if (!isJsonObject(value)) {
    return [];
  }
  if (isRateLimitSnapshot(value)) {
    return [rateLimitSnapshotSchema.parse(value)];
  }
  const byLimitId = value.rateLimitsByLimitId;
  const snapshots = isJsonObject(byLimitId)
    ? sortedRateLimitKeys(Object.keys(byLimitId)).map((key) => [key, byLimitId[key]] as const)
    : [[undefined, value.rateLimits] as const];
  return snapshots.flatMap(([key, raw]) => {
    if (!isJsonObject(raw) || !isRateLimitSnapshot(raw)) {
      return [];
    }
    const snapshot = rateLimitSnapshotSchema.parse(raw);
    snapshot.limitId ??= key;
    return [snapshot];
  });
}

function readOrdinaryUsageAllowed(value: JsonValue | undefined): boolean | null | undefined {
  const allowed = isJsonObject(value) ? value.ordinaryUsageAllowed : undefined;
  return allowed === null || typeof allowed === "boolean" ? allowed : undefined;
}

function sortedRateLimitKeys(keys: string[]): string[] {
  return keys.toSorted((left, right) => {
    if (left === CODEX_LIMIT_ID) {
      return -1;
    }
    if (right === CODEX_LIMIT_ID) {
      return 1;
    }
    return left.localeCompare(right);
  });
}

function isRateLimitSnapshot(value: JsonObject): boolean {
  return (
    isJsonObject(value.primary) ||
    isJsonObject(value.secondary) ||
    value.rateLimitReachedType !== undefined ||
    value.limitId !== undefined ||
    value.limitName !== undefined
  );
}

function snapshotHasDisplayableData(snapshot: RateLimitSnapshot): boolean {
  return (
    Boolean(snapshot.rateLimitReachedType) ||
    readWindowEntries(snapshot).some(
      (entry) => entry.window.usedPercent !== undefined || entry.window.resetsAtMs > 0,
    )
  );
}

function formatRateLimitWindowDetails(window: RateLimitReset, nowMs: number): string {
  const remainingPercent =
    window.usedPercent === undefined
      ? "usage unknown"
      : `${Math.max(0, 100 - Math.round(window.usedPercent))}% left`;
  const reset =
    window.resetsAtMs > nowMs ? ` ⏱${formatResetDuration(window.resetsAtMs, nowMs)}` : "";
  return `${remainingPercent}${reset}`;
}

function reserveUsageNotice(snapshots: RateLimitSnapshot[]): string | undefined {
  return snapshots.some(isReserveSnapshot) ? CODEX_RESERVE_USAGE_NOTICE : undefined;
}

function isReserveSnapshot(snapshot: RateLimitSnapshot): boolean {
  return snapshot.limitName === CODEX_RESERVE_ROUTE || snapshot.limitId === CODEX_RESERVE_ROUTE;
}

function formatLimitLabel(snapshot: RateLimitSnapshot): string {
  if (isReserveSnapshot(snapshot)) {
    return "Luna Reserve (separate route)";
  }
  const label = snapshot.limitName ?? snapshot.limitId;
  if (!label || label === CODEX_LIMIT_ID) {
    return "Codex";
  }
  return formatReachedType(label);
}

function formatReachedType(value: string): string {
  return value.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
}

function snapshotHasLimitBlock(snapshot: RateLimitSnapshot): boolean {
  return Boolean(
    snapshot.rateLimitReachedType ??
    readWindowEntries(snapshot).some(
      (entry) => entry.window.usedPercent !== undefined && entry.window.usedPercent >= 100,
    ),
  );
}

function isCodexLimitSnapshot(snapshot: RateLimitSnapshot): boolean {
  return !snapshot.limitId || snapshot.limitId === CODEX_LIMIT_ID;
}

function readProviderUsageWindow(
  entry: RateLimitWindowEntry,
  entries: RateLimitWindowEntry[],
): UsageWindow | undefined {
  const { window } = entry;
  if (window.usedPercent === undefined && window.resetsAtMs <= 0) {
    return undefined;
  }
  return {
    label: formatProviderUsageWindowLabel(entry, entries),
    usedPercent: clampPercent(window.usedPercent ?? 0),
    resetAt: window.resetsAtMs > 0 ? window.resetsAtMs : undefined,
  };
}

function formatProviderUsageWindowLabel(
  entry: RateLimitWindowEntry,
  entries: RateLimitWindowEntry[],
): string {
  const minutes = entry.window.windowDurationMins;
  if (minutes === WEEKLY_WINDOW_MINUTES || hasWeeklySecondaryResetCadence(entry, entries)) {
    return "Week";
  }
  if (minutes === DAY_WINDOW_MINUTES) {
    return "Day";
  }
  if (minutes !== undefined && minutes > 0 && minutes < DAY_WINDOW_MINUTES) {
    return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
  }
  if (minutes !== undefined && minutes > 0 && minutes % DAY_WINDOW_MINUTES === 0) {
    return `${minutes / DAY_WINDOW_MINUTES}d`;
  }
  if (minutes !== undefined && minutes > 0 && minutes % 60 === 0) {
    return `${minutes / 60}h`;
  }
  return entry.key === "primary" ? "Short" : "Long";
}

function resolveCodexProviderUsagePlan(snapshot: RateLimitSnapshot): string | undefined {
  const plan = snapshot.planType;
  const creditSummary = formatCodexCreditSummary(snapshot.credits);
  if (!creditSummary) {
    return plan;
  }
  return plan ? `${plan} (${creditSummary})` : creditSummary;
}

function formatCodexCreditSummary(credits: RateLimitSnapshot["credits"]): string | undefined {
  if (!credits || credits.hasCredits === false) {
    return undefined;
  }
  if (credits.unlimited) {
    return "Unlimited credits";
  }
  const balance = credits.balance;
  if (balance === undefined || balance <= 0) {
    return undefined;
  }
  const roundedBalance = Math.round(balance);
  return roundedBalance > 0 ? `${roundedBalance} credits` : undefined;
}

function selectExhaustedWindow(
  entries: RateLimitWindowEntry[],
  reachedType: string | undefined,
  nowMs: number,
): RateLimitWindowEntry | undefined {
  const candidates = entries.filter(
    ({ window }) => window.usedPercent === undefined || window.usedPercent >= 100,
  );
  // A typed refusal identifies the only remaining candidate even if Codex
  // omitted its percentage. Multiple candidates need explicit exhaustion.
  if (reachedType === "rate_limit_reached" && candidates.length === 1) {
    return candidates[0];
  }
  return selectRateLimitWindowEntry(
    candidates.filter(({ window }) => window.usedPercent !== undefined),
    nowMs,
  );
}

function selectRateLimitWindowEntry(
  entries: RateLimitWindowEntry[],
  nowMs: number,
): RateLimitWindowEntry | undefined {
  const futureEntries = entries.filter((entry) => entry.window.resetsAtMs > nowMs);
  const exhaustedFutureEntries = futureEntries.filter(
    (entry) => entry.window.usedPercent !== undefined && entry.window.usedPercent >= 100,
  );
  const resetCandidates =
    exhaustedFutureEntries.length > 0 ? exhaustedFutureEntries : futureEntries;
  if (resetCandidates.length > 0) {
    return resetCandidates.toSorted((left, right) =>
      exhaustedFutureEntries.length > 0
        ? right.window.resetsAtMs - left.window.resetsAtMs
        : left.window.resetsAtMs - right.window.resetsAtMs,
    )[0];
  }
  const exhaustedEntries = entries.filter(
    (entry) => entry.window.usedPercent !== undefined && entry.window.usedPercent >= 100,
  );
  return exhaustedEntries.toSorted(
    (left, right) => (right.window.windowDurationMins ?? 0) - (left.window.windowDurationMins ?? 0),
  )[0];
}

function readWindowEntries(snapshot: RateLimitSnapshot): RateLimitWindowEntry[] {
  return LIMIT_WINDOW_KEYS.flatMap((key) => {
    const window = snapshot[key];
    return window ? [{ key, window }] : [];
  });
}

function formatBlockingLimitPeriod(
  entry: RateLimitWindowEntry | undefined,
  entries: RateLimitWindowEntry[],
): string | undefined {
  const minutes = entry?.window.windowDurationMins;
  if (
    entry &&
    (minutes === WEEKLY_WINDOW_MINUTES || hasWeeklySecondaryResetCadence(entry, entries))
  ) {
    return "weekly";
  }
  if (minutes === DAY_WINDOW_MINUTES) {
    return "daily";
  }
  if (minutes !== undefined && minutes > 0 && minutes < DAY_WINDOW_MINUTES) {
    return "short-term";
  }
  return undefined;
}

function formatUsageLine(snapshot: RateLimitSnapshot): string | undefined {
  const entries = readWindowEntries(snapshot);
  const windows = entries
    .filter((entry) => entry.window.usedPercent !== undefined)
    .toSorted(
      (left, right) =>
        (right.window.windowDurationMins ?? 0) - (left.window.windowDurationMins ?? 0),
    )
    .map((entry) => {
      const label = formatUsageWindowLabel(entry, entries);
      return `${label} ${Math.round(entry.window.usedPercent ?? 0)}%`;
    });
  return windows.length > 0 ? windows.join(" \u00b7 ") : undefined;
}

function formatUsageWindowLabel(
  entry: RateLimitWindowEntry,
  entries: RateLimitWindowEntry[],
): string {
  const period = formatBlockingLimitPeriod(entry, entries);
  if (period) {
    return period;
  }
  const minutes = entry.window.windowDurationMins;
  if (minutes !== undefined && minutes > 0 && minutes % DAY_WINDOW_MINUTES === 0) {
    const days = minutes / DAY_WINDOW_MINUTES;
    return `${days}-day`;
  }
  if (minutes !== undefined && minutes > 0 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours}-hour`;
  }
  return "usage";
}

function hasWeeklySecondaryResetCadence(
  entry: RateLimitWindowEntry,
  entries: RateLimitWindowEntry[],
): boolean {
  if (entry.key !== "secondary" || entry.window.windowDurationMins !== DAY_WINDOW_MINUTES) {
    return false;
  }
  const primaryResetMs = entries.find((candidate) => candidate.key === "primary")?.window
    .resetsAtMs;
  return (
    typeof primaryResetMs === "number" &&
    primaryResetMs > 0 &&
    entry.window.resetsAtMs > 0 &&
    entry.window.resetsAtMs - primaryResetMs >= WEEKLY_RESET_GAP_MS
  );
}
