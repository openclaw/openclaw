// Explicit durable goal waits (fork `goal_wait`): config resolution, input
// validation and the budget limits shared by the tool and the continuation gate.
//
// The feature is opt-in once: `agents.defaults.experimental.goalWait` arms it
// fleet-wide. With the switch off the tool is absent from the run's agent-facing
// surface (the static `tools.catalog` inventory still lists the id) and a stored
// wait is inert - no suppression, no wake, nothing changes for existing goals.
import type { OpenClawConfig } from "../types.openclaw.js";

export type GoalWaitSettings = {
  /** Global switch; `true` only for a literal `true` (default: false). */
  enabled: boolean;
  /** Default ceiling for a wait that does not pass `max_wait`. */
  defaultMaxWaitMs: number;
  /** Waits allowed per goal and automation window. */
  maxWaitCount: number;
  /** Total waited milliseconds allowed per goal and automation window. */
  maxTotalWaitMs: number;
};

export const GOAL_WAIT_DEFAULT_MAX_WAIT_MS = 4 * 60 * 60 * 1000;
export const GOAL_WAIT_DEFAULT_MAX_COUNT = 3;
export const GOAL_WAIT_DEFAULT_MAX_TOTAL_MS = 12 * 60 * 60 * 1000;
/** Hard ceiling of the wait itself, independent of configuration. */
export const GOAL_WAIT_HARD_CAP_MS = 24 * 60 * 60 * 1000;
/** Retention grace past a wait deadline before session cleanup may remove the row. */
export const GOAL_WAIT_RETENTION_GRACE_MS = 24 * 60 * 60 * 1000;
/** Largest accepted `seconds` value. */
export const GOAL_WAIT_MAX_SECONDS = 86_400;
export const GOAL_WAIT_REASON_MAX_CHARS = 200;
export const GOAL_WAIT_EXPECT_MAX_CHARS = 200;

const DISABLED: GoalWaitSettings = {
  enabled: false,
  defaultMaxWaitMs: GOAL_WAIT_DEFAULT_MAX_WAIT_MS,
  maxWaitCount: GOAL_WAIT_DEFAULT_MAX_COUNT,
  maxTotalWaitMs: GOAL_WAIT_DEFAULT_MAX_TOTAL_MS,
};

function resolvePositiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Reads the opt-in switch and its tuning. Anything invalid stays at its default,
 * and a switch that is anything but a literal `true` disables the feature without
 * further work (the same contract as the completion-verification gate).
 */
export function resolveGoalWaitSettings(cfg: OpenClawConfig): GoalWaitSettings {
  const raw = cfg.agents?.defaults?.experimental;
  if (!raw || raw.goalWait !== true) {
    return DISABLED;
  }
  return {
    enabled: true,
    defaultMaxWaitMs: resolvePositiveInteger(raw.goalWaitDefaultMs, GOAL_WAIT_DEFAULT_MAX_WAIT_MS),
    maxWaitCount: resolvePositiveInteger(raw.goalWaitMaxCount, GOAL_WAIT_DEFAULT_MAX_COUNT),
    maxTotalWaitMs: resolvePositiveInteger(raw.goalWaitMaxTotalMs, GOAL_WAIT_DEFAULT_MAX_TOTAL_MS),
  };
}

/** True when the global switch is on; gates tool presence and gate behavior. */
export function isGoalWaitEnabled(cfg: OpenClawConfig): boolean {
  return resolveGoalWaitSettings(cfg).enabled;
}

export type GoalWaitRequest =
  | { ok: true; untilMs: number; kind: "until" | "duration" }
  | { ok: false; error: string };

/** Bounded, single-line reason/expect text; newlines are refused, not flattened. */
function readBoundedLine(
  value: unknown,
  field: string,
  maxChars: number,
): string | undefined | { error: string } {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    return { error: `${field} must be a string` };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { error: `${field} must not be empty` };
  }
  if (/[\r\n]/u.test(trimmed)) {
    return { error: `${field} must be a single line` };
  }
  if (trimmed.length > maxChars) {
    return { error: `${field} must be at most ${maxChars} characters` };
  }
  return trimmed;
}

/**
 * Validates the model-facing wait request. Exactly one of `until` or `seconds`
 * is required; the deadline is clamped to the configured ceiling and the 24h
 * hard cap, so a caller never arms a wait beyond the documented budget.
 */
export function resolveGoalWaitRequest(params: {
  until: unknown;
  seconds: unknown;
  now: number;
  maxWaitMs: number;
}): GoalWaitRequest {
  const hasUntil = params.until !== undefined && params.until !== null && params.until !== "";
  const hasSeconds = params.seconds !== undefined && params.seconds !== null;
  if (hasUntil === hasSeconds) {
    return { ok: false, error: "pass exactly one of until or seconds" };
  }
  const ceiling = Math.min(
    resolvePositiveInteger(params.maxWaitMs, GOAL_WAIT_DEFAULT_MAX_WAIT_MS),
    GOAL_WAIT_HARD_CAP_MS,
  );
  if (hasSeconds) {
    if (
      typeof params.seconds !== "number" ||
      !Number.isInteger(params.seconds) ||
      params.seconds <= 0
    ) {
      return { ok: false, error: "seconds must be a positive integer" };
    }
    if (params.seconds > GOAL_WAIT_MAX_SECONDS) {
      return { ok: false, error: `seconds must be at most ${GOAL_WAIT_MAX_SECONDS}` };
    }
    const requested = params.seconds * 1000;
    return {
      ok: true,
      kind: "duration",
      untilMs: params.now + Math.min(requested, ceiling),
    };
  }
  if (typeof params.until !== "string") {
    return { ok: false, error: "until must be an ISO-8601 timestamp with a UTC offset" };
  }
  const raw = params.until.trim();
  // A UTC offset is required: a bare local time would resolve differently per host.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u.test(raw)) {
    return { ok: false, error: "until must be an ISO-8601 timestamp with a UTC offset" };
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    return { ok: false, error: "until is not a valid timestamp" };
  }
  if (parsed <= params.now) {
    return { ok: false, error: "until must be in the future" };
  }
  return { ok: true, kind: "until", untilMs: Math.min(parsed, params.now + ceiling) };
}

/** Validated reason/expect pair, or the message to fail loudly with. */
export function resolveGoalWaitTexts(params: {
  reason: unknown;
  expect: unknown;
}): { ok: true; reason: string; expect?: string } | { ok: false; error: string } {
  const reason = readBoundedLine(params.reason, "reason", GOAL_WAIT_REASON_MAX_CHARS);
  if (reason === undefined) {
    return { ok: false, error: "reason is required" };
  }
  if (typeof reason === "object") {
    return { ok: false, error: reason.error };
  }
  const expect = readBoundedLine(params.expect, "expect", GOAL_WAIT_EXPECT_MAX_CHARS);
  if (expect !== undefined && typeof expect === "object") {
    return { ok: false, error: expect.error };
  }
  return { ok: true, reason, ...(expect ? { expect } : {}) };
}

/**
 * Parses a duration such as `"4h"`, `"30m"`, `"90s"` or `"1d"` for `max_wait`.
 * Returns `undefined` for anything that is not a positive bounded duration.
 */
export function parseGoalWaitDuration(value: unknown): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = /^(\d+)\s*(s|m|h|d)$/iu.exec(value.trim());
  if (!match) {
    return undefined;
  }
  const amount = Number(match[1]);
  if (!Number.isInteger(amount) || amount <= 0) {
    return undefined;
  }
  const unitMs = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
    match[2]!.toLowerCase() as "s" | "m" | "h" | "d"
  ];
  return Math.min(amount * unitMs, GOAL_WAIT_HARD_CAP_MS);
}
