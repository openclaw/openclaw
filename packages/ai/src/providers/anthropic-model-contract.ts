import {
  bindsClaudeThinkingPrefix,
  rejectsClaudeAssistantPrefill,
  requiresClaudeDefaultSampling,
  requiresClaudeMandatoryAdaptiveThinking,
  resolveClaudeFable5ModelIdentity,
  resolveClaudeMessagesThinkingProfile,
  resolveClaudeHaiku55ModelIdentity,
  resolveClaudeModelIdentity,
  resolveClaudeNativeThinkingLevelMap,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  supportsClaudeNativeMaxEffort,
  supportsClaudeNativeXhighEffort,
  usesClaude5RequestContract,
} from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { clampThinkingLevel } from "../model-utils.js";
import type { AnthropicEffort } from "../provider-options.js";
import { resolveAnthropicWireApi } from "../transports/anthropic-messages-api.js";
import { restorePausedSearchReplay } from "../transports/anthropic-search-replay.js";
import type {
  Context,
  Model,
  ModelRequestHeaders,
  SimpleStreamOptions,
  StopReason,
} from "../types.js";
import { headersToRecord } from "../utils/headers.js";
export {
  bindsClaudeThinkingPrefix,
  requiresClaudeBetweenToolsThinking,
  requiresClaudeDefaultSampling,
  requiresClaudeMandatoryAdaptiveThinking,
  resolveClaudeFable5ModelIdentity,
  resolveClaudeHaiku55ModelIdentity,
  resolveClaudeModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeNativeThinkingLevelMap,
  resolveClaudeOpus55ModelIdentity,
  resolveClaudeOpusSonnet56ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
  supportsClaudeAdaptiveThinking,
  supportsClaudeNativeMaxEffort,
  supportsClaudeNativeXhighEffort,
} from "@openclaw/llm-core";

export const ANTHROPIC_CLAUDE_CODE_VERSION = "2.1.280";

let learnedClaudeCodeVersion: string | undefined;

function parseClaudeCodeVersion(value: string | undefined): number[] | undefined {
  const match = value?.match(/^(\d+)\.(\d+)\.(\d+)$/);
  const parts = match?.slice(1).map(Number);
  return parts?.every(Number.isSafeInteger) ? parts : undefined;
}

function isNewerClaudeCodeVersion(candidate: string | undefined, current: string): boolean {
  const next = parseClaudeCodeVersion(candidate);
  const base = parseClaudeCodeVersion(current);
  if (!next || !base) {
    return false;
  }
  for (const [index, part] of next.entries()) {
    const other = base[index] ?? 0;
    if (part !== other) {
      return part > other;
    }
  }
  return false;
}

function currentClaudeCodeVersionFloor(): string {
  return learnedClaudeCodeVersion ?? ANTHROPIC_CLAUDE_CODE_VERSION;
}

function readBadRequestPayload(error: unknown): Record<string, unknown> | undefined {
  if (!isRecord(error) || error.status !== 400) {
    return undefined;
  }
  const body = error.errorBody ?? error.error;
  const payload = isRecord(body) && isRecord(body.error) ? body.error : body;
  return isRecord(payload) ? payload : undefined;
}

export function readRequiredClaudeCodeVersion(error: unknown): string | undefined {
  const payload = readBadRequestPayload(error);
  if (!payload || typeof payload.message !== "string") {
    return undefined;
  }
  const details = payload.details;
  if (!isRecord(details) || details.error_code !== "claude_code_version_too_old") {
    return undefined;
  }
  const required = payload.message.match(/version (\d+\.\d+\.\d+) or newer is required/)?.[1];
  return parseClaudeCodeVersion(required) ? required : undefined;
}

export function raiseClaudeCodeVersionFloor(required: string): boolean {
  if (!isNewerClaudeCodeVersion(required, currentClaudeCodeVersionFloor())) {
    return false;
  }
  learnedClaudeCodeVersion = required;
  return true;
}

export function resetLearnedClaudeCodeVersionForTest(): void {
  learnedClaudeCodeVersion = undefined;
}

export function readRejectedSearchResult(error: unknown) {
  const payload = readBadRequestPayload(error);
  if (payload?.type !== "invalid_request_error" || typeof payload.message !== "string") {
    return undefined;
  }
  const match =
    /^messages\.(\d+)\.content\.(\d+): Invalid `?encrypted_content`? in `?search_result`? block\.?$/u.exec(
      payload.message,
    );
  return match ? { message: Number(match[1]), block: Number(match[2]) } : undefined;
}

export function isWebSearchDisabledError(error: unknown): boolean {
  const payload = readBadRequestPayload(error);
  return (
    payload?.type === "invalid_request_error" &&
    typeof payload.message === "string" &&
    /^(?:the )?web[ _]search(?: tool)? is (?:not enabled|disabled)(?: for (?:this|your|the) organization)?(?:[.!:]|$)/i.test(
      payload.message,
    )
  );
}

export function isUnsupportedClaudeFastModeError(error: unknown): boolean {
  const payload = readBadRequestPayload(error);
  return (
    typeof payload?.message === "string" &&
    payload.message.includes("does not support the `speed` parameter")
  );
}

export function buildAnthropicClaudeCodeIdentity(
  betaHeader: string | undefined,
  ...headerSources: (ModelRequestHeaders | undefined)[]
): { headers: Record<string, string>; version: string } {
  const headers = new Headers({
    accept: "application/json",
    "anthropic-dangerous-direct-browser-access": "true",
    ...(betaHeader ? { "anthropic-beta": betaHeader } : {}),
    "x-app": "cli",
  });
  for (const source of headerSources) {
    for (const [name, value] of Object.entries(source ?? {})) {
      if (value === null) {
        headers.delete(name);
      } else {
        headers.set(name, value);
      }
    }
  }
  const floor = currentClaudeCodeVersionFloor();
  const candidate = headers.get("user-agent")?.match(/^claude-cli\/(\d+\.\d+\.\d+)$/)?.[1];
  const version = candidate && isNewerClaudeCodeVersion(candidate, floor) ? candidate : floor;
  headers.set("user-agent", `claude-cli/${version}`);
  return { headers: headersToRecord(headers), version };
}

type ReplayModelRef = {
  provider?: string;
  api?: string;
  modelId?: string;
  responseModelId?: string;
  modelParams?: Record<string, unknown>;
};

function normalizeModelId(modelId?: string): string {
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  const unprefixed = normalized.startsWith("anthropic/")
    ? normalized.slice("anthropic/".length)
    : normalized;
  return unprefixed.replace(/[._\s]+/g, "-");
}

function normalizeApi(api?: string): string {
  return resolveAnthropicWireApi(normalizeLowercaseStringOrEmpty(api));
}

function hasConcreteResponseModel(ref: ReplayModelRef): boolean {
  const responseModelId = normalizeModelId(ref.responseModelId);
  return responseModelId.length > 0 && responseModelId !== normalizeModelId(ref.modelId);
}

export function usesClaudeFable5MessagesContract(model: {
  id?: string;
  params?: Record<string, unknown>;
  api?: string;
}): boolean {
  return (
    normalizeApi(model.api) === "anthropic-messages" &&
    resolveClaudeFable5ModelIdentity(model) !== undefined
  );
}

export function usesClaudeStreamingRefusalContract(model: {
  id?: string;
  params?: Record<string, unknown>;
  api?: string;
}): boolean {
  return normalizeApi(model.api) === "anthropic-messages" && usesClaude5RequestContract(model);
}

export function requiresClaudeAdaptiveThinking(model: {
  id?: string;
  params?: Record<string, unknown>;
  api?: string;
}): boolean {
  if (normalizeApi(model.api) !== "anthropic-messages") {
    return false;
  }
  return requiresClaudeMandatoryAdaptiveThinking(model);
}

export function defaultsClaudeAdaptiveThinking(model: {
  id?: string;
  params?: Record<string, unknown>;
  api?: string;
}): boolean {
  return (
    requiresClaudeAdaptiveThinking(model) ||
    (normalizeApi(model.api) === "anthropic-messages" && usesClaude5RequestContract(model))
  );
}

export function resolveAnthropicThinkingEffort(
  model: Model<"anthropic-messages">,
  level: SimpleStreamOptions["reasoning"],
): AnthropicEffort {
  const thinkingLevelMap = resolveClaudeNativeThinkingLevelMap(model);
  const requestedLevel = level ?? resolveClaudeMessagesThinkingProfile(model)?.defaultLevel;
  // The implicit Messages fallback applies even without a catalog reasoning
  // ladder. Honor its remaps and exclusions without lowering unmapped defaults.
  const clampModel = {
    ...model,
    ...(requestedLevel === undefined || typeof model.params?.canonicalModelId === "string"
      ? { reasoning: true }
      : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
  };
  const resolvedLevel = clampThinkingLevel(clampModel, requestedLevel ?? "high");
  const mapped = thinkingLevelMap?.[resolvedLevel];
  if (typeof mapped === "string") {
    return mapped as AnthropicEffort;
  }
  switch (resolvedLevel) {
    case "off":
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "xhigh":
      return supportsClaudeNativeXhighEffort(model) ? "xhigh" : "high";
    case "max":
      return supportsClaudeNativeMaxEffort(model) ? "max" : "high";
    default:
      return "high";
  }
}

export function mapAnthropicStopReason(reason: string | undefined): StopReason {
  switch (reason) {
    case "end_turn":
    case "pause_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "tool_use":
      return "toolUse";
    case "refusal":
    case "sensitive":
      return "error";
    default:
      throw new Error(`Unhandled stop reason: ${String(reason)}`);
  }
}

export function prepareClaudeNoPrefillRequestContext(
  model: Model,
  context: Context,
  options?: { sessionId?: string; authProfileId?: string },
): Context {
  if (
    !rejectsClaudeAssistantPrefill(model) ||
    restorePausedSearchReplay(context.messages.at(-1), model, options)
  ) {
    return context;
  }

  let end = context.messages.length;
  while (end > 0) {
    const message = context.messages[end - 1];
    if (
      message?.role !== "assistant" ||
      (Array.isArray(message.content) && message.content.some((block) => block.type === "toolCall"))
    ) {
      break;
    }
    end -= 1;
  }
  return end === context.messages.length
    ? context
    : { ...context, messages: context.messages.slice(0, end) };
}

export function applyClaudeRequestContract(
  params: {
    temperature?: unknown;
    top_p?: unknown;
    top_k?: unknown;
    service_tier?: unknown;
  },
  model: {
    id?: string;
    params?: Record<string, unknown>;
    api?: string;
  },
): void {
  if (normalizeApi(model.api) !== "anthropic-messages") {
    return;
  }
  if (!requiresClaudeDefaultSampling(model)) {
    return;
  }
  delete params.temperature;
  delete params.top_p;
  delete params.top_k;
  if (
    resolveClaudeOpus5ModelIdentity(model) !== undefined ||
    resolveClaudeSonnet5ModelIdentity(model) !== undefined ||
    resolveClaudeHaiku55ModelIdentity(model) !== undefined
  ) {
    delete params.service_tier;
  }
}

function resolveReplayClaudeIdentity(ref: ReplayModelRef): string | undefined {
  if (normalizeApi(ref.api) !== "anthropic-messages") {
    return undefined;
  }
  const modelRef = hasConcreteResponseModel(ref)
    ? { id: ref.responseModelId }
    : { id: ref.modelId, params: ref.modelParams };
  const identity = resolveClaudeModelIdentity(modelRef);
  return identity.startsWith("claude-") ? identity : undefined;
}

export function prepareModelBoundThinkingReplay(
  target: Pick<Model, "api" | "provider" | "id" | "params">,
) {
  const targetApi = normalizeApi(target.api);
  const targetIdentity = resolveReplayClaudeIdentity({
    api: target.api,
    modelId: target.id,
    modelParams: target.params,
  });
  const targetProvider = normalizeLowercaseStringOrEmpty(target.provider);
  const targetModelId = normalizeModelId(target.id);
  return (source: ReplayModelRef): "default" | "preserve" | "drop" => {
    const sourceApi = normalizeApi(source.api);
    const sourceIdentity = resolveReplayClaudeIdentity(source);
    if (!sourceIdentity && !targetIdentity) {
      return "default";
    }
    if (sourceIdentity && targetIdentity && sourceApi === targetApi) {
      return sourceIdentity === targetIdentity || !bindsClaudeThinkingPrefix({ id: sourceIdentity })
        ? "preserve"
        : "drop";
    }
    if (
      !sourceIdentity &&
      !hasConcreteResponseModel(source) &&
      targetIdentity &&
      normalizeLowercaseStringOrEmpty(source.provider) === targetProvider &&
      sourceApi === targetApi &&
      normalizeModelId(source.modelId) === targetModelId
    ) {
      return "preserve";
    }
    return sourceApi === targetApi && sourceIdentity === targetIdentity ? "preserve" : "drop";
  };
}
