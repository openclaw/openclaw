import {
  addTimerTimeoutGraceMs,
  clampPositiveTimerTimeoutMs,
  MAX_TIMER_TIMEOUT_MS,
  parseStrictInteger,
  resolveTimerTimeoutMs,
} from "openclaw/plugin-sdk/number-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { BROWSER_ACT_KIND_FACTS, type ActKind } from "./act-kinds.js";
import type { BrowserActRequest } from "./client-actions.types.js";
import {
  DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
  DEFAULT_BROWSER_HOOK_TIMEOUT_MS,
  DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS,
} from "./constants.js";
import { normalizeBrowserTimerDelayMs } from "./timer-delay.js";

export const ACT_MAX_BATCH_ACTIONS = 100;
export const ACT_MAX_BATCH_DEPTH = 5;
export const ACT_MAX_CLICK_DELAY_MS = 5_000;
export const ACT_MAX_WAIT_TIME_MS = 30_000;
export const ACT_MAX_VIEWPORT_DIMENSION = 8192;
const ACT_MIN_TIMEOUT_MS = 500;
const ACT_MAX_INTERACTION_TIMEOUT_MS = 60_000;
const ACT_MAX_WAIT_TIMEOUT_MS = 120_000;
const ACT_DEFAULT_INTERACTION_TIMEOUT_MS = 8_000;
const ACT_DEFAULT_WAIT_TIMEOUT_MS = 20_000;

export const BROWSER_ACTION_TRANSPORT_SLACK_MS = 5_000;
export const BROWSER_ACTION_NAVIGATION_GRACE_MS = 250;
export const EXISTING_SESSION_NAVIGATION_RECHECK_DELAYS_MS = [0, 250, 500] as const;
const EXISTING_SESSION_NAVIGATION_GRACE_MS =
  EXISTING_SESSION_NAVIGATION_RECHECK_DELAYS_MS.reduce<number>((total, delay) => total + delay, 0) +
  (EXISTING_SESSION_NAVIGATION_RECHECK_DELAYS_MS.at(-1) ?? 0);

export function resolveBrowserOperationRequestTimeoutMs(
  operationMs: number,
  cfg?: TimeoutConfig,
): number {
  return (
    addTimerTimeoutGraceMs(
      operationMs,
      resolveTimeoutMs("plugin.browser.transport-grace", BROWSER_ACTION_TRANSPORT_SLACK_MS, cfg),
    ) ?? 1
  );
}

export type BrowserHookPath =
  | "/hooks/dialog"
  | "/hooks/file-chooser"
  | "/download"
  | "/wait/download";

export function resolveBrowserHookRequestTimeoutMs(
  path: BrowserHookPath,
  timeoutMs: number | undefined,
  worker: "local" | "unknown",
): number {
  const download = path === "/download" || path === "/wait/download";
  const defaultTimeoutMs = download
    ? resolveTimeoutMs("plugin.browser.download", DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS)
    : DEFAULT_BROWSER_HOOK_TIMEOUT_MS;
  const requestedMs = clampPositiveTimerTimeoutMs(timeoutMs);
  const playwrightMs = resolveActPhaseTimeoutMs("wait", {
    timeoutMs: requestedMs,
    defaultTimeoutMs,
  });
  return resolveBrowserOperationRequestTimeoutMs(
    download && worker === "local"
      ? playwrightMs
      : Math.max(requestedMs ?? defaultTimeoutMs, playwrightMs),
  );
}

export function resolveBrowserTimeoutFloorMs(
  requestedMs: number | undefined,
  configuredMs: number,
  releasedMs: number,
): number {
  return Number.isFinite(requestedMs) ? Math.min(configuredMs, releasedMs) : configuredMs;
}

export type BrowserNavigationTiming = {
  timeoutMs?: number;
  navigationTimeoutResolved?: true;
};

export function resolvedBrowserNavigationTiming(
  timeoutMs: number | undefined,
): BrowserNavigationTiming {
  return timeoutMs === undefined ? {} : { timeoutMs, navigationTimeoutResolved: true };
}

export function resolveBrowserNavigationTimeoutMs(
  input?: number | BrowserNavigationTiming,
  operationDefaultMs?: number,
): number {
  const timeoutMs = typeof input === "object" ? input.timeoutMs : input;
  if (typeof input === "object" && input.navigationTimeoutResolved && timeoutMs !== undefined) {
    return timeoutMs;
  }
  const fallbackMs = resolveTimeoutMs("plugin.browser.navigation", 20_000);
  const operationMs = operationDefaultMs ?? fallbackMs;
  return Math.min(
    resolveTimeoutMs("plugin.browser.navigation.max", Math.max(120_000, fallbackMs, operationMs)),
    resolveTimerTimeoutMs(
      timeoutMs ?? operationMs,
      fallbackMs,
      resolveBrowserTimeoutFloorMs(
        timeoutMs,
        resolveTimeoutMs("plugin.browser.navigation.min", Math.min(1_000, fallbackMs, operationMs)),
        1_000,
      ),
    ),
  );
}

export function resolveBrowserNavigationRequest(timeoutMs?: number) {
  const operationMs = resolveBrowserNavigationTimeoutMs(timeoutMs);
  const supplied =
    timeoutMs !== undefined ||
    resolveTimeoutMs("plugin.browser.navigation", 0) > 0 ||
    resolveTimeoutMs("plugin.browser.navigation.min", 0) > 0 ||
    resolveTimeoutMs("plugin.browser.navigation.max", 0) > 0;
  return {
    timeoutMs: supplied ? operationMs : undefined,
    requestTimeoutMs: resolveBrowserOperationRequestTimeoutMs(operationMs),
  };
}

export function resolveBrowserOpenTabTimeoutMs(input?: number | BrowserNavigationTiming): number {
  return resolveBrowserNavigationTimeoutMs(
    input,
    resolveTimeoutMs("plugin.browser.client.open-tab", 30_000),
  );
}

export function resolveOptionalBrowserOpenTabTimeoutMs(timeoutMs?: number): number | undefined {
  if (timeoutMs !== undefined) {
    return resolveBrowserOpenTabTimeoutMs(timeoutMs);
  }
  const configuredMs = resolveTimeoutMs("plugin.browser.client.open-tab", 0);
  return configuredMs === 0
    ? undefined
    : resolveBrowserNavigationTimeoutMs(undefined, configuredMs);
}

export function resolveBrowserOpenTabRequestTimeoutMs(timeoutMs?: number): number {
  return resolveBrowserOperationRequestTimeoutMs(
    timeoutMs ?? Math.max(30_000, resolveBrowserOpenTabTimeoutMs()),
  );
}

export function normalizeActBoundedNonNegativeMs(
  value: number | undefined,
  fieldName: string,
  maxMs: number,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${fieldName} must be >= 0`);
  }
  const normalized = Math.floor(value);
  if (normalized > maxMs) {
    throw new Error(`${fieldName} exceeds maximum of ${maxMs}ms`);
  }
  return normalized;
}

type TimeoutConfig = Parameters<typeof resolveTimeoutMs>[2];

export function resolveBrowserSnapshotCaptureMs(
  timeoutMs: number | undefined,
  captureMs: number,
  cfg?: TimeoutConfig,
): number {
  const minimumMs = resolveTimeoutMs("plugin.browser.snapshot.min", Math.min(500, captureMs), cfg);
  return Math.min(
    resolveTimeoutMs("plugin.browser.snapshot.max", Math.max(60_000, captureMs), cfg),
    resolveTimerTimeoutMs(
      timeoutMs,
      captureMs,
      resolveBrowserTimeoutFloorMs(timeoutMs, minimumMs, 500),
    ),
  );
}

export function resolveBrowserSnapshotRequestDefaultMs(cfg?: TimeoutConfig): number {
  return resolveTimeoutMs("plugin.browser.snapshot", DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS, cfg);
}

function resolveActDefaultMs(
  kind: ActKind,
  driver: "existing-session" | "playwright",
  cfg?: TimeoutConfig,
  fallbackMs = DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
): number {
  const actionMs = resolveTimeoutMs("plugin.browser.action", fallbackMs, cfg);
  switch (kind) {
    case "wait":
      return driver === "existing-session"
        ? resolveTimeoutMs("plugin.browser.existing-session.wait", actionMs, cfg)
        : resolveTimeoutMs("plugin.browser.wait", actionMs, cfg);
    case "evaluate":
      return resolveTimeoutMs("plugin.browser.evaluate", actionMs, cfg);
    case "scrollIntoView":
      return resolveTimeoutMs("plugin.browser.scroll", actionMs, cfg);
    default:
      return BROWSER_ACT_KIND_FACTS[kind]?.timeout === "default"
        ? resolveTimeoutMs("plugin.browser.interaction", actionMs, cfg)
        : actionMs;
  }
}

type ActTiming = { timeoutMs?: number; defaultTimeoutMs?: number };

export function resolveActInteractionTimeoutMs(
  timing: ActTiming = {},
  cfg?: TimeoutConfig,
): number {
  return resolveActPhaseTimeoutMs("click", timing, cfg);
}

export function resolveActPhaseTimeoutMs(
  kind: "click" | "evaluate" | "scrollIntoView" | "wait",
  { timeoutMs, defaultTimeoutMs }: ActTiming,
  cfg?: TimeoutConfig,
): number {
  const interaction = kind === "click";
  const fallbackMs =
    defaultTimeoutMs ??
    resolveActDefaultMs(
      kind,
      "playwright",
      cfg,
      interaction ? ACT_DEFAULT_INTERACTION_TIMEOUT_MS : ACT_DEFAULT_WAIT_TIMEOUT_MS,
    );
  const maximumMs = interaction
    ? resolveTimeoutMs(
        "plugin.browser.interaction.max",
        Math.max(
          ACT_MAX_INTERACTION_TIMEOUT_MS,
          fallbackMs,
          resolveTimeoutMs("plugin.browser.action", DEFAULT_BROWSER_ACTION_TIMEOUT_MS, cfg),
        ),
        cfg,
      )
    : resolveTimeoutMs(
        "plugin.browser.wait.max",
        Math.max(ACT_MAX_WAIT_TIMEOUT_MS, fallbackMs),
        cfg,
      );
  const minimumMs = resolveTimeoutMs(
    "plugin.browser.interaction.min",
    Math.min(ACT_MIN_TIMEOUT_MS, fallbackMs),
    cfg,
  );
  return Math.min(
    maximumMs,
    resolveTimerTimeoutMs(
      timeoutMs,
      fallbackMs,
      resolveBrowserTimeoutFloorMs(timeoutMs, minimumMs, ACT_MIN_TIMEOUT_MS),
    ),
  );
}

function parseTimerInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.floor(value)
    : parseStrictInteger(value);
}

function resolveNonNegativeTimerMs(value: unknown): number {
  const parsed = parseTimerInteger(value);
  return parsed !== undefined && parsed >= 0 ? resolveTimerTimeoutMs(parsed, 0, 0) : 0;
}

function addExecutionBudgetMs(totalMs: number, nextMs: number): number {
  return Math.min(MAX_TIMER_TIMEOUT_MS, totalMs + nextMs);
}

function multiplyExecutionBudgetMs(durationMs: number, count: number): number {
  return Math.min(MAX_TIMER_TIMEOUT_MS, durationMs * count);
}

function addNavigationGraceMs(durationMs: number, count = 1): number {
  return addExecutionBudgetMs(
    durationMs,
    multiplyExecutionBudgetMs(BROWSER_ACTION_NAVIGATION_GRACE_MS, count),
  );
}

function resolveLeafExecutionBudgetMs(
  request: Exclude<BrowserActRequest, { kind: "batch" | "wait" }>,
  timing: ActTiming,
  cfg?: TimeoutConfig,
): number {
  switch (request.kind) {
    case "click": {
      const timeoutMs = resolveActInteractionTimeoutMs(timing, cfg);
      const delayMs = Math.min(ACT_MAX_CLICK_DELAY_MS, resolveNonNegativeTimerMs(request.delayMs));
      const actionMs = delayMs > 0 ? addExecutionBudgetMs(timeoutMs * 2, delayMs) : timeoutMs;
      return addNavigationGraceMs(actionMs);
    }
    case "clickCoords": {
      const delayMs = Math.min(ACT_MAX_CLICK_DELAY_MS, resolveNonNegativeTimerMs(request.delayMs));
      const explicitTimeoutMs =
        clampPositiveTimerTimeoutMs(parseTimerInteger(request.timeoutMs)) ?? 0;
      return addNavigationGraceMs(
        addExecutionBudgetMs(
          explicitTimeoutMs,
          multiplyExecutionBudgetMs(delayMs, request.doubleClick ? 3 : 1),
        ),
      );
    }
    case "type": {
      const phaseCount = (request.slowly ? 2 : 1) + (request.submit ? 1 : 0);
      return addNavigationGraceMs(
        multiplyExecutionBudgetMs(resolveActInteractionTimeoutMs(timing, cfg), phaseCount),
      );
    }
    case "press":
      return addNavigationGraceMs(resolveNonNegativeTimerMs(request.delayMs));
    case "insertText":
      return addNavigationGraceMs(0);
    case "fill": {
      const fields = Array.isArray(request.fields) ? request.fields : [];
      const fieldCount = fields.filter(
        (field) =>
          Boolean(field) &&
          typeof field === "object" &&
          typeof field.ref === "string" &&
          Boolean(field.ref.trim()),
      ).length;
      return addNavigationGraceMs(
        multiplyExecutionBudgetMs(resolveActInteractionTimeoutMs(timing, cfg), fieldCount),
        fieldCount,
      );
    }
    case "evaluate":
    case "scrollIntoView":
      return addNavigationGraceMs(resolveActPhaseTimeoutMs(request.kind, timing, cfg));
    case "hover":
    case "drag":
    case "select":
      return addNavigationGraceMs(resolveActInteractionTimeoutMs(timing, cfg));
    case "resize":
    case "close":
      return 0;
  }
  return 0;
}

function resolveExecutionBudgetMs(
  request: BrowserActRequest,
  cfg?: TimeoutConfig,
  defaultTimeoutMs?: number,
): number {
  if (request.kind === "batch") {
    const actions = Array.isArray(request.actions) ? request.actions.filter(isRecord) : [];
    return actions.reduce(
      (totalMs, action) => addExecutionBudgetMs(totalMs, resolveExecutionBudgetMs(action, cfg)),
      0,
    );
  }
  const timing = {
    timeoutMs: parseTimerInteger("timeoutMs" in request ? request.timeoutMs : undefined),
    defaultTimeoutMs,
  };
  if (request.kind !== "wait") {
    return resolveLeafExecutionBudgetMs(request, timing, cfg);
  }
  const conditionCount = [
    Boolean(request.text),
    Boolean(request.textGone),
    typeof request.selector === "string" && Boolean(request.selector.trim()),
    typeof request.url === "string" && Boolean(request.url.trim()),
    Boolean(request.loadState),
    typeof request.fn === "string" && Boolean(request.fn.trim()),
  ].filter(Boolean).length;
  const timeoutMs = resolveActPhaseTimeoutMs("wait", timing, cfg);
  return addExecutionBudgetMs(
    resolveNonNegativeTimerMs(request.timeMs),
    multiplyExecutionBudgetMs(timeoutMs, conditionCount),
  );
}

function hasWaitCondition(request: Extract<BrowserActRequest, { kind: "wait" }>) {
  return [
    request.text,
    request.textGone,
    request.selector,
    request.url,
    request.loadState,
    request.fn,
  ].some((value) => typeof value === "string" && Boolean(value.trim()));
}

export function resolveExistingSessionActTimeouts(
  request: BrowserActRequest,
  cfg?: TimeoutConfig,
  defaultTimeoutMs?: number,
) {
  const hasCondition = request.kind === "wait" && hasWaitCondition(request);
  const requestedTimeoutMs =
    BROWSER_ACT_KIND_FACTS[request.kind]?.existingSessionTimeout && "timeoutMs" in request
      ? parseTimerInteger(request.timeoutMs)
      : undefined;
  const timeoutMs = normalizeBrowserTimerDelayMs(
    requestedTimeoutMs ??
      defaultTimeoutMs ??
      (request.kind === "wait" && !hasCondition
        ? resolveTimeoutMs("plugin.browser.action", DEFAULT_BROWSER_ACTION_TIMEOUT_MS, cfg)
        : resolveActDefaultMs(request.kind, "existing-session", cfg)),
    hasCondition
      ? {
          minMs: resolveBrowserTimeoutFloorMs(
            requestedTimeoutMs,
            resolveTimeoutMs("plugin.browser.existing-session.wait-min", 250, cfg),
            250,
          ),
        }
      : undefined,
  );
  let actionTimeoutMs = timeoutMs;
  if (request.kind === "wait") {
    const timeMs = resolveNonNegativeTimerMs(request.timeMs);
    actionTimeoutMs = hasCondition
      ? addExecutionBudgetMs(timeMs, timeoutMs)
      : Math.max(timeMs, timeoutMs);
  }
  const verificationTimeoutMs =
    request.kind === "resize" || request.kind === "close"
      ? 0
      : addExecutionBudgetMs(
          hasCondition && requestedTimeoutMs !== undefined
            ? normalizeBrowserTimerDelayMs(requestedTimeoutMs)
            : timeoutMs,
          EXISTING_SESSION_NAVIGATION_GRACE_MS,
        );
  return {
    timeoutMs,
    bodyTimeoutMs: request.kind === "wait" ? undefined : actionTimeoutMs,
    verificationTimeoutMs,
    requestTimeoutMs: addExecutionBudgetMs(actionTimeoutMs, verificationTimeoutMs),
  };
}

function resolveBrowserActExecutionBudgetMs(
  request: BrowserActRequest,
  cfg?: TimeoutConfig,
  defaultTimeoutMs?: number,
): number {
  const executionBudgetMs = resolveExecutionBudgetMs(request, cfg, defaultTimeoutMs);
  if (request.kind === "wait" || defaultTimeoutMs !== undefined) {
    return executionBudgetMs;
  }
  const explicitTimeoutMs =
    request.kind === "batch"
      ? undefined
      : clampPositiveTimerTimeoutMs(
          parseTimerInteger("timeoutMs" in request ? request.timeoutMs : undefined),
        );
  return explicitTimeoutMs === undefined
    ? Math.max(
        resolveTimeoutMs("plugin.browser.action", DEFAULT_BROWSER_ACTION_TIMEOUT_MS, cfg),
        executionBudgetMs,
      )
    : executionBudgetMs;
}

export function resolveBrowserToolActOptions(
  request: BrowserActRequest,
  options: {
    cfg?: TimeoutConfig;
    driver: "existing-session" | "playwright" | "proxy";
    requestedTimeoutMs?: number;
  },
) {
  const { cfg, driver, requestedTimeoutMs } = options;
  const facts = BROWSER_ACT_KIND_FACTS[request.kind];
  const defaultTimeoutMs =
    driver !== "proxy" &&
    facts?.timeout === "default" &&
    (driver !== "existing-session" || facts.existingSessionTimeout) &&
    (request.kind !== "wait" || hasWaitCondition(request)) &&
    !("timeoutMs" in request && request.timeoutMs !== undefined)
      ? resolveActDefaultMs(request.kind, driver, cfg)
      : undefined;
  if (requestedTimeoutMs !== undefined) {
    return { timeoutMs: requestedTimeoutMs };
  }
  if (!cfg?.timeouts && defaultTimeoutMs === undefined) {
    return {};
  }
  const budgetMs = resolveBrowserActRequestTimeoutMs(request, cfg, defaultTimeoutMs);
  const timeoutMs =
    driver === "existing-session" && !facts?.existingSessionTimeout
      ? Math.max(budgetMs, resolveBrowserActRequestTimeoutMs(request))
      : budgetMs;
  return { timeoutMs, defaultTimeoutMs };
}

function hasActionBudget(
  request: BrowserActRequest,
  cfg?: TimeoutConfig,
  canUseExistingSession = true,
): boolean {
  if (request.kind === "batch") {
    return request.actions.some((action) => hasActionBudget(action, cfg, false));
  }
  if (request.kind === "wait" && !hasWaitCondition(request)) {
    return false;
  }
  if ("timeoutMs" in request && request.timeoutMs !== undefined) {
    return true;
  }
  if (resolveActDefaultMs(request.kind, "playwright", cfg, 0) > 0) {
    return true;
  }
  if (BROWSER_ACT_KIND_FACTS[request.kind].timeout === "default") {
    const phaseMs =
      request.kind === "wait" || request.kind === "evaluate" || request.kind === "scrollIntoView"
        ? ACT_DEFAULT_WAIT_TIMEOUT_MS
        : ACT_DEFAULT_INTERACTION_TIMEOUT_MS;
    if (resolveTimeoutMs("plugin.browser.interaction.min", ACT_MIN_TIMEOUT_MS, cfg) > phaseMs) {
      return true;
    }
  }
  return (
    canUseExistingSession &&
    request.kind === "wait" &&
    (resolveActDefaultMs(request.kind, "existing-session", cfg, 0) > 0 ||
      resolveTimeoutMs("plugin.browser.existing-session.wait-min", 250, cfg) >
        DEFAULT_BROWSER_ACTION_TIMEOUT_MS)
  );
}

export function resolveOptionalBrowserActRequestTimeoutMs(
  request: BrowserActRequest,
  cfg?: TimeoutConfig,
) {
  return hasActionBudget(request, cfg)
    ? resolveBrowserActRequestTimeoutMs(request, cfg)
    : undefined;
}

export function resolveBrowserActRequestTimeoutMs(
  request: BrowserActRequest,
  cfg?: TimeoutConfig,
  defaultTimeoutMs?: number,
): number {
  const existingSessionBudgetMs =
    request.kind === "batch" ? 0 : resolveExistingSessionActTimeouts(request, cfg).requestTimeoutMs;
  return resolveBrowserOperationRequestTimeoutMs(
    Math.max(
      resolveBrowserActExecutionBudgetMs(request, cfg, defaultTimeoutMs),
      existingSessionBudgetMs,
    ),
    cfg,
  );
}
