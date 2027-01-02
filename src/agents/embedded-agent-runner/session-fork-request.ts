import { isStringObject } from "node:util/types";
import {
  isMessagesWebSearchTool,
  isToolChoiceCacheNeutral,
  promptCachePrewarmRefusal,
} from "@openclaw/ai/internal/shared";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { Model } from "../../llm/types.js";
import { normalizeReservedToolNames } from "../agent-bundle-mcp-names.js";
import { gateAgentToolExecution } from "../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agent-tool-metadata.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  fingerprintAuthProfileCredential,
  fingerprintResolvedProviderAuth,
} from "../execution-auth-binding.js";
import type { ModelRef } from "../model-ref-shared.js";
import { supportsModelTools } from "../model-tool-support.js";
import type { ServedAccount } from "../prompt-cache-keep-warm-candidates.js";
import type { AnyAgentTool } from "../tools/common.js";
import { isCurrentEmbeddedRunAttachment } from "./run-state.js";
import { resolveActiveEmbeddedRunBySessionFile } from "./runs.js";
import { isRawJson, replayData } from "./session-fork-data.js";
import {
  indexSessionTools,
  isLegacyNodeTool,
  isUnverifiedMcpName,
  sameToolParameters,
  sessionToolMcpIdentity,
  type SessionToolDefinition,
} from "./session-tool-definition.js";

const TOOL_CALL_ID_KEYS = new Set(["id", "call_id", "tool_use_id", "tool_call_id"]);
const TOOL_CHOICE_NONE = new Map<Model["api"], "object" | "string">([
  ["anthropic-messages", "object"],
  ["openai-responses", "string"],
  ["openai-chatgpt-responses", "string"],
  ["openai-completions", "string"],
]);
const OUTPUT_LIMIT_KEYS = ["max_tokens", "max_output_tokens", "max_completion_tokens"] as const;

const serializeItem = (
  item: unknown,
  id: (value: string) => unknown,
  textBlocks = false,
  compareValue?: (value: unknown) => unknown,
) =>
  JSON.stringify(item, (key, value: unknown) => {
    if (key === "cache_control") {
      return undefined;
    }
    if (typeof value === "string" && TOOL_CALL_ID_KEYS.has(key)) {
      return id(value);
    }
    if (textBlocks && key === "content" && typeof value === "string") {
      return [{ type: "text", text: value }];
    }
    return compareValue ? compareValue(value) : value;
  });

function compareItems(items: unknown[], compareValue: (value: unknown) => unknown) {
  const ids = new Map<string, number>();
  const id = (value: string) => {
    const index = ids.get(value);
    if (index !== undefined) {
      return index;
    }
    ids.set(value, ids.size);
    return ids.size - 1;
  };
  const keys = items.map((item) => serializeItem(item, id, true, compareValue));
  return { ids: [...ids.keys()], keys };
}

function replayPreparedRequest(
  payload: Record<string, unknown>,
  prepared: Record<string, unknown>,
): void {
  const key = ["input", "messages", "contents"].find((name) => Array.isArray(payload[name]));
  if (!key) {
    return;
  }
  const ownItems = payload[key];
  const sentItems = prepared[key];
  if (
    !Array.isArray(ownItems) ||
    !Array.isArray(sentItems) ||
    prepared.previous_response_id != null
  ) {
    return;
  }
  const largeStrings = new Map<string, string>();
  const compareText = (value: string) => {
    if (value.length < 256) {
      return value.startsWith("\0") ? "\0" + value : value;
    }
    let token = largeStrings.get(value);
    if (token === undefined) {
      token = "\0" + largeStrings.size;
      largeStrings.set(value, token);
    }
    return token;
  };
  const compareValue = (value: unknown) => {
    if (typeof value === "string" || isStringObject(value)) {
      return compareText(String(value));
    }
    if (
      isRawJson?.(value) &&
      isRecord(value) &&
      typeof value.rawJSON === "string" &&
      value.rawJSON.startsWith('"')
    ) {
      const decoded: unknown = JSON.parse(value.rawJSON);
      return typeof decoded === "string" && JSON.stringify(decoded) === value.rawJSON
        ? compareText(decoded)
        : "\0raw" + value.rawJSON;
    }
    return value;
  };
  const parent = compareItems(sentItems, compareValue);
  const own = compareItems(ownItems, compareValue);
  const unmatched = new Map<string, number>();
  for (const item of parent.keys) {
    unmatched.set(item, (unmatched.get(item) ?? 0) + 1);
  }
  const suffix = ownItems.filter((_, index) => {
    const count = unmatched.get(own.keys[index]!);
    if (count) {
      unmatched.set(own.keys[index]!, count - 1);
    }
    return !count;
  });
  if ([...unmatched.values()].some(Boolean)) {
    return;
  }
  const spelling = new Map(parent.ids.map((id, index) => [own.ids[index], id]));
  sendPreparedItems(
    payload,
    { prepared, key, sentItems },
    suffix.map((item) => serializeItem(item, (value) => spelling.get(value) ?? value)),
  );
}

function sendPreparedItems(
  payload: Record<string, unknown>,
  sent: { prepared: Record<string, unknown>; key: string; sentItems: unknown[] },
  suffix: string[],
): void {
  const { prepared, key, sentItems } = sent;
  const replay = replayData({ ...prepared, [key]: [] }, payload);
  for (const name of Object.keys(payload)) {
    delete payload[name];
  }
  Object.assign(payload, replay, {
    [key]: [
      ...sentItems.map((item) => replayData(item, undefined)),
      ...suffix.map((item) => JSON.parse(item)),
    ],
  });
}

function isClientTool(tool: unknown): boolean {
  if (!isRecord(tool)) {
    return false;
  }
  if (tool.type === undefined) {
    return (
      "input_schema" in tool || Object.keys(tool).every((key) => key === "functionDeclarations")
    );
  }
  return tool.type === "function" || tool.type === "custom";
}

const requestTools = (payload: Record<string, unknown>) =>
  [payload.tools, isRecord(payload.config) && payload.config.tools].flatMap((list) =>
    Array.isArray(list) ? list : [],
  );

function requestToolNames(payload: Record<string, unknown>): Set<unknown> {
  return new Set(
    requestTools(payload).flatMap((tool) =>
      !isRecord(tool)
        ? []
        : Array.isArray(tool.functionDeclarations)
          ? tool.functionDeclarations.map((entry) => isRecord(entry) && entry.name)
          : [isRecord(tool.function) ? tool.function.name : tool.name],
    ),
  );
}

type ForkModelTarget = { id: string; api?: string; baseUrl?: string | null };

export type SessionForkPin = {
  target?: ForkModelTarget;
  modelToolsEnabled?: boolean;
  sharedAudience?: boolean;
  prefix: string;
  tools: SessionToolDefinition[];
  unresolvedToolNames?: string[];
  reservedNodeNames?: string[];
  personalProfile?: string;
  sessionId?: string;
};

export type SessionForkRequest = {
  modelRef?: ModelRef;
  cliHistorySource?: Pick<InternalSessionEntry, "sessionId" | "cliHistoryBoundary">;
  preparedRequest?: Record<string, unknown>;
  preparedRequestApi?: Model["api"];
  preparedModelToolsEnabled?: boolean;
  liveTarget?: ForkModelTarget;
  livePromptCacheKey?: string;
  pin?: SessionForkPin;
  sharedAudience?: true;
  ownOutputLimit: boolean;
  onContextLimit?: (recentContextWindow?: number) => void;
  recentHistory?: true;
  cachePrewarm?: true;
  sourceTarget?: SessionTranscriptTargetBinding;
  cachedReply?: true;
  onlyAccount?: ServedAccount;
  /** Appended to the refusal a fork model reads when it calls a tool outside its allowlist. */
  toolRefusalNote?: string;
  /** Allowed tools the fork may run but the parent request need not list for replay. */
  optionalTools?: readonly string[];
};

export function readAttemptAccount(attempt: {
  runtimePlan?: { auth: { forwardedAuthProfileId?: string } };
  resolvedApiKey?: string;
  exchangedKeyHash?: string;
  authProfileStore?: Pick<AuthProfileStore, "profiles">;
}): ServedAccount {
  const authProfileId = attempt.runtimePlan?.auth.forwardedAuthProfileId;
  if (authProfileId) {
    const credential = attempt.authProfileStore?.profiles[authProfileId];
    const keyHash =
      credential &&
      fingerprintAuthProfileCredential({
        profileId: authProfileId,
        credential:
          credential.type === "oauth"
            ? credential
            : { ...credential, email: undefined, displayName: undefined },
      });
    return { authProfileId, ...(keyHash ? { keyHash } : {}) };
  }
  const keyHash =
    attempt.exchangedKeyHash ??
    fingerprintResolvedProviderAuth({
      apiKey: attempt.resolvedApiKey,
      mode: "api-key",
      source: "attempt",
    });
  return keyHash ? { keyHash } : {};
}

/** Invalidate saved instructions and wire replay together before the fork builds its tools. */
export function selectCompatibleSessionFork(
  fork: SessionForkRequest,
  model: Partial<ForkModelTarget> & { wireModelId?: string; compat?: unknown },
): SessionForkRequest {
  const enabled = supportsModelTools(model);
  // Both a settled checkpoint and a live request may predate retargeting
  // of the same alias. Neither can supply instructions for a different model.
  const changed = (target?: ForkModelTarget) =>
    target !== undefined &&
    (target.id !== (model.wireModelId ?? model.id) ||
      (target.api !== undefined && target.api !== model.api) ||
      (target.baseUrl !== undefined && target.baseUrl !== (model.baseUrl ?? null)));
  const modelChanged = changed(fork.pin?.target) || changed(fork.liveTarget);
  const incompatible =
    modelChanged ||
    (fork.pin?.modelToolsEnabled !== undefined && fork.pin.modelToolsEnabled !== enabled) ||
    (fork.preparedModelToolsEnabled !== undefined && fork.preparedModelToolsEnabled !== enabled) ||
    (!enabled &&
      (fork.pin?.tools.length ||
        (fork.preparedRequest && requestTools(fork.preparedRequest).length)));
  if (!incompatible) {
    return fork;
  }
  if (fork.cachePrewarm) {
    // This stops locally. The keep-warm loop must not back off other sessions on the provider.
    throw promptCachePrewarmRefusal(
      modelChanged ? "a changed model route" : "changed tool support",
    );
  }
  if (fork.cachedReply) {
    throw new Error(
      `${modelChanged ? "Session model changed" : "Model tool support changed"}. Start a regular turn before reusing this session's cached prompt.`,
    );
  }
  const {
    pin: _pin,
    preparedRequest: _prepared,
    preparedRequestApi: _preparedApi,
    preparedModelToolsEnabled: _enabled,
    liveTarget: _target,
    livePromptCacheKey: _cacheKey,
    ...current
  } = fork;
  return current;
}

export function listSessionForkTools(
  pin: SessionForkPin,
  builtTools: AnyAgentTool[],
  {
    cachePrewarm,
    cachedReply,
    toolRefusalNote,
  }: Pick<SessionForkRequest, "cachePrewarm" | "cachedReply" | "toolRefusalNote"> = {},
): AnyAgentTool[] {
  const tools = cachePrewarm || cachedReply ? [] : builtTools;
  const built = indexSessionTools(tools);
  const unresolved = pin.unresolvedToolNames && normalizeReservedToolNames(pin.unresolvedToolNames);
  const nodeNames = pin.reservedNodeNames && normalizeReservedToolNames(pin.reservedNodeNames);
  const pinned = new Set(
    pin.tools.flatMap(({ name, mcpIdentity }) => [
      name.toLowerCase(),
      mcpIdentity ?? name.toLowerCase(),
    ]),
  );
  return [
    ...pin.tools.map((definition) => {
      const { name, description, parameters, mcpIdentity } = definition;
      const tool = built.get(mcpIdentity ?? name);
      if (
        !tool ||
        isLegacyNodeTool(definition) ||
        isUnverifiedMcpName(name, mcpIdentity) ||
        (mcpIdentity ?? null) !== sessionToolMcpIdentity(tool)
      ) {
        return gateAgentToolExecution(
          {
            name,
            description,
            parameters,
            label: name,
            execute: async () => ({ content: [], details: {} }),
          },
          [
            `${name} is not available in this background run. Do not retry ${name}.`,
            ...(toolRefusalNote ? [toolRefusalNote] : []),
          ].join(" "),
        );
      }
      return !unresolved?.has(name.toLowerCase()) && sameToolParameters(parameters, tool.parameters)
        ? copyAgentToolMetadata(tool, {
            ...tool,
            name,
            description,
            parameters,
          })
        : tool.name === name
          ? tool
          : copyAgentToolMetadata(tool, { ...tool, name });
    }),
    ...tools.filter((tool) => {
      const name = tool.name.toLowerCase();
      if (pinned.has(name)) {
        return false;
      }
      const identity = sessionToolMcpIdentity(tool);
      return identity === null
        ? !unresolved?.has(name) || (!isUnverifiedMcpName(tool.name) && !nodeNames?.has(name))
        : !pinned.has(identity) && !unresolved?.has(name);
    }),
  ];
}

export function applySessionForkRequest(
  payload: Record<string, unknown>,
  fork: SessionForkRequest,
  run: {
    api: Model["api"];
    allowedTools: readonly string[];
    nativeWebSearchAllowedByToolPolicy?: boolean;
  },
): void {
  const { api, allowedTools } = run;
  const prepared = fork.preparedRequest;
  const changedTarget =
    prepared !== undefined &&
    ((payload.model !== undefined && prepared.model !== payload.model) ||
      (fork.preparedRequestApi !== undefined && fork.preparedRequestApi !== api));
  if (changedTarget && fork.cachePrewarm) {
    throw promptCachePrewarmRefusal("a changed model route");
  }
  if (changedTarget && fork.cachedReply) {
    throw new Error(
      "Session model changed. Start a regular turn before reusing this session's cached prompt.",
    );
  }
  const toolFree = allowedTools.length === 0;
  const listed = prepared && !toolFree ? requestToolNames(prepared) : undefined;
  const optional = new Set(fork.optionalTools);
  const required = allowedTools.filter((name) => !optional.has(name));
  const freshTools = Array.isArray(payload.tools) ? payload.tools : [];
  const freshSearch = freshTools.filter(isMessagesWebSearchTool);
  const admittedSearch = run.nativeWebSearchAllowedByToolPolicy === true ? freshSearch : [];
  if (freshSearch.length && !admittedSearch.length) {
    const allowed = freshTools.filter((tool) => !isMessagesWebSearchTool(tool));
    if (allowed.length) {
      payload.tools = allowed;
    } else {
      delete payload.tools;
      delete payload.tool_choice;
    }
    if (isRecord(payload.tool_choice) && payload.tool_choice.name === "web_search") {
      delete payload.tool_choice;
    }
  }
  if (
    prepared &&
    !changedTarget &&
    sameToolParameters(requestTools(prepared).filter(isMessagesWebSearchTool), admittedSearch) &&
    (toolFree || required.every((name) => listed?.has(name)))
  ) {
    const own = OUTPUT_LIMIT_KEYS.map((key) => [key, payload[key]] as const);
    replayPreparedRequest(payload, prepared);
    if (fork.ownOutputLimit) {
      for (const [key, value] of own) {
        if (value === undefined) {
          delete payload[key];
        } else {
          payload[key] = value;
        }
      }
    }
  }
  if (!toolFree || fork.cachePrewarm) {
    return;
  }
  const shape = TOOL_CHOICE_NONE.get(api);
  if (!shape) {
    if (!requestTools(payload).every(isClientTool)) {
      throw new Error(
        `Session forks cannot disable provider-hosted tools on provider API ${api}. Remove hosted tools from this model's requests to fork it.`,
      );
    }
  } else if (Array.isArray(payload.tools) && payload.tools.length > 0) {
    payload.tool_choice = shape === "object" ? { type: "none" } : "none";
  } else {
    delete payload.tool_choice;
  }
}

export function applySettledTurnRequest(
  payload: Record<string, unknown>,
  prepared: Record<string, unknown>,
  api: Model["api"],
): void {
  const key = ["input", "messages"].find((name) => Array.isArray(payload[name]));
  const ownItems = key ? payload[key] : undefined;
  const sentItems = key ? prepared[key] : undefined;
  const shape = isToolChoiceCacheNeutral(api) ? TOOL_CHOICE_NONE.get(api) : undefined;
  if (
    !shape ||
    !key ||
    !Array.isArray(ownItems) ||
    !Array.isArray(sentItems) ||
    sentItems.length === 0 ||
    prepared.previous_response_id != null ||
    (payload.model !== undefined && prepared.model !== payload.model)
  ) {
    return;
  }
  const keep = (value: string) => value;
  const last = serializeItem(sentItems.at(-1), keep, true);
  const anchor = ownItems.findLastIndex((item) => serializeItem(item, keep, true) === last);
  if (anchor < 0) {
    return;
  }
  const changedSearchHistory =
    api === "anthropic-messages" &&
    sentItems.some(
      (item, index) =>
        isRecord(item) &&
        item.role === "assistant" &&
        Array.isArray(item.content) &&
        item.content.some((block) => isRecord(block) && block.type === "web_search_tool_result") &&
        serializeItem(item, keep, true) !== serializeItem(ownItems[index], keep, true),
    );
  if (!changedSearchHistory) {
    sendPreparedItems(
      payload,
      { prepared, key, sentItems },
      ownItems.slice(anchor + 1).map((item) => serializeItem(item, keep)),
    );
  }
  if (Array.isArray(payload.tools) && payload.tools.length > 0) {
    payload.tool_choice = shape === "object" ? { type: "none" } : "none";
  }
}

export function readLiveSessionForkRequest(params: {
  sessionKey: string;
  model: { provider: string; model: string };
}):
  | Pick<
      SessionForkRequest,
      | "liveTarget"
      | "livePromptCacheKey"
      | "preparedRequest"
      | "preparedRequestApi"
      | "preparedModelToolsEnabled"
    >
  | undefined {
  const attachment = resolveActiveEmbeddedRunBySessionFile(params.sessionKey);
  const live =
    attachment && isCurrentEmbeddedRunAttachment(attachment)
      ? attachment.handle.readSessionForkContext?.()
      : undefined;
  if (
    !live ||
    live.model.provider !== params.model.provider ||
    live.modelId !== params.model.model
  ) {
    return undefined;
  }
  const prepared = live.preparedRequest;
  return {
    // The key can already exist before the first request body. Admit both against the wire ID.
    liveTarget: {
      id: live.model.wireModelId ?? live.model.id,
      api: live.model.api,
      baseUrl: live.model.baseUrl ?? null,
    },
    livePromptCacheKey: live.promptCacheKey,
    ...(prepared &&
    prepared.model.provider === live.model.provider &&
    (prepared.model.wireModelId ?? prepared.model.id) === (live.model.wireModelId ?? live.model.id)
      ? {
          preparedRequest: prepared.body,
          preparedRequestApi: prepared.model.api,
          preparedModelToolsEnabled: supportsModelTools(prepared.model),
        }
      : {}),
  };
}
