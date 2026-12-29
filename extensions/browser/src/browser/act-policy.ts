import {
  addTimerTimeoutGraceMs,
  clampPositiveTimerTimeoutMs,
  MAX_TIMER_TIMEOUT_MS,
  parseStrictInteger,
  resolveTimerTimeoutMs,
} from "openclaw/plugin-sdk/number-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { BROWSER_ACT_KIND_FACTS } from "./act-kinds.js";
import type { BrowserActRequest } from "./client-actions.types.js";
import { DEFAULT_BROWSER_ACTION_TIMEOUT_MS } from "./constants.js";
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

export function resolveBrowserNavigationTimeoutMs(
  timeoutMs?: number,
  operationDefaultMs?: number,
): number {
  const fallbackMs = resolveTimeoutMs("plugin.browser.navigation", 20_000);
  const operationMs = operationDefaultMs ?? fallbackMs;
  return Math.min(
    resolveTimeoutMs("plugin.browser.navigation.max", Math.max(120_000, fallbackMs, operationMs)),
    resolveTimerTimeoutMs(
      timeoutMs ?? operationMs,
      fallbackMs,
      resolveTimeoutMs("plugin.browser.navigation.min", Math.min(1_000, fallbackMs, operationMs)),
    ),
  );
}

export function resolveBrowserOpenTabTimeoutMs(timeoutMs?: number): number {
  return resolveBrowserNavigationTimeoutMs(
    timeoutMs,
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
    : resolveBrowserNavigationTimeoutMs(configuredMs, configuredMs);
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

export function resolveActInteractionTimeoutMs(timeoutMs?: number): number {
  const fallbackMs = resolveTimeoutMs(
    "plugin.browser.interaction",
    ACT_DEFAULT_INTERACTION_TIMEOUT_MS,
  );
  const actionMs = resolveTimeoutMs("plugin.browser.action", DEFAULT_BROWSER_ACTION_TIMEOUT_MS);
  return Math.min(
    resolveTimeoutMs(
      "plugin.browser.interaction.max",
      Math.max(ACT_MAX_INTERACTION_TIMEOUT_MS, fallbackMs, actionMs),
    ),
    resolveTimerTimeoutMs(
      timeoutMs,
      fallbackMs,
      resolveTimeoutMs(
        "plugin.browser.interaction.min",
        Math.min(ACT_MIN_TIMEOUT_MS, fallbackMs, actionMs),
      ),
    ),
  );
}

export function resolveActWaitTimeoutMs(timeoutMs?: number): number {
  const fallbackMs = resolveTimeoutMs("plugin.browser.wait", ACT_DEFAULT_WAIT_TIMEOUT_MS);
  return Math.min(
    resolveTimeoutMs("plugin.browser.wait.max", Math.max(ACT_MAX_WAIT_TIMEOUT_MS, fallbackMs)),
    resolveTimerTimeoutMs(
      timeoutMs,
      fallbackMs,
      resolveTimeoutMs("plugin.browser.interaction.min", Math.min(ACT_MIN_TIMEOUT_MS, fallbackMs)),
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

function resolveInteractionTimeoutMs(request: BrowserActRequest): number {
  return resolveActInteractionTimeoutMs(
    parseTimerInteger("timeoutMs" in request ? request.timeoutMs : undefined),
  );
}

function addNavigationGraceMs(durationMs: number, count = 1): number {
  return addExecutionBudgetMs(
    durationMs,
    multiplyExecutionBudgetMs(BROWSER_ACTION_NAVIGATION_GRACE_MS, count),
  );
}

function resolveLeafExecutionBudgetMs(
  request: Exclude<BrowserActRequest, { kind: "batch" | "wait" }>,
): number {
  switch (request.kind) {
    case "click": {
      const timeoutMs = resolveInteractionTimeoutMs(request);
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
        multiplyExecutionBudgetMs(resolveInteractionTimeoutMs(request), phaseCount),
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
        multiplyExecutionBudgetMs(resolveInteractionTimeoutMs(request), fieldCount),
        fieldCount,
      );
    }
    case "evaluate":
    case "scrollIntoView": {
      const phaseMs =
        request.kind === "evaluate"
          ? resolveTimeoutMs("plugin.browser.evaluate", ACT_DEFAULT_WAIT_TIMEOUT_MS)
          : resolveTimeoutMs("plugin.browser.scroll", ACT_DEFAULT_WAIT_TIMEOUT_MS);
      return addNavigationGraceMs(
        Math.min(
          resolveTimeoutMs("plugin.browser.wait.max", Math.max(ACT_MAX_WAIT_TIMEOUT_MS, phaseMs)),
          resolveTimerTimeoutMs(
            parseTimerInteger(request.timeoutMs),
            phaseMs,
            resolveTimeoutMs(
              "plugin.browser.interaction.min",
              Math.min(ACT_MIN_TIMEOUT_MS, phaseMs),
            ),
          ),
        ),
      );
    }
    case "hover":
    case "drag":
    case "select":
      return addNavigationGraceMs(resolveInteractionTimeoutMs(request));
    case "resize":
    case "close":
      return 0;
  }
  return 0;
}

function resolveExecutionBudgetMs(request: BrowserActRequest): number {
  if (request.kind === "batch") {
    const actions = Array.isArray(request.actions) ? request.actions.filter(isRecord) : [];
    return actions.reduce(
      (totalMs, action) => addExecutionBudgetMs(totalMs, resolveExecutionBudgetMs(action)),
      0,
    );
  }
  if (request.kind !== "wait") {
    return resolveLeafExecutionBudgetMs(request);
  }
  const conditionCount = [
    Boolean(request.text),
    Boolean(request.textGone),
    typeof request.selector === "string" && Boolean(request.selector.trim()),
    typeof request.url === "string" && Boolean(request.url.trim()),
    Boolean(request.loadState),
    typeof request.fn === "string" && Boolean(request.fn.trim()),
  ].filter(Boolean).length;
  const timeoutMs = resolveActWaitTimeoutMs(parseTimerInteger(request.timeoutMs));
  return addExecutionBudgetMs(
    resolveNonNegativeTimerMs(request.timeMs),
    multiplyExecutionBudgetMs(timeoutMs, conditionCount),
  );
}

export function resolveExistingSessionActTimeouts(request: BrowserActRequest) {
  const requestedTimeoutMs =
    BROWSER_ACT_KIND_FACTS[request.kind]?.existingSessionTimeout && "timeoutMs" in request
      ? parseTimerInteger(request.timeoutMs)
      : undefined;
  const timeoutMs = normalizeBrowserTimerDelayMs(
    requestedTimeoutMs ??
      resolveTimeoutMs("plugin.browser.action", DEFAULT_BROWSER_ACTION_TIMEOUT_MS),
  );
  let actionTimeoutMs = timeoutMs;
  if (request.kind === "wait") {
    const timeMs = resolveNonNegativeTimerMs(request.timeMs);
    const hasCondition = [
      request.text,
      request.textGone,
      request.selector,
      request.url,
      request.loadState,
      request.fn,
    ].some((value) => typeof value === "string" && Boolean(value.trim()));
    actionTimeoutMs = hasCondition
      ? addExecutionBudgetMs(timeMs, Math.max(250, timeoutMs))
      : Math.max(timeMs, timeoutMs);
  }
  const verificationTimeoutMs =
    request.kind === "resize" || request.kind === "close"
      ? 0
      : addExecutionBudgetMs(timeoutMs, EXISTING_SESSION_NAVIGATION_GRACE_MS);
  return {
    timeoutMs,
    bodyTimeoutMs: request.kind === "wait" ? undefined : actionTimeoutMs,
    verificationTimeoutMs,
    requestTimeoutMs: addExecutionBudgetMs(actionTimeoutMs, verificationTimeoutMs),
  };
}

function resolveBrowserActExecutionBudgetMs(request: BrowserActRequest): number {
  const executionBudgetMs = resolveExecutionBudgetMs(request);
  if (request.kind === "wait") {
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
        resolveTimeoutMs("plugin.browser.action", DEFAULT_BROWSER_ACTION_TIMEOUT_MS),
        executionBudgetMs,
      )
    : executionBudgetMs;
}

export function resolveBrowserActRequestTimeoutMs(request: BrowserActRequest): number {
  const existingSessionBudgetMs =
    request.kind === "batch" ? 0 : resolveExistingSessionActTimeouts(request).requestTimeoutMs;
  return (
    addTimerTimeoutGraceMs(
      Math.max(resolveBrowserActExecutionBudgetMs(request), existingSessionBudgetMs),
      resolveTimeoutMs("plugin.browser.transport-grace", BROWSER_ACTION_TRANSPORT_SLACK_MS),
    ) ?? 1
  );
}
