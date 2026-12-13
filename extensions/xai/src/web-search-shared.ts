import { requireResponsesSearchTextCitationsAndInline } from "openclaw/plugin-sdk/provider-web-search";
import {
  requestXaiResponsesTool,
  resolveXaiToolDefaultReasoningEffort,
} from "./responses-tool-shared.js";

const XAI_WEB_SEARCH_MAX_CONTENT_CHARS = 20_000;

export async function requestXaiWebSearch(params: {
  query: string;
  model: string;
  apiKey: string;
  endpoint: string;
  timeoutSeconds: number;
  inlineCitations: boolean;
  signal?: AbortSignal;
}) {
  params.signal?.throwIfAborted();
  return await requestXaiResponsesTool(
    {
      ...params,
      inputText: params.query,
      tools: [{ type: "web_search" }],
      reasoningEffort: resolveXaiToolDefaultReasoningEffort(params.model, "low"),
      label: "xAI web search",
    },
    (data) =>
      requireResponsesSearchTextCitationsAndInline(
        data,
        "xAI web search failed",
        params.inlineCitations,
        XAI_WEB_SEARCH_MAX_CONTENT_CHARS,
      ),
  );
}
