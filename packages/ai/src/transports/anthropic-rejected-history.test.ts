import type { Context } from "@openclaw/llm-core";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../../test/helpers/user-message.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { createZeroUsage } from "../usage.test-support.js";
import { createAnthropicMessagesTransportStreamFn } from "./anthropic-transport-stream.js";
import {
  installAnthropicTransportTestHost,
  makeAnthropicTransportModel,
} from "./anthropic-transport-stream.test-support.js";

const buildGuardedModelFetchMock = vi.fn();
const guardedFetchMock = vi.fn();
const coreTransportHost = getAiTransportHost();

beforeEach(() => {
  installAnthropicTransportTestHost({
    coreTransportHost,
    buildModelFetch: buildGuardedModelFetchMock,
    guardedFetch: guardedFetchMock,
  });
});

afterAll(() => {
  configureAiTransportHost(coreTransportHost);
});

// A request of three messages: the newest one is this request's own input.
const context: Context = {
  messages: [
    makeUserMessage("look at the screenshot", 0),
    {
      role: "assistant",
      content: [{ type: "text", text: "It failed." }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      usage: createZeroUsage(),
      stopReason: "stop",
      timestamp: 1,
    },
    makeUserMessage("try again", 2),
  ],
};

it.each([
  [
    "an earlier tool result",
    "messages.0.content.0.tool_result: all content must be type `text` if `is_error` is true",
    "messages.0",
  ],
  ["this request's newest input", "messages.2.content.0: image exceeds 5 MB maximum", undefined],
  ["a configuration rejection", "model: claude-unknown-9 is not a valid model", undefined],
])("reports whether a 400 names %s", async (_label, message, rejectedEarlierItem) => {
  guardedFetchMock.mockResolvedValueOnce(
    new Response(
      JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
      { status: 400 },
    ),
  );
  const result = await (
    await createAnthropicMessagesTransportStreamFn()(makeAnthropicTransportModel(), context, {
      apiKey: "sk-ant-api",
    })
  ).result();

  expect(result).toMatchObject({
    stopReason: "error",
    errorMessage: expect.stringContaining(message),
  });
  expect(result.rejectedEarlierItem).toBe(rejectedEarlierItem);
});
