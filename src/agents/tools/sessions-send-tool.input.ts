import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import { createSessionVisibilityRowChecker } from "../../plugin-sdk/session-visibility.js";
import { normalizeAgentIdSelectorStrict } from "../../routing/session-key.js";
import { describeAgentIdForName } from "../identity.js";
import { ToolInputError } from "../tool-input-error.js";
import { readNonNegativeIntegerParam, readToolStringParam } from "./common.js";
import type { resolveSessionToolContext } from "./sessions-helpers.js";
import { resolveConfiguredAgentMainSessionKey } from "./sessions-send-tool.delivery.js";
import { SESSIONS_SEND_DESCRIPTION_MAX_LENGTH } from "./sessions-send-tool.schema.js";

type SendTargetScope = Pick<
  ReturnType<typeof resolveSessionToolContext>,
  | "cfg"
  | "mainKey"
  | "effectiveRequesterKey"
  | "mainSessionKey"
  | "restrictToSpawned"
  | "sessionVisibility"
  | "a2aPolicy"
> & { requesterAgentId: string };

export function formatUnknownAgentError(agentId: string | undefined, scope?: SendTargetScope) {
  const error = `Agent "${agentId}" not found.`;
  const nextStep = "Run openclaw agents list to see configured agents.";
  if (!agentId || !scope || scope.restrictToSpawned) {
    return `${error} ${nextStep}`;
  }
  const { cfg, mainKey, requesterAgentId } = scope;
  const sendAccess = createSessionVisibilityRowChecker({
    action: "send",
    requesterAgentId,
    requesterSessionKey: scope.effectiveRequesterKey,
    mainSessionKey: scope.mainSessionKey,
    visibility: scope.sessionVisibility,
    a2aPolicy: scope.a2aPolicy,
  });
  const isTarget = (id: string) => {
    const key = resolveConfiguredAgentMainSessionKey({ cfg, agentId: id, mainKey });
    return key !== undefined && sendAccess.check({ key, agentId: id }).allowed;
  };
  const hint = describeAgentIdForName(cfg, agentId, isTarget);
  return `${error}${hint ? ` ${hint}` : ""} ${nextStep}`;
}

export function readSessionsSendTarget(params: Record<string, unknown>, scope?: SendTargetScope) {
  const sessionKeyParam = readToolStringParam(params, "sessionKey");
  const labelParam = readToolStringParam(params, "label");
  const labelAgentIdInput = readToolStringParam(params, "agentId");
  const normalizedLabelAgentId =
    labelAgentIdInput === undefined ? null : normalizeAgentIdSelectorStrict(labelAgentIdInput);
  if (normalizedLabelAgentId && !normalizedLabelAgentId.ok) {
    return { ok: false as const, error: formatUnknownAgentError(labelAgentIdInput, scope) };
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

export function readSessionsSendFastMode(params: Record<string, unknown>): FastMode | undefined {
  const value = params.fastMode;
  if (
    value === undefined ||
    typeof value === "boolean" ||
    value === "auto" ||
    value === "ultrafast"
  ) {
    return value;
  }
  throw new ToolInputError("fastMode must be true, false, auto, or ultrafast");
}
