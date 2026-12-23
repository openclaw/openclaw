import type {
  CitationWebSearchResultLocationParam,
  MessageParam,
  WebFetchToolResultBlockParam,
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
import type { ProviderToolActivity } from "../provider-options.js";
import { addWebCitationLink } from "../providers/web-citation-link.js";
import { shortHash } from "../utils/hash.js";
import { resolveAnthropicMessagesUrl } from "./anthropic-endpoint.js";
import {
  createFetchDocumentBudget,
  pausedFetchResult,
  readFetchHistory,
  readFetchResultContent,
} from "./anthropic-fetch-document.js";
import { ANTHROPIC_MESSAGES_API, resolveAnthropicWireApi } from "./anthropic-messages-api.js";
import {
  buildProviderReplayContext,
  providerReplayContextMatches,
} from "./provider-replay-context.js";

export type HostedWebTool = "web_search" | "web_fetch";
type HostedBlock =
  | ServerToolUseBlockParam
  | WebSearchToolResultBlockParam
  | WebFetchToolResultBlockParam;
type CitedText = TextBlockParam & { citations: CitationWebSearchResultLocationParam[] };
type Entry = { index: number; block: HostedBlock | CitedText };
const searchReplayType = "anthropic-web-search";
const fetchReplayType = "anthropic-hosted-web";
function isHostedReplayType(
  type: unknown,
): type is typeof searchReplayType | typeof fetchReplayType {
  return type === searchReplayType || type === fetchReplayType;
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
function readHostedBlock(
  value: unknown,
  budget: ReturnType<typeof createFetchDocumentBudget>,
): HostedBlock | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const caller =
    isRecord(value.caller) && value.caller.type === "direct"
      ? { caller: { type: "direct" as const } }
      : {};
  if (
    value.type === "server_tool_use" &&
    (value.name === "web_search" || value.name === "web_fetch") &&
    typeof value.id === "string" &&
    value.id &&
    isRecord(value.input)
  ) {
    return {
      type: "server_tool_use",
      name: value.name,
      id: value.id,
      input: value.input,
      ...caller,
    };
  }
  if (
    value.type === "web_fetch_tool_result" &&
    typeof value.tool_use_id === "string" &&
    value.tool_use_id
  ) {
    const content = readFetchResultContent(value.content, budget);
    return content
      ? { type: value.type, tool_use_id: value.tool_use_id, content, ...caller }
      : undefined;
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
  const budget = createFetchDocumentBudget();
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
      const search = readHostedBlock(block, budget);
      if (!search) {
        return undefined;
      }
      entries.push({ index, block: search });
    }
  }
  return entries;
}
export function pendingHostedWebUses(
  messages: readonly {
    role: string;
    content: string | readonly { type: string; name?: string; id?: string; tool_use_id?: string }[];
  }[],
  from = 0,
  only?: HostedWebTool,
): Map<string, number> {
  const pending = new Map<string, number>();
  for (let i = from; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role !== "assistant" || typeof message.content === "string") {
      continue;
    }
    for (const block of message.content) {
      if (
        block.type === "server_tool_use" &&
        (block.name === "web_search" || block.name === "web_fetch") &&
        (!only || block.name === only) &&
        block.id
      ) {
        pending.set(block.id, i);
      }
      if (
        block.tool_use_id &&
        ((block.type === "web_search_tool_result" && only !== "web_fetch") ||
          (block.type === "web_fetch_tool_result" && only !== "web_search"))
      ) {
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
export function saveHostedWebReplay(
  output: AssistantMessage,
  entries: Entry[],
  includesFetch: boolean,
  model: Model,
  options?: ReplayOptions,
) {
  if (entries.length || output.endTurn === false) {
    output.providerReplay = {
      v: 1,
      type: includesFetch ? fetchReplayType : searchReplayType,
      ...scope(model, options),
      data: JSON.stringify(
        output.endTurn === false && includesFetch
          ? entries.map((entry) =>
              entry.block.type === "web_fetch_tool_result"
                ? { index: entry.index, block: pausedFetchResult(entry.block) }
                : entry,
            )
          : entries,
      ),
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
      isHostedReplayType(value.type) &&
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
    type: value.type,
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
export function restoreSearchReplay(
  message: AssistantHistoryMessage,
  model: Model,
  options?: ReplayOptions,
) {
  const state = message.providerReplay;
  if (
    !state ||
    !isHostedReplayType(state.type) ||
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
  const entries = parseEntries(state.data);
  if (!entries) {
    return undefined;
  }
  const before = new Map<number, HostedBlock[]>();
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

export function createHostedWebCollector(options: {
  admitted: ReadonlySet<HostedWebTool>;
  history: MessageParam[];
  onNetworkResult?: (name: HostedWebTool) => void;
  onFetchActivity: (id: string, status: ProviderToolActivity["status"]) => void;
}) {
  const entries: Entry[] = [];
  const pending = new Map<number, { index: number; block: HostedBlock; json: string }>();
  const budget = createFetchDocumentBudget();
  const fetchLinks = new Map<number, Map<string, string>>();
  const documents: string[] = [];
  let previous: ReturnType<typeof readFetchHistory> | undefined;
  const history = () => (previous ??= readFetchHistory(options.history));
  const citations = new Map<number, CitationWebSearchResultLocationParam[]>();
  const reportedResults = new Set<string>();
  const fetchUses = new Set<string>();
  return {
    entries,
    start(wire: number, index: number, value: unknown) {
      if (!isRecord(value)) {
        return false;
      }
      const name =
        value.type === "server_tool_use"
          ? value.name
          : value.type === "web_fetch_tool_result"
            ? "web_fetch"
            : value.type === "web_search_tool_result"
              ? "web_search"
              : undefined;
      if ((name !== "web_search" && name !== "web_fetch") || !options.admitted.has(name)) {
        return false;
      }
      const block = readHostedBlock(value, budget);
      if (!block && name === "web_fetch") {
        throw new Error("Invalid Anthropic hosted fetch block");
      }
      if (block) {
        pending.set(wire, { index, block, json: "" });
        if (block.type === "server_tool_use" && block.name === "web_fetch") {
          options.onFetchActivity(block.id, "running");
        }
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
            throw new Error(
              block.name === "web_fetch"
                ? "Invalid Anthropic web fetch input"
                : "Invalid Anthropic web search input",
            );
          }
          block.input = input;
        }
        if (block.name === "web_fetch") {
          fetchUses.add(block.id);
        }
      } else if (block.type === "web_fetch_tool_result") {
        const success = block.content.type === "web_fetch_result";
        if (block.content.type === "web_fetch_result") {
          documents.push(block.content.url);
        }
        if (fetchUses.delete(block.tool_use_id) || history().calls.delete(block.tool_use_id)) {
          options.onFetchActivity(block.tool_use_id, success ? "completed" : "failed");
          if (success) {
            options.onNetworkResult?.("web_fetch");
          }
        }
      } else if (Array.isArray(block.content) && !reportedResults.has(block.tool_use_id)) {
        reportedResults.add(block.tool_use_id);
        options.onNetworkResult?.("web_search");
      }
      entries.push({ index, block });
    },
    cite(index: number, value: unknown) {
      if (
        isRecord(value) &&
        (value.type === "char_location" || value.type === "page_location") &&
        typeof value.document_index === "number" &&
        Number.isSafeInteger(value.document_index) &&
        value.document_index >= 0
      ) {
        const earlier = history().documents;
        const url =
          value.document_index < earlier.length
            ? earlier[value.document_index]
            : documents[value.document_index - earlier.length];
        const links = fetchLinks.get(index) ?? new Map<string, string>();
        addWebCitationLink(links, url, value.document_title);
        if (links.size) {
          fetchLinks.set(index, links);
        }
        return;
      }
      const c = options.admitted.has("web_search") ? readSearchCitation(value) : undefined;
      if (!c) {
        return;
      }
      const group = citations.get(index) ?? [];
      group.push(c);
      citations.set(index, group);
    },
    finishText(index: number, text: string) {
      const links = fetchLinks.get(index);
      const fetchSuffix = links ? "\n\n" + [...links.values()].join(" ") : "";
      fetchLinks.delete(index);
      const group = citations.get(index);
      if (!group) {
        return fetchSuffix;
      }
      citations.delete(index);
      entries.push({ index, block: { type: "text", text: text + fetchSuffix, citations: group } });
      return fetchSuffix + citationSuffix(group);
    },
  };
}
