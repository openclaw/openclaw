import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import {
  buildResponsesSearchPayload,
  buildResponsesSearchRequest,
  postTrustedWebToolsJson,
  readStringParam,
  requireResponsesSearchTextAndCitations,
  resolveSearchTimeoutSeconds,
  type WebSearchProviderPlugin,
  type WebSearchProviderToolExecutionContext,
  type SearchConfigRecord,
} from "openclaw/plugin-sdk/provider-web-search";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isOpenAIApiBaseUrl, OPENAI_API_BASE_URL } from "./base-url.js";

export async function searchOpenAI(
  ctx: Parameters<WebSearchProviderPlugin["createTool"]>[0],
  args: Record<string, unknown>,
  execution?: WebSearchProviderToolExecutionContext,
): Promise<Record<string, unknown>> {
  const selected = execution?.modelSelection;
  if (selected?.provider !== "openai") {
    throw new Error(
      "OpenAI native search requires the conversation's selected OpenAI model and account",
    );
  }
  const baseUrl = selected.baseUrl ?? OPENAI_API_BASE_URL;
  if ((selected.api && selected.api !== "openai-responses") || !isOpenAIApiBaseUrl(baseUrl)) {
    throw new Error("OpenAI native search requires its selected Responses API route");
  }
  execution?.signal?.throwIfAborted();
  execution?.assertCurrent?.();
  const query = readStringParam(args, "query", { required: true });
  const auth = await resolveApiKeyForProvider({
    provider: selected.provider,
    modelId: selected.model,
    modelApi: "openai-responses",
    modelBaseUrl: baseUrl,
    cfg: ctx.config,
    agentDir: ctx.agentDir,
    profileId: selected.authProfileId,
    lockedProfile: Boolean(selected.authProfileId),
    allowAuthProfileFallback: false,
    signal: execution?.signal,
  });
  if (!auth.apiKey || auth.mode === "oauth") {
    throw new Error(
      "OpenAI Responses search requires the selected API account; ChatGPT search uses Codex",
    );
  }
  const started = Date.now();
  execution?.signal?.throwIfAborted();
  execution?.assertCurrent?.();
  return postTrustedWebToolsJson(
    {
      url: `${baseUrl.replace(/\/$/u, "")}/responses`,
      apiKey: auth.apiKey,
      timeoutSeconds: resolveSearchTimeoutSeconds(ctx.searchConfig as SearchConfigRecord),
      signal: execution?.signal,
      errorLabel: "OpenAI web search",
      body: {
        ...buildResponsesSearchRequest({
          model: selected.model,
          inputText: query,
          tools: [{ type: "web_search" }],
        }),
        tool_choice: { type: "web_search" },
        max_tool_calls: 1,
      },
    },
    async (response) => {
      const data = asOptionalRecord(
        await readProviderJsonResponse(response, "OpenAI web search", { maxBytes: 1024 * 1024 }),
      );
      execution?.signal?.throwIfAborted();
      execution?.assertCurrent?.();
      if (
        data?.status !== "completed" ||
        data.error != null ||
        data.incomplete_details != null ||
        !Array.isArray(data.output) ||
        !data.output.some(
          (item) =>
            asOptionalRecord(item)?.type === "web_search_call" &&
            asOptionalRecord(item)?.status === "completed",
        )
      ) {
        throw new Error("OpenAI native search did not complete a web search");
      }
      return buildResponsesSearchPayload({
        query,
        provider: "openai",
        model: selected.model,
        tookMs: Date.now() - started,
        ...requireResponsesSearchTextAndCitations(data, "OpenAI web search", 20_000),
      });
    },
  );
}
