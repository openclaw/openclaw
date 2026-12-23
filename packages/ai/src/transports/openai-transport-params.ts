import type { CacheRetention, Context, Model, ModelRequestHeaders } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { getAiTransportHost } from "../host.js";
import type { CodeModeToolSurfaceObservation } from "../provider-options.js";
import {
  ANTHROPIC_CLIENT_FETCH_NAME,
  ANTHROPIC_HOSTED_FETCH_TYPE,
} from "../providers/anthropic-hosted-fetch.js";
import {
  clampOpenAIPromptCacheKey,
  resolveOpenAIPromptCacheLifetimeMs,
} from "../providers/openai-prompt-cache.js";
import { resolveModelRequestTimeoutMs } from "./host-policy.js";
import {
  resolveOpenAICompletionsCompat,
  usesNativeOpenAICodexResponsesBackend,
} from "./openai-completions-compat.js";
import { resolveOpenAIReasoningEffortMap } from "./openai-reasoning-compat.js";
import { OPENAI_RESPONSES_APIS } from "./openai-responses-contracts.js";
import type { OpenAIModeModel } from "./openai-transport-shared.js";
import { resolveOpencodeSessionHeaders } from "./session-affinity.js";
import { isCodeModeModelVisibleToolName } from "./transport-utils.js";

const OPENAI_COMPLETIONS_APIS: ReadonlySet<string> = new Set([
  "openai-completions",
  "openclaw-openai-completions-transport",
]);

function readToolPayloadField(record: Record<string, unknown>, field: string): unknown {
  try {
    return Object.hasOwn(record, field) ? record[field] : undefined;
  } catch {
    return undefined;
  }
}

export function readCodeModePayloadToolName(tool: unknown): string | undefined {
  if (!isRecord(tool)) {
    return undefined;
  }
  const name = readToolPayloadField(tool, "name");
  if (typeof name === "string") {
    return name;
  }
  const fn = readToolPayloadField(tool, "function");
  if (!isRecord(fn)) {
    return undefined;
  }
  const fnName = readToolPayloadField(fn, "name");
  return typeof fnName === "string" ? fnName : undefined;
}

function readCodeModePayloadToolIdentity(
  tool: unknown,
  visibleToolNames: ReadonlySet<string>,
  allowedHostedToolTypes?: ReadonlySet<string>,
): string | false | undefined {
  if (!isRecord(tool)) {
    return undefined;
  }
  const type = readToolPayloadField(tool, "type");
  const anthropicHostedName =
    type === "web_search_20250305"
      ? "web_search"
      : type === ANTHROPIC_HOSTED_FETCH_TYPE
        ? "web_fetch"
        : undefined;
  const allowedHosted = typeof type === "string" && allowedHostedToolTypes?.has(type);
  if (
    typeof type === "string" &&
    type.startsWith("web_fetch_") &&
    (type !== ANTHROPIC_HOSTED_FETCH_TYPE || !visibleToolNames.has("web_fetch"))
  ) {
    return false;
  }
  if (anthropicHostedName && !allowedHosted) {
    return false;
  }
  if (allowedHosted) {
    try {
      const invalidDescriptor = anthropicHostedName
        ? readToolPayloadField(tool, "name") !== anthropicHostedName ||
          Object.hasOwn(tool, "input_schema")
        : Object.hasOwn(tool, "name");
      if (
        invalidDescriptor ||
        Object.hasOwn(tool, "function") ||
        Object.hasOwn(tool, "functionDeclarations") ||
        Object.hasOwn(tool, "function_declarations")
      ) {
        return false;
      }
    } catch {
      return false;
    }
    return `hosted:${type}`;
  }
  const name = readCodeModePayloadToolName(tool);
  if (allowedHostedToolTypes?.has(ANTHROPIC_HOSTED_FETCH_TYPE)) {
    if (name === "web_fetch") {
      return false;
    }
    if (name === ANTHROPIC_CLIENT_FETCH_NAME) {
      return type === undefined &&
        isRecord(readToolPayloadField(tool, "input_schema")) &&
        visibleToolNames.has("web_fetch")
        ? "client:web_fetch"
        : false;
    }
  }
  return typeof name === "string" && isCodeModeModelVisibleToolName(name, visibleToolNames)
    ? `client:${name}`
    : undefined;
}

function readCodeModePayloadToolIdentities(payload: unknown): string[] {
  if (!isRecord(payload)) {
    return [];
  }
  const tools = readToolPayloadField(payload, "tools");
  if (!Array.isArray(tools)) {
    return [];
  }
  return tools.flatMap((tool) => {
    if (!isRecord(tool)) {
      return [];
    }
    const identities: string[] = [];
    const name = readCodeModePayloadToolName(tool);
    if (name) {
      identities.push(`client:${name}`);
    }
    for (const key of ["functionDeclarations", "function_declarations"] as const) {
      const declarations = readToolPayloadField(tool, key);
      if (!Array.isArray(declarations)) {
        continue;
      }
      for (const declaration of declarations) {
        const declarationName = readCodeModePayloadToolName(declaration);
        if (declarationName) {
          identities.push(`client:${declarationName}`);
        }
      }
    }
    const type = readToolPayloadField(tool, "type");
    if (typeof type === "string" && type !== "function") {
      identities.push(`hosted:${type}`);
    }
    return identities;
  });
}

export function filterCodeModePayloadTools(
  payload: unknown,
  visibleToolNames: ReadonlySet<string>,
  allowedHostedToolTypes?: ReadonlySet<string>,
  observer?: (observation: CodeModeToolSurfaceObservation) => void,
): void {
  if (!isRecord(payload)) {
    return;
  }
  const tools = readToolPayloadField(payload, "tools");
  if (!Array.isArray(tools)) {
    return;
  }
  const beforeToolIdentities = observer ? readCodeModePayloadToolIdentities(payload) : undefined;
  payload.tools = tools.flatMap((tool) => {
    const identity = readCodeModePayloadToolIdentity(
      tool,
      visibleToolNames,
      allowedHostedToolTypes,
    );
    if (identity) {
      return [tool];
    }
    if (identity === false) {
      return [];
    }
    if (!isRecord(tool)) {
      return [];
    }
    const filteredGroups: Record<string, unknown> = {};
    for (const key of ["functionDeclarations", "function_declarations"] as const) {
      const declarations = readToolPayloadField(tool, key);
      if (!Array.isArray(declarations)) {
        continue;
      }
      const filtered = declarations.filter((declaration) => {
        const declarationName = readCodeModePayloadToolName(declaration);
        return (
          typeof declarationName === "string" &&
          isCodeModeModelVisibleToolName(declarationName, visibleToolNames)
        );
      });
      if (filtered.length > 0) {
        filteredGroups[key] = filtered;
      }
    }
    return Object.keys(filteredGroups).length > 0 ? [filteredGroups] : [];
  });
  if (beforeToolIdentities) {
    observer?.({
      beforeToolIdentities,
      afterToolIdentities: readCodeModePayloadToolIdentities(payload),
    });
  }
}

export function resolveCodeModeResponsesVisibleToolNames(
  context: Pick<Context, "tools">,
): ReadonlySet<string> {
  return new Set(
    (context.tools ?? [])
      .map(readCodeModePayloadToolName)
      .filter((name): name is string => typeof name === "string"),
  );
}

export function enforceCodeModeResponsesToolSurface(
  payload: unknown,
  visibleToolNames: ReadonlySet<string>,
  allowedHostedToolTypes?: ReadonlySet<string>,
  observer?: (observation: CodeModeToolSurfaceObservation) => void,
): void {
  if (!isRecord(payload)) {
    return;
  }
  const tools = readToolPayloadField(payload, "tools");
  if (!Array.isArray(tools)) {
    return;
  }
  const beforeToolIdentities = observer ? readCodeModePayloadToolIdentities(payload) : undefined;
  payload.tools = tools.filter((tool) =>
    Boolean(readCodeModePayloadToolIdentity(tool, visibleToolNames, allowedHostedToolTypes)),
  );
  if (beforeToolIdentities) {
    observer?.({
      beforeToolIdentities,
      afterToolIdentities: readCodeModePayloadToolIdentities(payload),
    });
  }
}

export function assertCodeModeResponsesToolSurface(
  payload: unknown,
  visibleToolNames: ReadonlySet<string>,
  allowedHostedToolTypes?: ReadonlySet<string>,
): void {
  const tools = isRecord(payload) ? readToolPayloadField(payload, "tools") : undefined;
  if (!Array.isArray(tools)) {
    throw new Error("Code mode payload tool surface violation: expected exec,wait; got no tools");
  }
  const identities = tools.map((tool) =>
    readCodeModePayloadToolIdentity(tool, visibleToolNames, allowedHostedToolTypes),
  );
  const names = identities
    .flatMap((identity) =>
      typeof identity === "string" && identity.startsWith("client:")
        ? [identity.slice("client:".length)]
        : [],
    )
    .toSorted((left, right) => left.localeCompare(right));
  if (
    names.length >= 2 &&
    identities.every((identity): identity is string => typeof identity === "string") &&
    new Set(identities).size === identities.length &&
    names.includes("exec") &&
    names.includes("wait")
  ) {
    return;
  }
  throw new Error(
    `Code mode payload tool surface violation: expected exec,wait plus direct-only tools; got ${
      names.length > 0 ? names.join(",") : "none"
    }`,
  );
}

export function buildOpenAIClientHeaders(
  model: Model,
  context: Context,
  optionHeaders?: ModelRequestHeaders,
  turnHeaders?: ModelRequestHeaders,
  sessionId?: string,
  cacheRetention?: CacheRetention,
): ModelRequestHeaders {
  const providerHeaders = { ...model.headers };
  if (model.provider === "github-copilot") {
    Object.assign(
      providerHeaders,
      getAiTransportHost().buildCopilotDynamicHeaders(context.messages),
    );
  }
  if (OPENAI_COMPLETIONS_APIS.has(model.api) && sessionId && cacheRetention !== "none") {
    const { sessionAffinity } = resolveOpenAICompletionsCompat(model);
    if (sessionAffinity !== "none") {
      const affinityValue = clampOpenAIPromptCacheKey(sessionId) ?? sessionId;
      const affinityHeaders =
        sessionAffinity === "openrouter"
          ? ["x-session-id"]
          : ["session_id", "x-client-request-id", "x-session-affinity"];
      const configuredHeaders = new Set(
        Object.keys(providerHeaders).map((key) => key.toLowerCase()),
      );
      for (const name of affinityHeaders) {
        if (!configuredHeaders.has(name)) {
          providerHeaders[name] = affinityValue;
        }
      }
    }
  }
  const callerHeaders = { ...optionHeaders, ...turnHeaders };
  const headers = getAiTransportHost().resolveProviderRequestHeaders({
    provider: model.provider,
    api: model.api,
    baseUrl: model.baseUrl,
    providerHeaders,
    callerHeaders: Object.keys(callerHeaders).length > 0 ? callerHeaders : undefined,
    precedence: "caller-wins",
    model,
  });
  const resolvedHeaders = headers ?? {};
  const configuredSessionHeaderPolicy =
    OPENAI_RESPONSES_APIS.has(model.api) && model.compat && "sendSessionIdHeader" in model.compat
      ? model.compat?.sendSessionIdHeader
      : undefined;
  const sendSessionIdHeader =
    configuredSessionHeaderPolicy ?? usesNativeOpenAICodexResponsesBackend(model);
  if (
    sessionId &&
    cacheRetention !== "none" &&
    sendSessionIdHeader &&
    !Object.keys(resolvedHeaders).some(
      (key) => normalizeLowercaseStringOrEmpty(key) === "session_id",
    )
  ) {
    resolvedHeaders.session_id = clampOpenAIPromptCacheKey(sessionId) ?? sessionId;
  }
  return (
    resolveOpencodeSessionHeaders(model, { sessionId, headers: resolvedHeaders }) ?? resolvedHeaders
  );
}

export function buildOpenAISdkClientOptions(model: Model): { timeout?: number; maxRetries: 0 } {
  const timeout = resolveModelRequestTimeoutMs(model);
  return { ...(timeout === undefined ? {} : { timeout }), maxRetries: 0 };
}

export function buildOpenAISdkRequestOptions(
  model: Model,
  signal?: AbortSignal,
  options?: { stream?: boolean; timeoutMs?: number },
):
  | {
      signal?: AbortSignal;
      timeout?: number;
      maxRetries: 0;
      headers?: Record<string, string>;
    }
  | undefined {
  const timeout = resolveModelRequestTimeoutMs(model, options?.timeoutMs);
  const headers =
    options?.stream === true && usesNativeOpenAICodexResponsesBackend(model)
      ? { Accept: "text/event-stream" }
      : undefined;
  if (timeout === undefined && !signal && !headers) {
    return undefined;
  }
  return {
    ...(headers ? { headers } : {}),
    ...(signal ? { signal } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    maxRetries: 0,
  };
}

export function getCompat(model: OpenAIModeModel) {
  const resolved = resolveOpenAICompletionsCompat(model as Model<"openai-completions">);
  const compat = model.compat ?? {};
  return {
    ...resolved,
    reasoningEffortMap: resolveOpenAIReasoningEffortMap(model, {}),
    openRouterRouting: (resolved.openRouterRouting as Record<string, unknown> | undefined) ?? {},
    requiresStringContent: compat.requiresStringContent ?? false,
    strictMessageKeys: compat.strictMessageKeys === true,
  };
}

export function resolveOpenAIResponsesPromptCacheLifetimeMs(
  model: OpenAIModeModel,
  cacheRetention: CacheRetention,
  promptCacheTtl?: "30m" | "12h",
): number | undefined {
  return resolveOpenAIPromptCacheLifetimeMs(
    model,
    cacheRetention,
    getCompat(model),
    promptCacheTtl,
  );
}
