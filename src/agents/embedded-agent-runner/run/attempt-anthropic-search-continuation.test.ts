import { Agent } from "openclaw/plugin-sdk/agent-core";
import { expect, it, vi } from "vitest";
import { createAnthropicMessagesTransportStreamFn } from "../../../../packages/ai/src/transports/anthropic-transport-stream.js";
import {
  anthropicContentBlockStart,
  anthropicMessageDelta,
  anthropicMessageStart,
  createAnthropicTransportTestHostFixture,
  createSseResponse,
  makeAnthropicTransportModel,
} from "../../../../packages/ai/src/transports/anthropic-transport-stream.test-support.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "./attempt-tool-call-replay-sanitization.js";

const fixture = createAnthropicTransportTestHostFixture();
fixture.registerHooks();

it.each([
  ["claude-sonnet-5", "medium", "adaptive"],
  ["claude-sonnet-5-5", "off", "between_tools"],
] as const)(
  "forwards scoped paused search blocks through embedded replay cleanup for %s (%s)",
  async (id, thinkingLevel, wireThinking) => {
    const model = makeAnthropicTransportModel({ id });
    const blocks = [
      { type: "thinking", thinking: "Searching", signature: "signed" },
      { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "docs" } },
      { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] },
    ];
    fixture.guardedFetchMock.mockResolvedValueOnce(
      createSseResponse([
        anthropicMessageStart({ id: "paused" }),
        ...blocks.flatMap((block, index) => [
          anthropicContentBlockStart(index, block),
          { type: "content_block_stop", index },
        ]),
        anthropicMessageDelta({ stop_reason: "pause_turn" }),
        { type: "message_stop" },
      ]),
    );
    const dispatch = vi.fn(createAnthropicMessagesTransportStreamFn());
    const streamFn = wrapStreamFnSanitizeMalformedToolCalls(
      dispatch,
      undefined,
      {
        validateAnthropicTurns: true,
        validateGeminiTurns: false,
        preserveSignatures: true,
        dropThinkingBlocks: false,
      },
      model.provider,
    );
    const agent = new Agent({
      initialState: { model, thinkingLevel },
      sessionId: "search-session",
      getApiKey: () => "fixture",
      streamFn,
      onPayload: (payload) =>
        Object.assign({}, payload, {
          tools: [{ type: "web_search_20250305", name: "web_search" }],
        }),
    });
    await agent.prompt("Search for docs");
    expect(fixture.guardedFetchMock).toHaveBeenCalledTimes(2);
    const body = fixture.guardedFetchMock.mock.lastCall?.[1]?.body;
    const payload = JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body));
    expect(payload.thinking).toMatchObject({ type: wireThinking });
    expect(payload.messages).toMatchObject([
      { role: "user" },
      { role: "assistant", content: blocks },
    ]);
    const request = dispatch.mock.calls[1];
    if (!request) {
      throw new Error("Expected the continuation request");
    }
    const replay = await streamFn(model, request[1], { ...request[2], sessionId: "other-session" });
    await replay.result();
    expect(dispatch.mock.lastCall?.[1].messages.map((message) => message.role)).toEqual(["user"]);
  },
);
