import { resolveTimeoutSeconds } from "../config/timeout-defaults.js";
import type { CronPayload } from "./types.js";

export const DEFAULT_CRON_SCRIPT_TIMEOUT_SECONDS = 300;
export const MAX_CRON_SCRIPT_TIMEOUT_SECONDS = 900;
export const DEFAULT_CRON_SCRIPT_TOOL_BUDGET = 50;
export const MAX_CRON_SCRIPT_TOOL_BUDGET = 200;

function clampPositiveInteger(value: unknown, fallback: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(maximum, Math.max(1, Math.floor(value)));
}

function normalizeScriptTimeoutSeconds(value: number): number {
  return clampPositiveInteger(
    value,
    DEFAULT_CRON_SCRIPT_TIMEOUT_SECONDS,
    MAX_CRON_SCRIPT_TIMEOUT_SECONDS,
  );
}

export function resolveCronScriptTimeoutMs(timeoutSeconds: number | undefined): number {
  const seconds =
    timeoutSeconds ?? resolveTimeoutSeconds("cron.script", DEFAULT_CRON_SCRIPT_TIMEOUT_SECONDS);
  return normalizeScriptTimeoutSeconds(Math.max(1, seconds)) * 1000;
}

export function buildCronScriptSwitchPayload(
  source: CronPayload,
  script: string,
): Extract<CronPayload, { kind: "script" }> {
  if (source.kind !== "agentTurn") {
    throw new TypeError("Only an agent turn can switch to an offered script.");
  }
  if (source.skipIfScratchEmpty) {
    throw new TypeError("The script cannot skip runs when the automation’s scratch is empty.");
  }
  const { timeoutSeconds } = source;
  if (
    timeoutSeconds !== undefined &&
    normalizeScriptTimeoutSeconds(timeoutSeconds) !== timeoutSeconds
  ) {
    throw new TypeError("The script cannot preserve this automation’s saved timeout.");
  }
  return {
    kind: "script",
    script,
    toolsAllow: ["exec"],
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
  };
}

export function normalizeCronScriptPayload(
  payload: Extract<CronPayload, { kind: "script" }>,
  previousTimeoutSeconds?: number,
): Extract<CronPayload, { kind: "script" }> {
  const { timeoutSeconds = previousTimeoutSeconds, ...fields } = payload;
  return {
    ...fields,
    script: payload.script.trim(),
    ...(timeoutSeconds === undefined
      ? {}
      : { timeoutSeconds: normalizeScriptTimeoutSeconds(timeoutSeconds) }),
    toolBudget: clampPositiveInteger(
      payload.toolBudget,
      DEFAULT_CRON_SCRIPT_TOOL_BUDGET,
      MAX_CRON_SCRIPT_TOOL_BUDGET,
    ),
  };
}
