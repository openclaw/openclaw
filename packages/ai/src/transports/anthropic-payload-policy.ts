import type { BetaContextManagementConfig } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { TextBlockParam } from "@anthropic-ai/sdk/resources/messages.js";
import {
  supportsClaudeInHistorySystemMessages,
  supportsClaudeServerCompaction,
  type Model,
  type PreparedSystemPrompt,
} from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { getAiTransportHost } from "../host.js";
import type { AnthropicContextManagementOptions } from "../provider-options.js";
import { isAnthropicOAuthApiKey } from "../providers/anthropic-auth-headers.js";
import {
  ANTHROPIC_CLAUDE_CODE_VERSION,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
  usesClaudeFable5MessagesContract,
} from "../providers/anthropic-model-contract.js";
import {
  ANTHROPIC_SERVER_SIDE_FALLBACK_BETA,
  ANTHROPIC_SERVER_SIDE_FALLBACKS,
} from "../providers/anthropic-server-fallback.js";
import { resolveCacheRetention } from "../providers/cache-retention.js";
import { resolveCompactionThreshold } from "../utils/compaction-threshold.js";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.js";
import {
  splitSystemPromptCacheBoundaryForWire,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY,
  splitSystemPromptRelocatableBoundary,
  stripSystemPromptCacheBoundary,
  stripSystemPromptRelocatableBoundary,
} from "../utils/system-prompt-cache-boundary.js";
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
  enableServerCompaction?: boolean;
  extraParams?: Record<string, unknown>;
  provider?: string;
  serviceTier?: AnthropicServiceTier;
};

const ANTHROPIC_CACHE_CONTROL_LIMIT = 4;
const ANTHROPIC_COMPACT_THRESHOLD_MIN = 50_000;
// `instructions` replaces Anthropic's default summarizer prompt. The default can
// call a tool instead of summarizing, which returns a compaction block with null content.
const ANTHROPIC_COMPACTION_INSTRUCTIONS =
  "Summarize the transcript inside <summary></summary> tags. Include the current state, " +
  "decisions, and next steps needed to continue the task in the next context window. " +
  "Do not call any tools while writing this summary; respond with text only.";

/** @deprecated Anthropic-family provider payload helper; do not use from third-party plugins. */
type AnthropicPayloadPolicy = ReturnType<typeof resolveAnthropicPayloadPolicy>;

/** Resolve the Anthropic input-token trigger, including the API's minimum. */
function resolveAnthropicCompactThreshold(
  model: { contextTokens?: unknown; contextWindow?: unknown },
  configured: unknown,
): number {
  const configuredThreshold = parsePositiveInteger(configured);
  if (configuredThreshold !== undefined) {
    return Math.max(ANTHROPIC_COMPACT_THRESHOLD_MIN, configuredThreshold);
  }
  const contextTokens = parsePositiveInteger(model.contextTokens);
  const contextWindow = parsePositiveInteger(model.contextWindow);
  // A configured input cap is the budget client compaction honors; trigger inside it.
  const effectiveBudget =
    contextTokens && contextWindow
      ? Math.min(contextTokens, contextWindow)
      : (contextTokens ?? contextWindow ?? 0);
  return resolveCompactionThreshold({
    contextWindowTokens: effectiveBudget,
    reserveTokensFloor: 0,
    minimumThresholdTokens: ANTHROPIC_COMPACT_THRESHOLD_MIN,
  });
}

/** Resolve the server-compaction gate and effective threshold for an Anthropic route. */
export function resolveAnthropicServerCompactionPlan(
  model: {
    id?: string;
    params?: Record<string, unknown>;
    provider?: unknown;
    api?: unknown;
    baseUrl?: string;
    contextTokens?: unknown;
    contextWindow?: unknown;
  },
  extraParams?: Record<string, unknown>,
  apiKey?: string,
): { enabled: boolean; threshold?: number } {
  const configured = extraParams?.anthropicServerCompaction;
  // Documented models default on; explicit true keeps the prior opt-in for other Claude models.
  const enabled =
    configured !== false &&
    (configured === true || supportsClaudeServerCompaction(model)) &&
    !isAnthropicOAuthApiKey(apiKey) &&
    normalizeOptionalLowercaseString(model.api) === "anthropic-messages" &&
    isDirectAnthropicModel(model);
  return {
    enabled,
    ...(enabled
      ? {
          threshold: resolveAnthropicCompactThreshold(
            model,
            extraParams?.anthropicCompactThreshold,
          ),
        }
      : {}),
  };
}

export function isDirectAnthropicModel(
  model: { provider?: unknown; baseUrl?: string },
  env: { ANTHROPIC_BASE_URL?: string } = process.env,
): boolean {
  const baseUrl = model.baseUrl?.trim() || env.ANTHROPIC_BASE_URL?.trim();
  const endpointModel = baseUrl === model.baseUrl ? model : { ...model, baseUrl };
  const endpointClass = resolveProviderEndpoint(endpointModel).endpointClass;
  return (
    normalizeOptionalLowercaseString(model.provider) === "anthropic" &&
    (endpointClass === "anthropic-public" ||
      (endpointClass === "default" &&
        (!baseUrl || URL.parse(baseUrl)?.hostname === "api.anthropic.com")))
  );
}

/** The caller selects Anthropic wire format; dispatch aliases do not change its capability. */
export function supportsNativeAnthropicSystemMessages(
  model: Pick<Model, "id" | "provider" | "baseUrl">,
  isOAuthToken: boolean,
): boolean {
  return (
    !isOAuthToken && isDirectAnthropicModel(model) && supportsClaudeInHistorySystemMessages(model)
  );
}

// Proxies reject this first-party beta; callers additionally exclude OAuth requests.
export function supportsAnthropicServerSideFallback(model: Model<"anthropic-messages">): boolean {
  return (
    (usesClaudeFable5MessagesContract(model) ||
      resolveClaudeOpus5ModelIdentity(model) !== undefined ||
      resolveClaudeSonnet55ModelIdentity(model) !== undefined) &&
    isDirectAnthropicModel(model)
  );
}

export function isAnthropicServerToolClearingEnabled(
  model: { provider?: unknown; api?: unknown; baseUrl?: string },
  apiKey?: string,
): boolean {
  const resolvedApiKey = apiKey && getAiTransportHost().resolveSecretSentinel(apiKey);
  // Only a prepared direct API-key request can take ownership away from client pruning.
  return (
    Boolean(resolvedApiKey?.trim()) &&
    !isAnthropicOAuthApiKey(resolvedApiKey) &&
    normalizeOptionalLowercaseString(model.api) === "anthropic-messages" &&
    isDirectAnthropicModel(model)
  );
}

function isLongTtlEligibleEndpoint(baseUrl: string | undefined): boolean {
  if (typeof baseUrl !== "string") {
    return false;
  }
  const hostname = URL.parse(baseUrl)?.hostname;
  if (!hostname) {
    return false;
  }
  return (
    hostname === "api.anthropic.com" ||
    hostname === "aiplatform.googleapis.com" ||
    hostname === "aiplatform.us.rep.googleapis.com" ||
    hostname === "aiplatform.eu.rep.googleapis.com" ||
    hostname.endsWith("-aiplatform.googleapis.com")
  );
}

/** Resolve Anthropic cache-control marker retention for a request endpoint. */
export function resolveAnthropicEphemeralCacheControl(
  baseUrl: string | undefined,
  cacheRetention: AnthropicPayloadPolicyInput["cacheRetention"],
): AnthropicEphemeralCacheControl | undefined {
  const retention = resolveCacheRetention(cacheRetention);
  if (retention === "none") {
    return undefined;
  }
  // Trust explicit long-retention opt-ins for Anthropic-compatible custom providers.
  // Keep hostname gating for implicit/env-driven long retention so defaults stay conservative.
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
  const supportsLongCacheRetention =
    model.compat?.supportsLongCacheRetention ?? model.provider !== "fireworks";
  const baseUrl =
    model.baseUrl?.trim() || process.env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com";
  const cacheControl = resolveAnthropicEphemeralCacheControl(baseUrl, cacheRetention);
  return {
    cacheControl:
      cacheControl && !supportsLongCacheRetention ? { type: "ephemeral" as const } : cacheControl,
    supportsCacheControlOnTools:
      model.compat?.supportsCacheControlOnTools ?? model.provider !== "fireworks",
  };
}

// Session revisions own these projections; the four cache policies cannot evict each other.
const normalizedSystemBlocks = new WeakMap<PreparedSystemPrompt, Map<string, TextBlockParam[]>>();

// Dynamic system text that precedes the Runtime facts. Sessions of one agent usually send it
// byte-identical, but only a session's opening request can spare a checkpoint for it.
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
    // Payload hooks and OAuth identity blocks remain request-local and editable.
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
    // The stable application prompt covers the OAuth preamble too; keep slots for history.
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

/** Allocate tool and history checkpoints around the prepared stable system blocks. */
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
  // A new session otherwise rewrites the whole dynamic suffix because the Runtime facts that
  // end it name the session. Its opening request has no history to protect, so one of the two
  // history checkpoints lets the next session read that suffix instead. Later requests keep both.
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
        // Keep a prior write reachable beyond the 20-block lookback, before transient context.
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
    // This transport relocates nothing, so the relocatable marker must not
    // survive into the payload; the cache boundary stays for the breakpoint.
    record.text = stripSystemPromptRelocatableBoundary(blockText);
    const split = splitSystemPromptCacheBoundaryForWire(blockText);
    if (!split) {
      // An already split prompt keeps its shared block for the opening-request checkpoint.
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
  const serverCompactionPlan = resolveAnthropicServerCompactionPlan(input, input.extraParams);

  return {
    allowsServiceTier: capabilities.allowsAnthropicServiceTier,
    cacheControl:
      input.enableCacheControl === true
        ? resolveAnthropicEphemeralCacheControl(input.baseUrl, input.cacheRetention)
        : undefined,
    compactThreshold:
      serverCompactionPlan.threshold ??
      resolveAnthropicCompactThreshold(input, input.extraParams?.anthropicCompactThreshold),
    serviceTier: input.serviceTier,
    useServerCompaction: input.enableServerCompaction === true && serverCompactionPlan.enabled,
    ...(input.cacheTtlPruning &&
    normalizeOptionalLowercaseString(input.api) === "anthropic-messages" &&
    isDirectAnthropicModel(input)
      ? {
          toolClearing: {
            trigger: Math.max(
              50_000,
              Math.floor((parsePositiveInteger(input.contextWindow) ?? 0) * 0.3),
            ),
            clearAtLeast: Math.max(
              12_500,
              Math.floor((parsePositiveInteger(input.contextWindow) ?? 0) * 0.05),
            ),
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
  // Pruning filters apply to history too: removing a tool must not make its results clearable.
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
      keep: { type: "tool_uses", value: 3 },
      clear_at_least: { type: "input_tokens", value: policy.toolClearing.clearAtLeast },
      exclude_tools: resolveToolClearingExclusions(payload, policy.toolClearing.tools),
      clear_tool_inputs: false,
    });
  }
  // Clear cheap-to-discard tool results before asking the server to summarize the remaining context.
  if (policy.useServerCompaction) {
    edits.push({
      type: "compact_20260112",
      trigger: { type: "input_tokens", value: policy.compactThreshold },
      instructions: ANTHROPIC_COMPACTION_INSTRUCTIONS,
    });
  }
  if (edits.length > 0) {
    payload.context_management = { edits };
  }
}

export function applyAnthropicContextManagementToRequest(
  payload: AnthropicContextManagementPayload,
  model: Model,
  options: AnthropicContextManagementOptions | undefined,
  directApiKeyBetaHeader: string | undefined,
): void {
  if (
    directApiKeyBetaHeader === undefined ||
    (!options?.cacheTtlPruning && !options?.anthropicServerCompaction)
  ) {
    return;
  }
  applyAnthropicContextManagementEdits(
    payload,
    resolveAnthropicPayloadPolicy({
      ...model,
      // This adapter owns the wire API; simple-dispatch aliases remain on the replay identity.
      api: "anthropic-messages",
      // Provider wrappers resolve the default; replay capture keys on this explicit option.
      enableServerCompaction: options?.anthropicServerCompaction === true,
      extraParams: { ...options },
      cacheTtlPruning: options?.cacheTtlPruning,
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
  // Payload-required betas must survive model and per-request header overrides.
  if (payload.fallbacks === ANTHROPIC_SERVER_SIDE_FALLBACKS) {
    betas.add(ANTHROPIC_SERVER_SIDE_FALLBACK_BETA);
  }
  if (
    Array.isArray(payload.messages) &&
    payload.messages.some(
      (message) =>
        isRecord(message) && message.role === "system" && message.clear_at === "next_user_message",
    )
  ) {
    betas.add("mid-conversation-system-clear-at-2026-08-21");
  }
  for (const edit of Array.isArray(edits) ? edits : []) {
    if (!isRecord(edit)) {
      continue;
    }
    if (edit.type === "clear_tool_uses_20250919") {
      betas.add("context-management-2025-06-27");
    } else if (edit.type === "compact_20260112") {
      betas.add("compact-2026-01-12");
    }
  }
  return [...betas].join(",");
}

export function logAnthropicContextEdits(event: unknown): void {
  if (!isRecord(event) || !isRecord(event.context_management)) {
    return;
  }
  const edits = event.context_management.applied_edits;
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
    clearedTools = Math.min(Number.MAX_SAFE_INTEGER, clearedTools + edit.cleared_tool_uses);
    clearedTokens = Math.min(Number.MAX_SAFE_INTEGER, clearedTokens + edit.cleared_input_tokens);
  }
  if (clearedTools > 0 || clearedTokens > 0) {
    getAiTransportHost().logInfo(
      "anthropic",
      `server-side context edit: cleared ${clearedTools} tool results (${clearedTokens} input tokens)`,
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
