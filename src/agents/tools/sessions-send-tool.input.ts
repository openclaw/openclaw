import { normalizeAgentIdStrict } from "../../routing/session-key.js";
import { ToolInputError } from "../tool-input-error.js";
import { readNonNegativeIntegerParam, readToolStringParam } from "./common.js";
import { SESSIONS_SEND_DESCRIPTION_MAX_LENGTH } from "./sessions-send-tool.schema.js";

export function readSessionsSendTarget(params: Record<string, unknown>) {
  const sessionKeyParam = readToolStringParam(params, "sessionKey");
  const labelParam = readToolStringParam(params, "label");
  const labelAgentIdInput = readToolStringParam(params, "agentId");
  const normalizedLabelAgentId =
    labelAgentIdInput === undefined ? null : normalizeAgentIdStrict(labelAgentIdInput);
  if (normalizedLabelAgentId && !normalizedLabelAgentId.ok) {
    return {
      ok: false as const,
      error: `Agent "${labelAgentIdInput}" not found. Run openclaw agents list to see configured agents.`,
    };
  }
  return {
    ok: true as const,
    sessionKeyParam,
    labelParam,
    labelAgentIdInput,
    explicitTargetAgentId: normalizedLabelAgentId?.value,
  };
}

function exceedsPreviewLength(text: string) {
  const limit = SESSIONS_SEND_DESCRIPTION_MAX_LENGTH;
  return text.length > limit * 2 || (text.length > limit && Array.from(text).length > limit);
}

export function readSessionsSendContent(params: Record<string, unknown>) {
  const message = readToolStringParam(params, "message", { required: true, trim: false });
  if (!message.trim()) {
    throw new ToolInputError("message required");
  }
  if (params.description === undefined) {
    if (exceedsPreviewLength(message)) {
      throw new ToolInputError(
        `description is required for messages longer than ${SESSIONS_SEND_DESCRIPTION_MAX_LENGTH} characters`,
      );
    }
    return { message, description: undefined };
  }
  const description = readToolStringParam(params, "description", { required: true, trim: false });
  const trimmed = description.trim();
  if (!trimmed || exceedsPreviewLength(description)) {
    throw new ToolInputError(
      `description must be non-blank and at most ${SESSIONS_SEND_DESCRIPTION_MAX_LENGTH} characters`,
    );
  }
  return { message, description: trimmed.replace(/[\r\n\u2028\u2029]+/gu, " ") };
}

export function readSessionsSendTimeout(
  params: Record<string, unknown>,
  mode: ReturnType<typeof readSessionsSendMode>,
): number {
  if (mode === "resume" && (readNonNegativeIntegerParam(params, "timeoutSeconds") ?? 0) > 0) {
    throw new ToolInputError(
      "mode=resume returns admission only; omit timeoutSeconds or set timeoutSeconds=0. The task owner delivers completion.",
    );
  }
  return mode === "steer" || mode === "resume"
    ? 0
    : (readNonNegativeIntegerParam(params, "timeoutSeconds") ?? 0);
}

export function readSessionsSendMode(params: Record<string, unknown>) {
  const mode = readToolStringParam(params, "mode");
  if (
    mode !== undefined &&
    mode !== "notify" &&
    mode !== "steer" &&
    mode !== "followup" &&
    mode !== "resume"
  ) {
    throw new ToolInputError("mode must be notify, steer, followup, or resume");
  }
  return mode;
}
