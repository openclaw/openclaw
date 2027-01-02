import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CodeModeHeadlessResult } from "../agents/code-mode.js";
import { CORE_TOOL_DEFINITIONS } from "../agents/core-tool-facts.js";
import { parseDurationMs } from "../cli/parse-duration.js";
import { formatErrorMessageWithCode } from "../infra/errors.js";
import { type ToolGrant, toolGrantNames } from "../shared/tool-grant.js";
import { isAutomationChecks, parseAutomationResult } from "./automation-result.js";
import type {
  CronRunOutcome,
  CronScriptFailure,
  CronTriggerEvaluationResult,
  CronTriggerFailureCode,
} from "./types.js";

const MAX_TRIGGER_STATE_BYTES = 16 * 1024;

function scriptResultCandidate(
  result: Extract<CodeModeHeadlessResult, { status: "completed" }>,
  condition = false,
) {
  if (isRecord(result.value) && (!condition || typeof result.value.fire === "boolean")) {
    return result.value;
  }
  for (let index = result.output.length - 1; index >= 0; index -= 1) {
    const entry = result.output[index];
    if (isRecord(entry) && entry.type === "json") {
      return entry.value;
    }
  }
  return undefined;
}

export function scriptFailure(
  error: string,
  code: CronTriggerFailureCode = "internal_error",
): CronScriptFailure {
  return { kind: "error", code, error };
}

const CORE_TOOL_IDS = new Set<string>(CORE_TOOL_DEFINITIONS.map((tool) => tool.id));
const MISSING_BINDING = /\bReferenceError: ([A-Za-z_$][\w$]*) is not defined\b/u;

/**
 * A script that calls a built-in tool its job grant leaves out fails with a bare
 * ReferenceError. Report that as a configuration problem that names the grant,
 * and leave every other failure, unknown identifiers included, unchanged.
 */
export function excludedToolGrantFailure(params: {
  error: string;
  toolsAllow: ToolGrant | undefined;
  availableToolNames: readonly string[];
  subject: string;
}): CronScriptFailure | undefined {
  if (params.toolsAllow === undefined) {
    return undefined;
  }
  const name = MISSING_BINDING.exec(params.error)?.[1];
  if (!name || !CORE_TOOL_IDS.has(name) || params.availableToolNames.includes(name)) {
    return undefined;
  }
  const granted = toolGrantNames(params.toolsAllow);
  const reason =
    granted.length === 0 ? "payload.toolsAllow is empty" : "payload.toolsAllow does not grant it";
  return scriptFailure(
    `${params.subject} cannot use ${name}: ${reason}. Add ${name} to payload.toolsAllow or remove the call.`,
    "invalid_input",
  );
}

export function parseTriggerResult(
  result: Extract<CodeModeHeadlessResult, { status: "completed" }>,
): CronTriggerEvaluationResult {
  const candidate = scriptResultCandidate(result, true);
  if (!isRecord(candidate) || typeof candidate.fire !== "boolean") {
    return scriptFailure("cron trigger script must return an object with boolean fire");
  }
  if (candidate.message !== undefined && typeof candidate.message !== "string") {
    return scriptFailure("cron trigger script message must be a string");
  }
  const state = validateCronState(candidate, "cron trigger");
  if (!state.ok) {
    return scriptFailure(state.error, state.code);
  }
  return {
    kind: "evaluated",
    fire: candidate.fire,
    ...(state.checks ? { checks: state.checks } : {}),
    ...(typeof candidate.message === "string" ? { message: candidate.message } : {}),
    ...(state.stateChanged ? { state: state.state } : {}),
  };
}

export type CronScriptPayloadExecutionResult =
  | {
      kind: "completed";
      sessionKey: string;
      notify?: string;
      result?: CronRunOutcome["result"];
      checks?: CronRunOutcome["checks"];
      wake?: "now" | "next-heartbeat";
      stateChanged: boolean;
      state?: unknown;
      nextCheck?: { delayMs: number };
    }
  | CronScriptFailure;

function validateCronState(candidate: Record<string, unknown>, label: string) {
  const { checks } = candidate;
  if (checks !== undefined && !isAutomationChecks(checks)) {
    return {
      ok: false as const,
      code: "invalid_input" as const,
      error: `${label} checks require unique ids and either requestRepair or verified`,
    };
  }
  if (!Object.hasOwn(candidate, "state")) {
    return { ok: true as const, checks, stateChanged: false as const };
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(candidate.state);
  } catch (error) {
    return {
      ok: false as const,
      code: "internal_error" as const,
      error: `${label} state is not JSON-serializable: ${formatErrorMessageWithCode(error)}`,
    };
  }
  if (serialized === undefined) {
    return {
      ok: false as const,
      code: "internal_error" as const,
      error: `${label} state is not JSON-serializable`,
    };
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_TRIGGER_STATE_BYTES) {
    return {
      ok: false as const,
      code: "output_limit_exceeded" as const,
      error: `${label} state exceeds the 16KB limit`,
    };
  }
  return {
    ok: true as const,
    checks,
    stateChanged: true as const,
    state: JSON.parse(serialized) as unknown,
  };
}

export function parseScriptPayloadResult(
  result: Extract<CodeModeHeadlessResult, { status: "completed" }>,
  sessionKey: string,
): CronScriptPayloadExecutionResult {
  const candidate = scriptResultCandidate(result);
  if (!isRecord(candidate)) {
    return scriptFailure("cron script payload must return an object");
  }
  const recorded = parseAutomationResult(candidate.result);
  if (candidate.result !== undefined && !recorded) {
    return scriptFailure(
      "cron script payload result must be a valid automation result",
      "invalid_input",
    );
  }
  if (candidate.notify !== undefined && typeof candidate.notify !== "string") {
    return scriptFailure("cron script payload notify must be a string");
  }
  if (
    candidate.wake !== undefined &&
    candidate.wake !== "now" &&
    candidate.wake !== "next-heartbeat"
  ) {
    return scriptFailure('cron script payload wake must be "now" or "next-heartbeat"');
  }
  let nextCheck: { delayMs: number } | undefined;
  if (candidate.nextCheck !== undefined) {
    if (typeof candidate.nextCheck !== "string") {
      return scriptFailure("cron script payload nextCheck must be a duration string");
    }
    try {
      const delayMs = parseDurationMs(candidate.nextCheck);
      if (delayMs <= 0) {
        throw new Error("duration must be positive");
      }
      nextCheck = { delayMs };
    } catch {
      return scriptFailure("cron script payload nextCheck must be a positive duration");
    }
  }
  const state = validateCronState(candidate, "cron script payload");
  if (!state.ok) {
    return scriptFailure(state.error, state.code);
  }
  return {
    kind: "completed",
    sessionKey,
    ...(recorded ? { result: recorded } : {}),
    ...(candidate.notify !== undefined ? { notify: candidate.notify } : {}),
    ...(candidate.wake !== undefined ? { wake: candidate.wake } : {}),
    ...(state.checks ? { checks: state.checks } : {}),
    stateChanged: state.stateChanged,
    ...(state.stateChanged ? { state: state.state } : {}),
    ...(nextCheck ? { nextCheck } : {}),
  };
}
