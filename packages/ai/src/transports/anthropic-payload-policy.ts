import type { BetaContextManagementConfig } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { TextBlockParam } from "@anthropic-ai/sdk/resources/messages.js";
import type { Model, PreparedSystemPrompt, Usage } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { getAiTransportHost } from "../host.js";
import type { AnthropicContextManagementOptions, AnthropicOptions } from "../provider-options.js";
import { isAnthropicOAuthApiKey } from "../providers/anthropic-auth-headers.js";
import {
  ANTHROPIC_CLAUDE_CODE_VERSION,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeOpusSonnet56ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
  usesClaudeFable5MessagesContract,
} from "../providers/anthropic-model-contract.js";
import {
  ANTHROPIC_SERVER_SIDE_FALLBACK_BETA,
  ANTHROPIC_SERVER_SIDE_FALLBACKS,
} from "../providers/anthropic-server-fallback.js";
import { resolveCacheRetention } from "../providers/cache-retention.js";
import {
  matchesGoogleVertexHost,
  resolveGoogleVertexOrigin,
} from "../providers/google-vertex-endpoint.js";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.js";
import {
  splitSystemPromptCacheBoundaryForWire,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY,
  splitSystemPromptRelocatableBoundary,
  stripSystemPromptCacheBoundary,
  stripSystemPromptRelocatableBoundary,
} from "../utils/system-prompt-cache-boundary.js";
import {
  DEFAULT_ANTHROPIC_BASE_URL,
  isOfficialAnthropicMessagesEndpoint,
  resolveAnthropicBaseUrl,
} from "./anthropic-endpoint.js";
import { ANTHROPIC_MESSAGES_API, resolveAnthropicWireApi } from "./anthropic-messages-api.js";
import { resolveProviderEndpoint, resolveProviderRequestCapabilities } from "./host-policy.js";
import { parsePositiveInteger } from "./transport-utils.js";

/** @deprecated Anthropic-family provider payload helper; do not use from third-party plugins. */
type AnthropicServiceTier = "auto" | "standard_only";

/** @deprecated Anthropic-family provider payload helper; do not use from third-party plugins. */
type AnthropicEphemeralCacheControl = {
  type: "ephemeral";
  ttl?: "1h" | "5m";
};

type AnthropicPayloadPolicyInput = {
  api?: string;
  baseUrl?: string;
  cacheRetention?: "short" | "long" | "none";
  cacheTtlPruning?: AnthropicContextManagementOptions["cacheTtlPruning"];
  contextWindow?: unknown;
  enableCacheControl?: boolean;
  provider?: string;
  serviceTier?: AnthropicServiceTier;
};

const ANTHROPIC_CACHE_CONTROL_LIMIT = 4;

const ANTHROPIC_PUBLIC = {
  provider: "anthropic",
  endpointClass: "anthropic-public",
  hostname: new URL(DEFAULT_ANTHROPIC_BASE_URL).hostname,
};
const ANTHROPIC_VERTEX = { provider: "anthropic-vertex", endpointClass: "google-vertex" };
/** @deprecated Anthropic-family provider payload helper; do not use from third-party plugins. */
type AnthropicPayloadPolicy = ReturnType<typeof resolveAnthropicPayloadPolicy>;

export function isDirectAnthropicModel(
  model: { provider?: unknown; baseUrl?: string },
  env: { ANTHROPIC_BASE_URL?: string } = process.env,
): boolean {
  const baseUrl = model.baseUrl?.trim() || env.ANTHROPIC_BASE_URL?.trim();
  const endpointModel = baseUrl === model.baseUrl ? model : { ...model, baseUrl };
  const endpointClass = resolveProviderEndpoint(endpointModel).endpointClass;
  return (
    normalizeOptionalLowercaseString(model.provider) === ANTHROPIC_PUBLIC.provider &&
    (endpointClass === ANTHROPIC_PUBLIC.endpointClass ||
      (endpointClass === "default" &&
        (!baseUrl || URL.parse(baseUrl)?.hostname === ANTHROPIC_PUBLIC.hostname)))
  );
}

export function supportsAnthropicServerSideFallback(model: Model<"anthropic-messages">): boolean {
  return (
    (usesClaudeFable5MessagesContract(model) ||
      resolveClaudeOpus5ModelIdentity(model) !== undefined ||
      resolveClaudeSonnet55ModelIdentity(model) !== undefined ||
      resolveClaudeOpusSonnet56ModelIdentity(model) !== undefined) &&
    isDirectAnthropicModel(model)
  );
}

// Clearing can invalidate the entire cached prefix from the first edited result.
function shouldClearToolResults(
  retention: AnthropicPayloadPolicyInput["cacheRetention"],
  enabled?: boolean,
) {
  return enabled ?? retention === "none";
}

export function isAnthropicServerToolClearingEnabled(
  model: { provider?: unknown; api?: unknown; baseUrl?: string },
  apiKey?: string,
): boolean {
  const resolvedApiKey = apiKey && getAiTransportHost().resolveSecretSentinel(apiKey);
  return (
    Boolean(resolvedApiKey?.trim()) &&
    !isAnthropicOAuthApiKey(resolvedApiKey) &&
    normalizeOptionalLowercaseString(model.api) === "anthropic-messages" &&
    isDirectAnthropicModel(model)
  );
}

function isLongTtlEligibleEndpoint(baseUrl: string | undefined): boolean {
  const url = typeof baseUrl === "string" && URL.parse(baseUrl);
  return Boolean(
    url && (url.hostname === ANTHROPIC_PUBLIC.hostname || matchesGoogleVertexHost(url.hostname)),
  );
}

export function resolveAnthropicEphemeralCacheControl(
  baseUrl: string | undefined,
  cacheRetention: AnthropicPayloadPolicyInput["cacheRetention"],
): AnthropicEphemeralCacheControl | undefined {
  const retention = resolveCacheRetention(cacheRetention);
  if (retention === "none") {
    return undefined;
  }
  const ttl =
    retention === "long" && (cacheRetention === "long" || isLongTtlEligibleEndpoint(baseUrl))
      ? "1h"
      : undefined;
  return { type: "ephemeral", ...(ttl ? { ttl } : {}) };
}

export function resolveAnthropicCacheOptions(
  model: Model<"anthropic-messages">,
  cacheRetention?: "short" | "long" | "none",
) {
  const isFireworks = model.provider === "fireworks";
  const supportsLongCacheRetention = model.compat?.supportsLongCacheRetention ?? !isFireworks;
  const baseUrl = resolveAnthropicBaseUrl(model.baseUrl);
  const cacheControl = resolveAnthropicEphemeralCacheControl(baseUrl, cacheRetention);
  return {
    cacheControl:
      cacheControl && !supportsLongCacheRetention ? { type: "ephemeral" as const } : cacheControl,
    supportsCacheControlOnTools: model.compat?.supportsCacheControlOnTools ?? !isFireworks,
  };
}

function sdkRequestRoot(baseUrl: string): string | undefined {
  return URL.parse(baseUrl.endsWith("/") ? baseUrl : baseUrl + "/")?.href;
}

function supportsProfileCacheRetention(
  model: Model,
  client: AnthropicOptions["client"],
  profile: "provider" | "transport",
): boolean {
  const managed = profile === "transport";
  const api = managed ? resolveAnthropicWireApi(model.api) : model.api;
  if (api !== ANTHROPIC_MESSAGES_API) {
    return false;
  }
  const { endpointClass } = resolveProviderEndpoint(model);
  if (model.provider === ANTHROPIC_PUBLIC.provider) {
    if (endpointClass !== "default" && endpointClass !== ANTHROPIC_PUBLIC.endpointClass) {
      return false;
    }
    if (managed) {
      return isOfficialAnthropicMessagesEndpoint(model.baseUrl);
    }
    const baseUrl = model.baseUrl ?? process.env.ANTHROPIC_BASE_URL?.trim();
    const root = DEFAULT_ANTHROPIC_BASE_URL + "/";
    return (
      sdkRequestRoot(baseUrl || DEFAULT_ANTHROPIC_BASE_URL) === root &&
      (!client ||
        ((client.apiKey != null || client.authToken != null) &&
          sdkRequestRoot(client.baseURL) === root))
    );
  }
  if (
    managed ||
    model.provider !== ANTHROPIC_VERTEX.provider ||
    (endpointClass !== "default" && endpointClass !== ANTHROPIC_VERTEX.endpointClass) ||
    !client ||
    !("region" in client) ||
    typeof client.region !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,50}[a-z0-9])?$/.test(client.region)
  ) {
    return false;
  }
  const origin = resolveGoogleVertexOrigin(client.region);
  const modelUrl = URL.parse(model.baseUrl)?.href.replace(/\/+$/, "");
  const target = sdkRequestRoot(client.baseURL);
  return (modelUrl === origin || modelUrl === origin + "/v1") && target === origin + "/v1/";
}

function resolveAnthropicRequestRetention(
  model: Model,
  options: AnthropicOptions | undefined,
  profile: "provider" | "transport",
) {
  const fallback = options?.cacheRetentionDefault;
  return options?.cacheRetention === undefined &&
    fallback !== undefined &&
    supportsProfileCacheRetention(model, options?.client, profile)
    ? resolveCacheRetention(undefined, fallback)
    : options?.cacheRetention;
}

export function resolveAnthropicRequestCache(
  model: Model<"anthropic-messages">,
  options: AnthropicOptions | undefined,
  profile: "provider" | "transport",
) {
  return resolveAnthropicCacheOptions(
    model,
    resolveAnthropicRequestRetention(model, options, profile),
  );
}

const normalizedSystemBlocks = new WeakMap<PreparedSystemPrompt, Map<string, TextBlockParam[]>>();

const sessionSharedSystemBlocks = new WeakSet<object>();

export function buildAnthropicSystemBlocks(
  systemPrompt: string | undefined,
  isOAuthToken: boolean,
  cacheControl: AnthropicEphemeralCacheControl | undefined,
  claudeCodeVersion = ANTHROPIC_CLAUDE_CODE_VERSION,
  preparedSystemPrompt?: PreparedSystemPrompt,
): TextBlockParam[] | undefined {
  const revision = preparedSystemPrompt?.text === systemPrompt ? preparedSystemPrompt : undefined;
  const policy = cacheControl ? (cacheControl.ttl ?? "default") : "none";
  let variants = revision && normalizedSystemBlocks.get(revision);
  let blocks = variants?.get(policy);
  if (!blocks) {
    blocks = systemPrompt ? [{ type: "text", text: sanitizeSurrogates(systemPrompt) }] : [];
    normalizeAnthropicSystemBlocks(
      blocks,
      revision && cacheControl ? { ...cacheControl } : cacheControl,
    );
    if (systemPrompt && blocks.length === 0) {
      blocks.push({ type: "text", text: "" });
    }
    if (revision) {
      variants ??= new Map();
      variants.set(policy, blocks);
      normalizedSystemBlocks.set(revision, variants);
    }
  }
  if (revision) {
    blocks = blocks.map((block) => {
      const editable = {
        ...block,
        ...(block.cache_control ? { cache_control: { ...block.cache_control } } : {}),
      };
      if (sessionSharedSystemBlocks.has(block)) {
        sessionSharedSystemBlocks.add(editable);
      }
      return editable;
    });
  }
  if (isOAuthToken) {
    const identityCacheControl = blocks.some((block) => block.cache_control)
      ? undefined
      : cacheControl;
    blocks.unshift(
      {
        type: "text",
        text: `x-anthropic-billing-header: cc_version=${claudeCodeVersion}; cc_entrypoint=sdk-cli;`,
      },
      {
        type: "text",
        text: "You are Claude Code, Anthropic's official CLI for Claude.",
        ...(identityCacheControl ? { cache_control: identityCacheControl } : {}),
      },
    );
  }
  return blocks.length > 0 ? blocks : undefined;
}

export function applyAnthropicRequestCacheControl(
  payload: { system?: unknown; tools?: unknown; messages?: unknown },
  cacheControl: AnthropicEphemeralCacheControl | undefined,
  supportsCacheControlOnTools: boolean,
  cacheBreakpointOptOutMessageIndexes: ReadonlySet<number> = new Set(),
): void {
  if (!cacheControl) {
    return;
  }
  if (supportsCacheControlOnTools && Array.isArray(payload.tools)) {
    const lastTool = payload.tools.at(-1);
    if (isRecord(lastTool)) {
      lastTool.cache_control = cacheControl;
    }
  }
  const messages = payload.messages;
  let usedMarkers =
    countAnthropicCacheControlMarkers(payload.system) +
    countAnthropicCacheControlMarkers(payload.tools);
  const opensSession =
    Array.isArray(messages) &&
    !messages.some((message) => isRecord(message) && message.role === "assistant");
  if (opensSession && Array.isArray(payload.system)) {
    for (const block of payload.system) {
      if (
        usedMarkers < ANTHROPIC_CACHE_CONTROL_LIMIT - 1 &&
        isRecord(block) &&
        sessionSharedSystemBlocks.has(block) &&
        block.cache_control === undefined
      ) {
        block.cache_control = cacheControl;
        usedMarkers++;
      }
    }
  }
  const markerLimit = ANTHROPIC_CACHE_CONTROL_LIMIT - usedMarkers;
  if (!Array.isArray(messages) || messages.length === 0 || markerLimit <= 0) {
    return;
  }

  let stableEnd = messages.length;
  for (const index of cacheBreakpointOptOutMessageIndexes) {
    stableEnd = Math.min(stableEnd, index);
  }
  let marked = 0;
  for (let i = stableEnd - 1; i >= 0 && marked < Math.min(markerLimit, 2); i--) {
    const record = messages[i];
    if (!isRecord(record) || record.role !== "user") {
      continue;
    }

    const content = record.content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (!Array.isArray(blocks)) {
      continue;
    }

    for (let j = blocks.length - 1; j >= 0; j--) {
      const blockRecord = blocks[j];
      if (!isRecord(blockRecord)) {
        continue;
      }
      if (
        blockRecord.type === "text" ||
        blockRecord.type === "image" ||
        blockRecord.type === "tool_result"
      ) {
        if (Object.isFrozen(record) || Object.isFrozen(blocks) || Object.isFrozen(blockRecord)) {
          const markedBlocks = blocks.slice();
          markedBlocks[j] = { ...blockRecord, cache_control: cacheControl };
          messages[i] = { ...record, content: markedBlocks };
        } else {
          blockRecord.cache_control = cacheControl;
          if (typeof content === "string") {
            record.content = blocks;
          }
        }
        marked++;
        break;
      }
    }
  }
}

function normalizeAnthropicSystemBlocks(
  system: unknown,
  cacheControl: AnthropicEphemeralCacheControl | undefined,
): void {
  if (!Array.isArray(system)) {
    return;
  }

  const normalizedBlocks: Array<unknown> = [];
  for (const block of system) {
    if (!block || typeof block !== "object") {
      normalizedBlocks.push(block);
      continue;
    }
    const record = block as Record<string, unknown>;
    const blockText = record.text;
    if (record.type !== "text" || typeof blockText !== "string") {
      normalizedBlocks.push(block);
      continue;
    }
    if (!cacheControl) {
      record.text = stripSystemPromptCacheBoundary(blockText);
      continue;
    }
    record.text = stripSystemPromptRelocatableBoundary(blockText);
    const split = splitSystemPromptCacheBoundaryForWire(blockText);
    if (!split) {
      if (record.cache_control === undefined && !sessionSharedSystemBlocks.has(record)) {
        record.cache_control = cacheControl;
      }
      normalizedBlocks.push(record);
      continue;
    }

    const { cache_control: existingCacheControl, ...rest } = record;
    const stablePrefix = stripSystemPromptRelocatableBoundary(split.stablePrefix);
    if (stablePrefix) {
      normalizedBlocks.push({
        ...rest,
        text: stablePrefix,
        cache_control: existingCacheControl ?? cacheControl,
      });
    }
    const runtimeFactsStart = splitSystemPromptRelocatableBoundary(split.dynamicSuffix)
      ? split.dynamicSuffix.indexOf(SYSTEM_PROMPT_RELOCATABLE_BOUNDARY)
      : -1;
    const sessionShared =
      runtimeFactsStart > 0 ? split.dynamicSuffix.slice(0, runtimeFactsStart) : "";
    const sessionOwned = stripSystemPromptRelocatableBoundary(
      sessionShared.trim() ? split.dynamicSuffix.slice(runtimeFactsStart) : split.dynamicSuffix,
    );
    const dynamicSuffix = stripSystemPromptRelocatableBoundary(split.dynamicSuffix);
    if (sessionShared.trim() && sessionOwned) {
      const sharedBlock = { ...rest, text: sessionShared };
      sessionSharedSystemBlocks.add(sharedBlock);
      normalizedBlocks.push(sharedBlock, { ...rest, text: sessionOwned });
    } else if (dynamicSuffix) {
      normalizedBlocks.push({ ...rest, text: dynamicSuffix });
    }
  }

  if (cacheControl) {
    system.splice(0, system.length, ...normalizedBlocks);
  }
}

function countAnthropicCacheControlMarkers(blocks: unknown): number {
  if (!Array.isArray(blocks)) {
    return 0;
  }

  let count = 0;
  for (const block of blocks) {
    if (block && typeof block === "object" && "cache_control" in block) {
      count += 1;
    }
  }
  return count;
}

/** @deprecated Anthropic-family provider payload helper; do not use from third-party plugins. */
export function resolveAnthropicPayloadPolicy(input: AnthropicPayloadPolicyInput, model?: Model) {
  const capabilities = resolveProviderRequestCapabilities(
    {
      provider: input.provider,
      api: input.api,
      baseUrl: input.baseUrl,
      capability: "llm",
      transport: "stream",
    },
    model,
  );
  const clearing = input.cacheTtlPruning?.anthropicToolClearing;
  return {
    allowsServiceTier: capabilities.allowsAnthropicServiceTier,
    cacheControl:
      input.enableCacheControl === true
        ? resolveAnthropicEphemeralCacheControl(input.baseUrl, input.cacheRetention)
        : undefined,
    serviceTier: input.serviceTier,
    ...(input.cacheTtlPruning &&
    shouldClearToolResults(input.cacheRetention, clearing?.enabled) &&
    normalizeOptionalLowercaseString(input.api) === "anthropic-messages" &&
    isDirectAnthropicModel(input)
      ? {
          toolClearing: {
            keep: clearing?.keepToolUses ?? 3,
            trigger:
              clearing?.triggerInputTokens ??
              Math.max(50_000, Math.floor((parsePositiveInteger(input.contextWindow) ?? 0) * 0.3)),
            clearAtLeast:
              clearing?.clearAtLeastInputTokens ??
              Math.max(12_500, Math.floor((parsePositiveInteger(input.contextWindow) ?? 0) * 0.05)),
            tools: input.cacheTtlPruning.tools,
          },
        }
      : {}),
  };
}

type AnthropicContextManagementPayload = {
  context_management?: unknown;
  tools?: unknown;
  messages?: unknown;
};

function resolveToolClearingExclusions(
  payload: AnthropicContextManagementPayload,
  filter: NonNullable<AnthropicPayloadPolicy["toolClearing"]>["tools"],
): string[] {
  const compile = (patterns: string[] | undefined) =>
    (patterns ?? [])
      .map((pattern) => pattern.trim().toLowerCase())
      .filter(Boolean)
      .map(
        (pattern) =>
          new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("\\*", ".*")}$`),
      );
  const allow = compile(filter?.allow);
  const deny = compile(filter?.deny);
  if (allow.length === 0 && deny.length === 0) {
    return [];
  }
  const excluded = new Set(
    filter?.deny?.map((name) => name.trim()).filter((name) => name && !name.includes("*")),
  );
  const candidates = new Set<string>();
  for (const tool of Array.isArray(payload.tools) ? payload.tools : []) {
    if (isRecord(tool) && typeof tool.name === "string") {
      candidates.add(tool.name);
    }
  }
  for (const message of Array.isArray(payload.messages) ? payload.messages : []) {
    if (!isRecord(message) || !Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content) {
      if (isRecord(block) && block.type === "tool_use" && typeof block.name === "string") {
        candidates.add(block.name);
      }
    }
  }
  for (const toolName of candidates) {
    const name = toolName.trim().toLowerCase();
    if (
      deny.some((pattern) => pattern.test(name)) ||
      (allow.length > 0 && !allow.some((pattern) => pattern.test(name)))
    ) {
      excluded.add(toolName);
    }
  }
  return [...excluded].toSorted();
}

function applyAnthropicContextManagementEdits(
  payload: AnthropicContextManagementPayload,
  policy: AnthropicPayloadPolicy,
): void {
  if (payload.context_management !== undefined) {
    return;
  }
  const edits: NonNullable<BetaContextManagementConfig["edits"]> = [];
  if (policy.toolClearing) {
    edits.push({
      type: "clear_tool_uses_20250919",
      trigger: { type: "input_tokens", value: policy.toolClearing.trigger },
      keep: { type: "tool_uses", value: policy.toolClearing.keep },
      clear_at_least: { type: "input_tokens", value: policy.toolClearing.clearAtLeast },
      exclude_tools: resolveToolClearingExclusions(payload, policy.toolClearing.tools),
      clear_tool_inputs: false,
    });
  }
  if (edits.length > 0) {
    payload.context_management = { edits };
  }
}

export function applyAnthropicContextManagementToRequest(
  payload: AnthropicContextManagementPayload,
  model: Model,
  options: AnthropicOptions | undefined,
  directApiKeyBetaHeader: string | undefined,
  profile: "provider" | "transport" = "provider",
): void {
  if (directApiKeyBetaHeader === undefined || !options?.cacheTtlPruning) {
    return;
  }
  applyAnthropicContextManagementEdits(
    payload,
    resolveAnthropicPayloadPolicy({
      ...model,
      api: "anthropic-messages",
      cacheRetention: resolveAnthropicRequestRetention(model, options, profile),
      cacheTtlPruning: options.cacheTtlPruning,
    }),
  );
}

export function resolveAnthropicRequestBetaHeader(
  payload: AnthropicContextManagementPayload & { fallbacks?: unknown },
  directApiKeyBetaHeader: string | undefined,
): string | undefined {
  if (directApiKeyBetaHeader === undefined) {
    return directApiKeyBetaHeader;
  }
  const edits = isRecord(payload.context_management) ? payload.context_management.edits : undefined;
  const betas = new Set(
    directApiKeyBetaHeader
      .split(",")
      .map((beta) => beta.trim())
      .filter(Boolean),
  );
  if (payload.fallbacks === ANTHROPIC_SERVER_SIDE_FALLBACKS) {
    betas.add(ANTHROPIC_SERVER_SIDE_FALLBACK_BETA);
  }
  for (const edit of Array.isArray(edits) ? edits : []) {
    if (!isRecord(edit)) {
      continue;
    }
    if (edit.type === "clear_tool_uses_20250919") {
      betas.add("context-management-2025-06-27");
    }
  }
  return [...betas].join(",");
}

export function logAnthropicContextEdits(event: unknown, usage?: Usage): void {
  if (!isRecord(event) || !isRecord(event.context_management)) {
    return;
  }
  const edits = event.context_management.applied_edits;
  let reported = false;
  let clearedTools = 0;
  let clearedTokens = 0;
  for (const edit of Array.isArray(edits) ? edits : []) {
    if (
      !isRecord(edit) ||
      edit.type !== "clear_tool_uses_20250919" ||
      typeof edit.cleared_tool_uses !== "number" ||
      !Number.isSafeInteger(edit.cleared_tool_uses) ||
      edit.cleared_tool_uses < 0 ||
      typeof edit.cleared_input_tokens !== "number" ||
      !Number.isSafeInteger(edit.cleared_input_tokens) ||
      edit.cleared_input_tokens < 0
    ) {
      continue;
    }
    reported = true;
    clearedTools = Math.min(Number.MAX_SAFE_INTEGER, clearedTools + edit.cleared_tool_uses);
    clearedTokens = Math.min(Number.MAX_SAFE_INTEGER, clearedTokens + edit.cleared_input_tokens);
  }
  if (reported && usage) {
    usage.toolResultClearing = { clearedToolUses: clearedTools, clearedInputTokens: clearedTokens };
  }
  if (clearedTools > 0 || clearedTokens > 0) {
    getAiTransportHost().logInfo(
      "anthropic",
      `server-side context edit: cumulative cleared ${clearedTools} tool results (${clearedTokens} input tokens)`,
    );
  }
}

/** @deprecated Anthropic-family provider payload helper; do not use from third-party plugins. */
export function applyAnthropicPayloadPolicyToParams(
  payloadObj: Record<string, unknown>,
  policy: AnthropicPayloadPolicy,
  cacheBreakpointOptOutMessageIndexes: ReadonlySet<number>,
): void {
  if (
    policy.allowsServiceTier &&
    policy.serviceTier !== undefined &&
    payloadObj.service_tier === undefined
  ) {
    payloadObj.service_tier = policy.serviceTier;
  }

  normalizeAnthropicSystemBlocks(payloadObj.system, policy.cacheControl);

  applyAnthropicContextManagementEdits(payloadObj, policy);

  applyAnthropicRequestCacheControl(
    payloadObj,
    policy.cacheControl,
    false,
    cacheBreakpointOptOutMessageIndexes,
  );
}

/** @deprecated Anthropic-family provider payload helper; do not use from third-party plugins. */
export function applyAnthropicEphemeralCacheControlMarkers(
  payloadObj: Record<string, unknown>,
  cacheControl: AnthropicEphemeralCacheControl | null = { type: "ephemeral" },
): void {
  const messages = payloadObj.messages;
  if (!Array.isArray(messages)) {
    return;
  }

  for (const message of messages as Array<{ role?: string; content?: unknown }>) {
    if (message.role === "system" || message.role === "developer") {
      if (!cacheControl) {
        continue;
      }
      if (typeof message.content === "string") {
        message.content = [{ type: "text", text: message.content, cache_control: cacheControl }];
        continue;
      }
      if (Array.isArray(message.content) && message.content.length > 0) {
        const last = message.content[message.content.length - 1];
        if (last && typeof last === "object") {
          const record = last as Record<string, unknown>;
          if (record.type !== "thinking" && record.type !== "redacted_thinking") {
            record.cache_control = cacheControl;
          }
        }
      }
      continue;
    }

    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || typeof block !== "object") {
          continue;
        }
        const record = block as Record<string, unknown>;
        if (record.type === "thinking" || record.type === "redacted_thinking") {
          delete record.cache_control;
        }
      }
    }
  }
}
