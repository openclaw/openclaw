import type { Context } from "@openclaw/llm-core";
import { Agent } from "openclaw/plugin-sdk/agent-core";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { ANTHROPIC_HOSTED_FETCH_GUIDANCE } from "../../packages/ai/src/providers/anthropic-hosted-fetch.js";
import { createAnthropicMessagesTransportStreamFn } from "../../packages/ai/src/transports/anthropic-transport-stream.js";
import {
  anthropicContentBlockStart,
  anthropicMessageDelta,
  anthropicMessageStart,
  createAnthropicTransportTestHostFixture,
  createSseResponse,
  makeAnthropicTransportModel,
} from "../../packages/ai/src/transports/anthropic-transport-stream.test-support.js";
import { createOpenClawCodingToolsInternalAsync } from "../agents/agent-tools.async.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "../agents/embedded-agent-runner/run/attempt-tool-call-replay-sanitization.js";
import { buildAgentSystemPrompt } from "../agents/system-prompt.js";
import { sanitizeTranscriptMessage } from "../agents/transcript-sanitize.js";
import { createCodexNativeWebSearchWrapper } from "../llm/providers/stream-wrappers/openai.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-helpers.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createAnthropicHostedWebFetchWrapper,
  createAnthropicHostedWebSearchWrapper,
} from "./provider-stream-shared.js";

const fixture = createAnthropicTransportTestHostFixture();
fixture.registerHooks();
const model = makeAnthropicTransportModel();
const local = {
  name: "web_fetch",
  description: "Extract page text",
  parameters: Type.Object({ url: Type.String() }),
};
const server = {
  name: "web_fetch",
  type: "web_fetch_20250910",
  max_uses: 5,
  max_content_tokens: 5000,
  citations: { enabled: true },
};
const alias = {
  name: "openclaw_web_fetch",
  description: ANTHROPIC_HOSTED_FETCH_GUIDANCE,
  input_schema: local.parameters,
};
const question = { role: "user" as const, content: "Fetch the page", timestamp: 1 };
function request(index = -1) {
  const body = fixture.guardedFetchMock.mock.calls.at(index)?.[1]?.body;
  return JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body));
}

it.each([false, true])(
  "dispatches and preserves fetch identity across turns (installed alias tool: %s)",
  async (installed) => {
    let hosted = true;
    const fetch = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "fixture" }],
      details: {},
    }));
    fixture.guardedFetchMock.mockResolvedValueOnce(
      createSseResponse([
        anthropicMessageStart({ id: "msg_fetch" }),
        anthropicContentBlockStart(0, {
          type: "tool_use",
          name: alias.name,
          id: "toolu_local",
          input: { url: "https://example.org" },
        }),
        { type: "content_block_stop", index: 0 },
        anthropicMessageDelta({ stop_reason: "tool_use" }),
        { type: "message_stop" },
      ]),
    );
    const plugin = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "plugin" }],
      details: {},
    }));
    const pluginTool = {
      ...local,
      name: alias.name,
      label: "Plugin",
      description: "Installed plugin tool",
      execute: plugin,
    };
    const expectedName = installed ? alias.name : local.name;
    const expectedLocalTools = [
      ...(installed ? [{ name: alias.name, description: pluginTool.description }] : []),
      { name: local.name, description: local.description },
    ];
    const hooks: string[] = [];
    const transport = createAnthropicHostedWebFetchWrapper(
      createAnthropicMessagesTransportStreamFn(),
      () => true,
      () => hosted,
    );
    const agent = new Agent({
      initialState: {
        model,
        tools: [{ ...local, label: "Fetch", execute: fetch }, ...(installed ? [pluginTool] : [])],
      },
      getApiKey: () => "fixture",
      streamFn: wrapStreamFnSanitizeMalformedToolCalls(
        transport,
        new Set([local.name, ...(installed ? [alias.name] : [])]),
      ),
      beforeToolCall: async ({ toolCall }) => {
        hooks.push("before:" + toolCall.name);
      },
      afterToolCall: async ({ toolCall }) => {
        hooks.push("after:" + toolCall.name);
      },
    });
    await agent.prompt(question.content);
    expect(fetch).toHaveBeenCalledTimes(installed ? 0 : 1);
    expect(plugin).toHaveBeenCalledTimes(installed ? 1 : 0);
    expect(hooks).toEqual(["before:" + expectedName, "after:" + expectedName]);
    expect(request(0).tools).toMatchObject(installed ? expectedLocalTools : [alias, server]);
    expect(agent.state.messages.map(sanitizeTranscriptMessage)).toMatchObject([
      { role: "user" },
      { role: "assistant", content: [{ type: "toolCall", name: expectedName }] },
      { role: "toolResult", toolName: expectedName },
      { role: "assistant" },
    ]);
    expect(request().messages[1].content).toMatchObject([{ type: "tool_use", name: alias.name }]);
    if (installed) {
      const resumed = new Agent({
        initialState: {
          model,
          messages: structuredClone(agent.state.messages),
          tools: [{ ...local, label: "Fetch", execute: fetch }],
          systemPrompt: buildAgentSystemPrompt({
            workspaceDir: "/fixture",
            toolNames: [local.name],
            hostedWebFetch: true,
          }),
        },
        getApiKey: () => "fixture",
        streamFn: wrapStreamFnSanitizeMalformedToolCalls(transport, new Set([local.name])),
      });
      await resumed.prompt("Continue after the plugin was removed");
      expect(request().tools).toMatchObject([{ name: local.name, description: local.description }]);
      expect(request().messages[1].content).toMatchObject([
        { type: "tool_use", name: pluginTool.name },
      ]);
      expect(request().messages[2].content).toMatchObject([
        { type: "tool_result", tool_use_id: "toolu_local" },
      ]);
      expect(JSON.stringify(request().system)).not.toContain(ANTHROPIC_HOSTED_FETCH_GUIDANCE);
      expect(JSON.stringify(request().system)).toContain(
        "Use OpenClaw's `web_fetch` for localhost",
      );
    }
    hosted = false;
    await agent.prompt("Follow up");
    expect(request().tools).toMatchObject(expectedLocalTools);
    expect(request().messages[1].content).toMatchObject([{ type: "tool_use", name: expectedName }]);
  },
);

it("recovers usable content through the alias when a paused PDF cannot fit in replay", async () => {
  const url = "https://example.org/report.pdf";
  const extracted = "The verified report heading is July inventory.";
  const use = { type: "server_tool_use", name: "web_fetch", id: "srvtoolu_large", input: { url } };
  const fetched = {
    type: "web_fetch_tool_result",
    tool_use_id: use.id,
    content: {
      type: "web_fetch_result",
      url,
      content: {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "AAAA".repeat(300000) },
      },
    },
  };
  const reply = (blocks: Record<string, unknown>[], stop_reason: string) =>
    createSseResponse([
      anthropicMessageStart({ id: "msg_fixture" }),
      ...blocks.flatMap((block, index) => [
        anthropicContentBlockStart(index, block),
        { type: "content_block_stop", index },
      ]),
      anthropicMessageDelta({ stop_reason }),
      { type: "message_stop" },
    ]);
  fixture.guardedFetchMock
    .mockResolvedValueOnce(reply([use, fetched], "pause_turn"))
    .mockImplementationOnce(() => {
      expect(request().messages.at(-1).content).toEqual([
        use,
        {
          type: "web_fetch_tool_result",
          tool_use_id: use.id,
          content: { type: "web_fetch_tool_result_error", error_code: "content_too_large" },
        },
      ]);
      expect(request().tools).toMatchObject([alias, server]);
      return Promise.resolve(
        reply(
          [{ type: "tool_use", name: alias.name, id: "toolu_fallback", input: { url } }],
          "tool_use",
        ),
      );
    })
    .mockImplementationOnce(() => {
      expect(request().messages.at(-1).content).toMatchObject([
        {
          type: "tool_result",
          tool_use_id: "toolu_fallback",
          content: extracted,
        },
      ]);
      return Promise.resolve(reply([{ type: "text", text: extracted }], "end_turn"));
    });
  const execute = vi.fn(async () => ({
    content: [{ type: "text" as const, text: extracted }],
    details: {},
  }));
  const agent = new Agent({
    initialState: { model, tools: [{ ...local, label: "Fetch", execute }] },
    getApiKey: () => "fixture",
    streamFn: createAnthropicHostedWebFetchWrapper(
      createAnthropicMessagesTransportStreamFn(),
      () => true,
      () => true,
    ),
  });
  await agent.prompt("Read " + url);
  expect(execute).toHaveBeenCalledOnce();
  expect(fixture.guardedFetchMock).toHaveBeenCalledTimes(3);
  expect(agent.state.messages.at(-1)).toMatchObject({
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: extracted }],
  });
  expect(JSON.stringify(agent.state.messages).length).toBeLessThan(8192);
});

it.each([
  { kind: "hook", name: "web_fetch", hosted: false },
  { kind: "trusted policy", name: "web_fetch", hosted: false },
  { kind: "hook", name: "read", hosted: true },
])("keeps fetch local only for matching per-call policies: %j", async ({ kind, name, hosted }) => {
  const registry = createMockPluginRegistry(
    kind === "hook"
      ? [{ hookName: "before_tool_call", matcher: [name], handler: () => ({ block: true }) }]
      : [],
  );
  if (kind === "trusted policy") {
    registry.trustedToolPolicies.push({
      pluginId: "test",
      source: "test",
      policy: {
        id: "veto",
        description: "Block by URL",
        matcher: [name],
        evaluate: () => ({ block: true }),
      },
    });
  }
  initializeGlobalHookRunner(registry);
  try {
    const stream = createAnthropicHostedWebFetchWrapper(
      createAnthropicMessagesTransportStreamFn(),
      () => true,
      () => true,
    );
    const response = await stream(
      model,
      { messages: [question], tools: [local] },
      { apiKey: "fixture", cacheRetention: "none" },
    );
    expect((await response.result()).stopReason).toBe("stop");
    expect(request().tools).toMatchObject(
      hosted ? [alias, server] : [{ name: "web_fetch", description: local.description }],
    );
  } finally {
    resetGlobalHookRunner();
  }
});

it("does not offer either fetch tool when OpenClaw tool policy denies web_fetch", async () => {
  await withOpenClawTestState(
    { label: "hosted-fetch-denied", scenario: "minimal" },
    async (state) => {
      const tools = await createOpenClawCodingToolsInternalAsync({
        config: { tools: { allow: ["web_fetch"], deny: ["web_fetch"] } },
        agentDir: state.agentDir(),
        workspaceDir: state.workspaceDir,
        modelProvider: model.provider,
        modelApi: model.api,
        modelBaseUrl: model.baseUrl,
      });
      const stream = createAnthropicHostedWebFetchWrapper(
        createAnthropicMessagesTransportStreamFn(),
        () => true,
        () => true,
      );
      const response = await stream(model, { messages: [question], tools }, { apiKey: "fixture" });
      expect((await response.result()).stopReason).toBe("stop");
      expect((request().tools ?? []).map((tool: { name: string }) => tool.name)).not.toContain(
        "web_fetch",
      );
      expect((request().tools ?? []).map((tool: { name: string }) => tool.name)).not.toContain(
        "openclaw_web_fetch",
      );
    },
  );
});

it.each([
  { admitted: true, visible: true, supported: true },
  { admitted: false, visible: true, supported: true },
  { admitted: true, visible: false, supported: true },
  { admitted: true, visible: true, supported: false },
])(
  "projects only admitted, directly visible fetch alongside hosted search in code mode: %j",
  async ({ admitted, visible, supported }) => {
    const stream = createCodexNativeWebSearchWrapper(
      createAnthropicHostedWebFetchWrapper(
        createAnthropicHostedWebSearchWrapper(
          createAnthropicMessagesTransportStreamFn(),
          true,
          () => true,
        ),
        () => admitted,
        () => true,
      ),
      { codeModeToolSurfaceEnabled: true },
    );
    const tools: Context["tools"] = [
      { ...local, name: "exec" },
      { ...local, name: "wait" },
    ];
    if (visible) {
      tools.push(local);
    }
    const response = await stream(
      { ...model, compat: { ...model.compat, supportsTools: supported } },
      {
        messages: [question],
        tools,
        systemPrompt: buildAgentSystemPrompt({
          workspaceDir: "/fixture",
          toolNames: [local.name],
          hostedWebFetch: true,
        }),
      },
      { apiKey: "fixture", cacheRetention: "none" },
    );
    await response.result();
    const sent = request().tools ?? [];
    if (!admitted || !visible || !supported) {
      expect(JSON.stringify(request().system)).not.toContain(ANTHROPIC_HOSTED_FETCH_GUIDANCE);
      expect(JSON.stringify(request().system)).not.toContain(
        "Use OpenClaw's `web_fetch` for localhost",
      );
    }
    expect(sent.filter((tool: { name: string }) => tool.name.includes("fetch"))).toMatchObject(
      supported && visible
        ? admitted
          ? [alias, server]
          : [{ name: "web_fetch", description: local.description }]
        : [],
    );
    expect(sent.some((tool: { type?: string }) => tool.type === "web_search_20250305")).toBe(
      supported,
    );
  },
);
