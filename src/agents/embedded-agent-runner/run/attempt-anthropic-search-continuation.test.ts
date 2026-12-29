import { configureAiTransportHost, createLlmRuntime, getAiTransportHost } from "@openclaw/ai";
import { Agent } from "openclaw/plugin-sdk/agent-core";
import {
  createAnthropicHostedWebSearchWrapper,
  createAnthropicThinkingPrefillPayloadWrapper,
} from "openclaw/plugin-sdk/provider-stream-shared";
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
import { selectEmbeddedAgentStream } from "../stream-resolution.js";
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
    const fragments = [1, 2].map((n) => [
      { type: "thinking", thinking: "Searching " + n, signature: "signed-" + n },
      {
        type: "server_tool_use",
        id: "srvtoolu_" + n,
        name: "web_search",
        input: { query: "docs " + n },
      },
      { type: "web_search_tool_result", tool_use_id: "srvtoolu_" + n, content: [] },
    ]);
    for (const [fragmentIndex, blocks] of fragments.entries()) {
      fixture.guardedFetchMock.mockResolvedValueOnce(
        createSseResponse([
          anthropicMessageStart({ id: "paused-" + fragmentIndex }),
          ...blocks.flatMap((block, index) => [
            anthropicContentBlockStart(index, block),
            { type: "content_block_stop", index },
          ]),
          anthropicMessageDelta({ stop_reason: "pause_turn" }),
          { type: "message_stop" },
        ]),
      );
    }
    const dispatch = vi.fn(createAnthropicMessagesTransportStreamFn());
    const forwardedProfile = "fixture-forwarded-profile";
    const testHost = getAiTransportHost();
    const selected = selectEmbeddedAgentStream({
      model,
      llmRuntime: createLlmRuntime(),
      currentStreamFn: undefined,
      providerStreamFn: dispatch,
      sessionId: "search-session",
      authProfileId: forwardedProfile,
    });
    configureAiTransportHost(testHost);
    const streamFn = wrapStreamFnSanitizeMalformedToolCalls(
      selected.wrapApiKey(
        createAnthropicHostedWebSearchWrapper(
          createAnthropicThinkingPrefillPayloadWrapper(selected.streamFn),
          true,
          () => true,
        ),
      ),
      undefined,
      {
        validateAnthropicTurns: true,
        validateGeminiTurns: false,
        preserveSignatures: true,
        dropThinkingBlocks: false,
      },
      model.provider,
      forwardedProfile,
    );
    const agent = new Agent({
      initialState: { model, thinkingLevel },
      sessionId: "search-session",
      getApiKey: () => "fixture",
      streamFn,
    });
    await agent.prompt("Search for docs");
    expect(fixture.guardedFetchMock).toHaveBeenCalledTimes(3);
    const body = fixture.guardedFetchMock.mock.lastCall?.[1]?.body;
    const payload = JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body));
    expect(payload.thinking).toMatchObject({ type: wireThinking });
    expect(payload.messages).toMatchObject([
      { role: "user" },
      ...fragments.map((content) => ({ role: "assistant", content })),
    ]);
    const request = dispatch.mock.lastCall;
    if (!request) {
      throw new Error("Expected the continuation request");
    }
    for (const scope of [{ sessionId: "other-session" }, { authProfileId: "other-profile" }]) {
      const replay = await streamFn(model, request[1], {
        apiKey: "fixture",
        sessionId: "search-session",
        ...scope,
      });
      await replay.result();
      expect(dispatch.mock.lastCall?.[1].messages.map((message) => message.role)).toEqual(["user"]);
    }
  },
);
