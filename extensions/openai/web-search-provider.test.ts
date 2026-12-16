import * as auth from "openclaw/plugin-sdk/provider-auth-runtime";
import * as web from "openclaw/plugin-sdk/provider-web-search";
import { afterEach, expect, it, vi } from "vitest";
import { createOpenAIWebSearchProvider } from "./web-search-provider.js";

afterEach(() => vi.restoreAllMocks());

it.each([undefined, "https://api.openai.com/"])(
  "uses only the selected API model and profile for a bounded grounded search (%s)",
  async (baseUrl) => {
    const credential = vi
      .spyOn(auth, "resolveApiKeyForProvider")
      .mockResolvedValue({ apiKey: "fixture-key", source: "fixture", mode: "api-key" });
    const transport = vi
      .spyOn(web, "postTrustedWebToolsJson")
      .mockImplementation(async (_params, read) =>
        read(
          Response.json({
            status: "completed",
            output: [
              { type: "web_search_call", status: "completed" },
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: "A grounded answer",
                    annotations: [{ type: "url_citation", url: "https://example.org/source" }],
                  },
                ],
              },
            ],
          }),
        ),
      );
    const tool = createOpenAIWebSearchProvider().createTool({ config: {} });
    const result = await tool?.execute(
      { query: "fixture" },
      {
        modelSelection: {
          provider: "openai",
          model: "selected-model",
          authProfileId: "openai:selected",
          baseUrl,
        },
      },
    );
    expect(credential).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: "selected-model",
        profileId: "openai:selected",
        lockedProfile: true,
        allowAuthProfileFallback: false,
      }),
    );
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://api.openai.com/v1/responses",
        body: expect.objectContaining({
          model: "selected-model",
          store: false,
          tools: [{ type: "web_search" }],
          tool_choice: { type: "web_search" },
          max_tool_calls: 1,
        }),
      }),
      expect.any(Function),
    );
    expect(result).toMatchObject({
      provider: "openai",
      model: "selected-model",
      citations: ["https://example.org/source"],
    });
  },
);

it("rejects generated URLs without a completed native search and never switches a subscription to API billing", async () => {
  const credential = vi
    .spyOn(auth, "resolveApiKeyForProvider")
    .mockResolvedValue({ apiKey: "fixture-key", source: "fixture", mode: "api-key" });
  const transport = vi
    .spyOn(web, "postTrustedWebToolsJson")
    .mockImplementation(async (_params, read) =>
      read(
        Response.json({
          status: "completed",
          output_text: "https://example.org/invented",
          output: [],
        }),
      ),
    );
  const tool = createOpenAIWebSearchProvider().createTool({ config: {} })!;
  const modelSelection = {
    provider: "openai",
    model: "selected-model",
    authProfileId: "openai:selected",
  };
  await expect(tool.execute({ query: "fixture" }, { modelSelection })).rejects.toThrow(
    /did not complete/,
  );
  credential.mockResolvedValue({
    apiKey: "fixture-subscription",
    source: "fixture",
    mode: "oauth",
  });
  await expect(tool.execute({ query: "fixture" }, { modelSelection })).rejects.toThrow(
    /ChatGPT search uses Codex/,
  );
  expect(transport).toHaveBeenCalledOnce();
  const aborted = new AbortController();
  aborted.abort();
  await expect(
    tool.execute({ query: "fixture" }, { modelSelection, signal: aborted.signal }),
  ).rejects.toThrow();
  expect(credential).toHaveBeenCalledTimes(2);
});
