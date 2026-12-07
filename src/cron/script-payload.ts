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

function normalizeScriptTimeoutSeconds(value: number | undefined): number {
  return clampPositiveInteger(
    value,
    DEFAULT_CRON_SCRIPT_TIMEOUT_SECONDS,
    MAX_CRON_SCRIPT_TIMEOUT_SECONDS,
  );
}

/** The payload both the offer preview and its revision-checked Switch action submit. */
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

/** The job patch an offer applies: a script replaces the agent turn; a check goes in front of it. */
export function buildCronOfferPatch(
  source: CronPayload,
  offer: { kind?: "check"; script: string },
) {
  return offer.kind === "check"
    ? { trigger: { script: offer.script } }
    : { payload: buildCronScriptSwitchPayload(source, offer.script) };
}

/** Applies the persisted defaults and hard caps for unattended script payloads. */
export function normalizeCronScriptPayload(
  payload: Extract<CronPayload, { kind: "script" }>,
): Extract<CronPayload, { kind: "script" }> {
  return {
    ...payload,
    script: payload.script.trim(),
    timeoutSeconds: normalizeScriptTimeoutSeconds(payload.timeoutSeconds),
    toolBudget: clampPositiveInteger(
      payload.toolBudget,
      DEFAULT_CRON_SCRIPT_TOOL_BUDGET,
      MAX_CRON_SCRIPT_TOOL_BUDGET,
    ),
  };
}
