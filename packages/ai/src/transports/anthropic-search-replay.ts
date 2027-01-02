import type {
  CitationWebSearchResultLocationParam,
  ServerToolUseBlockParam,
  TextBlockParam,
  WebSearchToolResultBlockParam,
  WebSearchResultBlockParam,
  WebSearchToolResultErrorCode,
} from "@anthropic-ai/sdk/resources/messages.js";
import type {
  AssistantHistoryMessage,
  AssistantMessage,
  Context,
  Model,
  ProviderReplayState,
} from "@openclaw/llm-core";
import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { addWebCitationLink } from "../providers/web-citation-link.js";
import { shortHash } from "../utils/hash.js";
import { resolveAnthropicMessagesUrl } from "./anthropic-endpoint.js";
import { ANTHROPIC_MESSAGES_API, resolveAnthropicWireApi } from "./anthropic-messages-api.js";
import {
  buildProviderReplayContext,
  providerReplayContextMatches,
} from "./provider-replay-context.js";

type SearchBlock = ServerToolUseBlockParam | WebSearchToolResultBlockParam;
type CitedText = TextBlockParam & { citations: CitationWebSearchResultLocationParam[] };
type Entry = { index: number; block: SearchBlock | CitedText };
const replayType = "anthropic-web-search";
const resetId = "discard-prior-search";
const compactedId = "discard-through-search";
function searchRouteKey(state: ProviderReplayState) {
  return shortHash(
    JSON.stringify([
      state.provider,
      state.api,
      state.model,
      state.resolvedModel,
      state.baseUrlHash,
      state.sessionHash,
      state.authProfileHash,
    ]),
  );
}
export function markCompactedSearchReplay<T extends AssistantHistoryMessage>(
  message: T,
  cutoffs: unknown,
): T {
  const state = message.providerReplay;
  if (state?.type !== replayType || !isRecord(cutoffs)) {
    return message;
  }
  const through = cutoffs[searchRouteKey(state)];
  return typeof through === "number" && message.timestamp <= through
    ? { ...message, providerReplay: { ...state, id: compactedId } }
    : message;
}
export function anthropicSearchRecovery(reply: {
  providerReplay?: ProviderReplayState;
  timestamp?: number;
}) {
  const state = reply.providerReplay;
  return state?.type === replayType && state.id === resetId && reply.timestamp !== undefined
    ? { [searchRouteKey(state)]: reply.timestamp }
    : undefined;
}
const errors = new Set<string>([
  "invalid_tool_input",
  "unavailable",
  "max_uses_exceeded",
  "too_many_requests",
  "query_too_long",
  "request_too_large",
] satisfies WebSearchToolResultErrorCode[]);
function resultRow(value: unknown): value is WebSearchResultBlockParam {
  return (
    isRecord(value) &&
    value.type === "web_search_result" &&
    typeof value.title === "string" &&
    typeof value.url === "string" &&
    typeof value.encrypted_content === "string" &&
    (value.page_age == null || typeof value.page_age === "string")
  );
}
function errorCode(value: unknown): value is WebSearchToolResultErrorCode {
  return typeof value === "string" && errors.has(value);
}
function readSearchBlock(value: unknown): SearchBlock | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const caller =
    isRecord(value.caller) && value.caller.type === "direct"
      ? { caller: { type: "direct" as const } }
      : {};
  if (
    value.type === "server_tool_use" &&
    value.name === "web_search" &&
    typeof value.id === "string" &&
    value.id &&
    isRecord(value.input)
  ) {
    return {
      type: "server_tool_use",
      name: "web_search",
      id: value.id,
      input: value.input,
      ...caller,
    };
  }
  if (
    value.type !== "web_search_tool_result" ||
    typeof value.tool_use_id !== "string" ||
    !value.tool_use_id
  ) {
    return undefined;
  }
  const { content } = value;
  if (Array.isArray(content) && content.every(resultRow)) {
    return {
      type: "web_search_tool_result",
      tool_use_id: value.tool_use_id,
      content: content.map(({ type, title, url, encrypted_content, page_age }) => ({
        type,
        title,
        url,
        encrypted_content,
        ...(page_age !== undefined ? { page_age } : {}),
      })),
      ...caller,
    };
  }
  if (
    isRecord(content) &&
    content.type === "web_search_tool_result_error" &&
    errorCode(content.error_code)
  ) {
    return {
      type: "web_search_tool_result",
      tool_use_id: value.tool_use_id,
      content: { type: "web_search_tool_result_error", error_code: content.error_code },
      ...caller,
    };
  }
  return undefined;
}
function readSearchCitation(value: unknown): CitationWebSearchResultLocationParam | undefined {
  if (
    !isRecord(value) ||
    value.type !== "web_search_result_location" ||
    typeof value.url !== "string" ||
    !(value.title === null || typeof value.title === "string") ||
    typeof value.cited_text !== "string" ||
    typeof value.encrypted_index !== "string"
  ) {
    return undefined;
  }
  return {
    type: value.type,
    url: value.url,
    title: value.title,
    cited_text: value.cited_text,
    encrypted_index: value.encrypted_index,
  };
}
function citationSuffix(citations: CitationWebSearchResultLocationParam[]): string {
  const links = new Map<string, string>();
  for (const c of citations) {
    addWebCitationLink(links, c.url, c.title);
  }
  return links.size ? "\n\n" + [...links.values()].join(" ") : "";
}
function parseEntries(data: string): Entry[] | undefined {
  const parsed = safeParseJson(data);
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const entries: Entry[] = [];
  for (const item of parsed) {
    if (
      !isRecord(item) ||
      typeof item.index !== "number" ||
      !Number.isSafeInteger(item.index) ||
      item.index < 0 ||
      !isRecord(item.block)
    ) {
      return undefined;
    }
    const { block, index } = item;
    if (
      block.type === "text" &&
      typeof block.text === "string" &&
      Array.isArray(block.citations) &&
      block.citations.length
    ) {
      const citations = block.citations.map(readSearchCitation);
      if (!citations.every((c) => c !== undefined)) {
        return undefined;
      }
      entries.push({ index, block: { type: "text", text: block.text, citations } });
    } else {
      const search = readSearchBlock(block);
      if (!search) {
        return undefined;
      }
      entries.push({ index, block: search });
    }
  }
  return entries;
}
export function pendingSearchUses(
  messages: readonly {
    role: string;
    content: string | readonly { type: string; name?: string; id?: string; tool_use_id?: string }[];
  }[],
  from = 0,
): Map<string, number> {
  const pending = new Map<string, number>();
  for (let i = from; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role !== "assistant" || typeof message.content === "string") {
      continue;
    }
    for (const block of message.content) {
      if (block.type === "server_tool_use" && block.name === "web_search" && block.id) {
        pending.set(block.id, i);
      }
      if (block.type === "web_search_tool_result" && block.tool_use_id) {
        pending.delete(block.tool_use_id);
      }
    }
  }
  return pending;
}

type ReplayOptions = { sessionId?: string; authProfileId?: string };
function scope(model: Model, options?: ReplayOptions) {
  return {
    ...buildProviderReplayContext(
      {
        ...model,
        api: resolveAnthropicWireApi(model.api),
        baseUrl: resolveAnthropicMessagesUrl(model.baseUrl),
      },
      options,
    ),
    ...(model.wireModelId && model.wireModelId !== model.id
      ? { resolvedModel: model.wireModelId }
      : {}),
    ...(options?.authProfileId ? { authProfileHash: shortHash(options.authProfileId) } : {}),
  };
}
export function saveSearchReplay(
  output: AssistantMessage,
  entries: Entry[],
  model: Model,
  options?: ReplayOptions,
  reset = false,
) {
  if (reset || entries.length || output.endTurn === false) {
    output.providerReplay = {
      v: 1,
      type: replayType,
      ...(reset ? { id: resetId } : {}),
      ...scope(model, options),
      data: JSON.stringify(entries),
    };
  }
}
export function sanitizeAnthropicSearchReplay(
  value: unknown,
  route: { provider?: string; model?: string; api?: string } | undefined,
): (ProviderReplayState & Record<string, unknown>) | undefined {
  if (
    !(
      isRecord(value) &&
      route?.api === ANTHROPIC_MESSAGES_API &&
      value.v === 1 &&
      value.type === replayType &&
      typeof value.provider === "string" &&
      value.provider === route.provider &&
      typeof value.model === "string" &&
      value.model === route.model &&
      (value.resolvedModel === undefined || typeof value.resolvedModel === "string") &&
      value.api === route.api &&
      [value.baseUrlHash, value.sessionHash, value.authProfileHash].every(
        (v) => v === undefined || (typeof v === "string" && /^[a-z0-9]{2,16}$/.test(v)),
      ) &&
      typeof value.data === "string"
    )
  ) {
    return undefined;
  }
  const entries = parseEntries(value.data);
  if (!entries) {
    return undefined;
  }
  return {
    v: 1,
    type: replayType,
    ...(value.id === resetId || value.id === compactedId ? { id: value.id } : {}),
    data: JSON.stringify(entries),
    provider: value.provider,
    api: ANTHROPIC_MESSAGES_API,
    model: value.model,
    ...(typeof value.resolvedModel === "string" ? { resolvedModel: value.resolvedModel } : {}),
    ...(typeof value.baseUrlHash === "string" ? { baseUrlHash: value.baseUrlHash } : {}),
    ...(typeof value.sessionHash === "string" ? { sessionHash: value.sessionHash } : {}),
    ...(typeof value.authProfileHash === "string"
      ? { authProfileHash: value.authProfileHash }
      : {}),
  };
}
function matchedSearchReplayState(
  message: AssistantHistoryMessage,
  model: Model,
  options?: ReplayOptions,
) {
  const state = message.providerReplay;
  if (
    state?.type !== replayType ||
    (model.compat && "supportsTools" in model.compat && model.compat.supportsTools === false) ||
    state.v !== 1 ||
    state.api !== ANTHROPIC_MESSAGES_API ||
    state.model !== model.id ||
    state.provider !== message.provider ||
    state.api !== message.api ||
    state.model !== message.model
  ) {
    return undefined;
  }
  const current = scope(model, options);
  if (
    !providerReplayContextMatches(state, current) ||
    state.resolvedModel !== current.resolvedModel ||
    state.authProfileHash !== current.authProfileHash
  ) {
    return undefined;
  }
  return state;
}
export function restoreSearchReplay(
  message: AssistantHistoryMessage,
  model: Model,
  options?: ReplayOptions,
) {
  const state = matchedSearchReplayState(message, model, options);
  if (!state) {
    return undefined;
  }
  const entries = parseEntries(state.data);
  if (!entries) {
    return undefined;
  }
  const before = new Map<number, SearchBlock[]>();
  const text = new Map<number, CitedText>();
  for (const { index, block } of entries) {
    if (index > message.content.length) {
      return undefined;
    }
    if (block.type === "text") {
      const visible = message.content[index];
      if (
        visible?.type !== "text" ||
        visible.text !== block.text + citationSuffix(block.citations)
      ) {
        return undefined;
      }
      text.set(index, block);
    } else {
      const group = before.get(index) ?? [];
      group.push(block);
      before.set(index, group);
    }
  }
  return { before, text };
}

export function searchReplayWindow(
  messages: Context["messages"],
  model: Model,
  options: ReplayOptions | undefined,
  discard: boolean,
) {
  const boundary = discard
    ? messages.length
    : messages.findLastIndex(
        (msg) =>
          msg.role === "assistant" &&
          (msg.providerReplay?.id === resetId || msg.providerReplay?.id === compactedId) &&
          matchedSearchReplayState(msg, model, options) !== undefined,
      );
  const last = messages[boundary];
  const start =
    last?.role === "assistant" && last.providerReplay?.id === compactedId ? boundary + 1 : boundary;
  const pending = new Map<number, NonNullable<ReturnType<typeof restoreSearchReplay>>>();
  const completed = new Set<string>();
  for (let i = start - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "user") {
      break;
    }
    if (msg?.role !== "assistant") {
      continue;
    }
    const replay = restoreSearchReplay(msg, model, options);
    if (!replay) {
      continue;
    }
    replay.text.clear();
    for (const group of replay.before.values()) {
      for (const block of group) {
        if (block.type === "web_search_tool_result") {
          completed.add(block.tool_use_id);
        }
      }
    }
    for (const [index, group] of replay.before) {
      const uses = group.filter(
        (block) => block.type === "server_tool_use" && !completed.has(block.id),
      );
      replay.before.set(index, uses);
      if (uses.length) {
        pending.set(i, replay);
      }
    }
  }
  return { start, pending };
}

export function restorePausedSearchReplay(
  message: Context["messages"][number] | undefined,
  model: Model,
  options?: ReplayOptions,
) {
  if (message?.role === "assistant" && message.stopReason === "stop" && message.endTurn === false) {
    return restoreSearchReplay(message, model, options);
  }
  return undefined;
}

export function createSearchCollector(onNetworkResult: (() => void) | undefined) {
  const entries: Entry[] = [];
  const pending = new Map<number, { index: number; block: SearchBlock; json: string }>();
  const citations = new Map<number, CitationWebSearchResultLocationParam[]>();
  const reportedResults = new Set<string>();
  return {
    entries,
    start(wire: number, index: number, value: unknown) {
      const block = readSearchBlock(value);
      if (block) {
        pending.set(wire, { index, block, json: "" });
      }
      return Boolean(block);
    },
    input(wire: number, fragment: string) {
      const item = pending.get(wire);
      if (item?.block.type === "server_tool_use") {
        item.json += fragment;
      }
    },
    stop(wire: number) {
      const item = pending.get(wire);
      if (!item) {
        return;
      }
      pending.delete(wire);
      const { block, index } = item;
      if (block.type === "server_tool_use") {
        if (item.json) {
          const input = safeParseJsonRecord(item.json);
          if (!input) {
            throw new Error("Invalid Anthropic web search input");
          }
          block.input = input;
        }
      } else if (Array.isArray(block.content) && !reportedResults.has(block.tool_use_id)) {
        reportedResults.add(block.tool_use_id);
        onNetworkResult?.();
      }
      entries.push({ index, block });
    },
    cite(index: number, value: unknown) {
      const c = readSearchCitation(value);
      if (!c) {
        return;
      }
      const group = citations.get(index) ?? [];
      group.push(c);
      citations.set(index, group);
    },
    finishText(index: number, text: string) {
      const group = citations.get(index);
      if (!group) {
        return "";
      }
      citations.delete(index);
      entries.push({ index, block: { type: "text", text, citations: group } });
      return citationSuffix(group);
    },
  };
}
