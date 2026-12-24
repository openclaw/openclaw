import { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { stream, type Context, type Model } from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, expect, it, vi } from "vitest";
import vertex from "./index.js";
import { createAnthropicVertexStreamFnForModel } from "./stream-runtime.js";

const origin = "https://aiplatform.googleapis.com";
const id = "claude-sonnet-5-5";
const project = "search-project";
const question = { role: "user" as const, content: "Search for the documentation.", timestamp: 1 };
const use = {
  type: "server_tool_use",
  id: "srvtoolu_1",
  name: "web_search",
  input: { query: "docs" },
};
const result = {
  type: "web_search_tool_result",
  tool_use_id: use.id,
  content: [
    {
      type: "web_search_result",
      url: "https://example.org/docs",
      title: "Docs",
      encrypted_content: "opaque",
    },
  ],
};
const citation = {
  type: "web_search_result_location",
  url: "https://example.org/docs",
  title: "Docs",
  cited_text: "Answer",
  encrypted_index: "index",
};
function freezeHistory(value: unknown): void {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const field of Object.values(value)) {
      freezeHistory(field);
    }
    Object.freeze(value);
  }
}
function response(search: boolean, replayable = true) {
  const searchResult = replayable
    ? result
    : {
        ...result,
        content: [{ type: "web_search_result", title: "Docs", url: "https://example.org/docs" }],
      };
  const blocks = search
    ? [
        use,
        searchResult,
        { type: "text", text: "Answer", ...(replayable ? { citations: [citation] } : {}) },
      ]
    : [{ type: "text", text: "Answer" }];
  const events = [
    {
      type: "message_start",
      message: { id: "msg_1", model: id, usage: { input_tokens: 12, output_tokens: 0 } },
    },
    ...blocks.flatMap((block, index) => {
      const start = {
        type: "content_block_start",
        index,
        content_block: block === use ? { type: use.type, name: use.name, id: use.id } : block,
      };
      const stop = { type: "content_block_stop", index };
      return block === use
        ? [
            start,
            {
              type: "content_block_delta",
              index,
              delta: { type: "input_json_delta", partial_json: JSON.stringify(use.input) },
            },
            stop,
          ]
        : [start, stop];
    }),
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 3, server_tool_use: { web_search_requests: search ? 1 : 0 } },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}
async function fixture(responses: Response[]) {
  const provider = await registerSingleProviderPlugin(vertex);
  const requests: Request[] = [];
  const payloadModels: string[] = [];
  const authClient = new OAuth2Client();
  authClient.setCredentials({ access_token: "in-memory-test-only" });
  const call = async (
    params: {
      messages?: Context["messages"];
      selectedProject?: string;
      actualProject?: string;
      targetUrl?: string;
      allowed?: boolean;
      managed?: boolean;
    } = {},
  ) => {
    const selectedProject = params.selectedProject ?? project;
    vi.stubEnv("ANTHROPIC_VERTEX_PROJECT_ID", selectedProject);
    const model = {
      id,
      name: id,
      baseUrl: origin,
      provider: "anthropic-vertex",
      api: "anthropic-messages",
      reasoning: true,
      input: ["text"],
      contextWindow: 1_000_000,
      maxTokens: 8192,
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      params: { vertexWebSearchProject: selectedProject },
    } satisfies Model<"anthropic-messages">;
    const dispatch = createAnthropicVertexStreamFnForModel(
      { baseUrl: params.targetUrl ?? origin },
      {
        HOME: import.meta.dirname,
        ANTHROPIC_VERTEX_PROJECT_ID: params.actualProject ?? selectedProject,
      },
      {
        GoogleAuth,
        AnthropicVertex: class extends AnthropicVertex {
          constructor(options: ConstructorParameters<typeof AnthropicVertex>[0]) {
            super({
              ...options,
              googleAuth: undefined,
              authClient,
              fetch: async (input, init) => {
                requests.push(new Request(input, init));
                const next = responses.shift();
                if (!next) {
                  throw new Error("unexpected request");
                }
                return next;
              },
            });
          }
        },
        streamAnthropic: stream,
      },
    );
    const ctx = {
      provider: model.provider,
      modelId: id,
      config: {
        models: { providers: { "anthropic-vertex": { baseUrl: origin, models: [model] } } },
        tools: { web: { search: params.managed ? { provider: "brave" } : {} } },
      },
    };
    const target = provider.normalizeResolvedModel?.({ ...ctx, model });
    expect(target?.wireModelId).toBe(
      "projects/" + selectedProject + "/locations/global/publishers/anthropic/models/" + id,
    );
    const wrapped = provider.wrapStreamFn?.({
      ...ctx,
      nativeWebSearchAllowedByToolPolicy: params.allowed ?? true,
      streamFn: dispatch,
    });
    if (!wrapped) {
      throw new Error("Expected the Vertex stream");
    }
    return (
      await wrapped(
        target ?? model,
        { messages: params.messages ?? [question] },
        {
          sessionId: "vertex-session",
          cacheRetention: "none",
          onPayload: (_payload, payloadModel) => {
            payloadModels.push(payloadModel.wireModelId ?? payloadModel.id);
          },
        },
      )
    ).result();
  };
  return { call, requests, payloadModels };
}
afterEach(() => vi.unstubAllEnvs());
it("sends only basic search on Google's publisher path and scopes opaque replay to the project", async () => {
  const { call, requests, payloadModels } = await fixture([
    response(true),
    response(false),
    response(false),
    response(false),
    response(false),
  ]);
  const answer = await call();
  expect(answer.stopReason, answer.errorMessage).toBe("stop");
  expect(requests[0]?.url).toBe(
    origin +
      "/v1/projects/search-project/locations/global/publishers/anthropic/models/claude-sonnet-5-5:streamRawPredict",
  );
  expect(await requests[0]?.json()).toMatchObject({
    tools: [{ type: "web_search_20250305", name: "web_search" }],
  });
  expect(answer.content).toEqual([
    { type: "text", text: "Answer\n\n[Docs](https://example.org/docs)" },
  ]);
  expect(answer.usage.cost.status).toBe("partial");
  freezeHistory(answer);
  const messages = [question, answer, question];
  for (const params of [{}, { selectedProject: "other-project" }, { allowed: false }, {}]) {
    expect((await call({ messages, ...params })).stopReason).toBe("stop");
    expect(payloadModels.at(-1)).toBe(
      `projects/${params.selectedProject ?? project}/locations/global/publishers/anthropic/models/${id}`,
    );
    const body = await requests.at(-1)?.json();
    expect(body.messages[1].content).toEqual(
      params.selectedProject || params.allowed === false
        ? answer.content
        : [use, result, { type: "text", text: "Answer", citations: [citation] }],
    );
    if (params.allowed === false) {
      expect(body.tools).toBeUndefined();
    }
  }
});
it("continues with visible text only when Vertex omits the result replay token", async () => {
  const { call, requests } = await fixture([response(true, false), response(false)]);
  const answer = await call();
  expect(answer.stopReason, answer.errorMessage).toBe("stop");
  expect(answer.content).toEqual([{ type: "text", text: "Answer" }]);
  expect((await call({ messages: [question, answer, question] })).stopReason).toBe("stop");
  const next = await requests[1]?.json();
  expect(next.messages[1]).toEqual({
    role: "assistant",
    content: [{ type: "text", text: "Answer" }],
  });
});
it.each([
  { actualProject: "other-project" },
  { targetUrl: "https://proxy.example.test/custom" },
  { managed: true },
])("does not send the hosted tool for %o", async (params) => {
  const { call, requests, payloadModels } = await fixture([response(false)]);
  expect((await call(params)).stopReason).toBe("stop");
  expect(await requests[0]?.json()).not.toHaveProperty("tools");
  expect(payloadModels).toEqual([
    params.targetUrl
      ? id
      : `projects/${params.actualProject ?? project}/locations/global/publishers/anthropic/models/${id}`,
  ]);
});
it.each([
  ["The requested model does not serve requests restricted by VPCSC", true],
  [
    "Organization policy constraints/vertexai.allowedPartnerModelFeatures disallows publishers/anthropic:web_search",
    true,
  ],
  ["This project has not enabled the requested model", false],
] as const)("handles a Google FAILED_PRECONDITION: %s", async (message, retry) => {
  const { call, requests } = await fixture([
    Response.json(
      { error: { code: 400, status: "FAILED_PRECONDITION", message } },
      { status: 400 },
    ),
    response(false),
  ]);
  const answer = await call();
  expect(answer.stopReason, answer.errorMessage).toBe(retry ? "stop" : "error");
  expect(requests).toHaveLength(retry ? 2 : 1);
  if (retry) {
    expect(await requests[1]?.json()).not.toHaveProperty("tools");
  }
});
