import type { Context, ToolResultMessage } from "@openclaw/llm-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureAiTransportHost } from "../host.js";
import {
  assistantMessage,
  captureAnthropicRequest,
  textBlock,
  userMessage,
} from "../provider-transport-parity.test-support.js";
import { buildAnthropicRequest } from "../transports/anthropic-messages.js";
import { makeAnthropicTransportModel } from "../transports/anthropic-transport-stream.test-support.js";

const estimate = vi.hoisted(() => vi.fn());
vi.mock("@openclaw/media-core/base64", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/media-core/base64")>()),
  estimateBase64DecodedBytes: estimate,
}));
const image = { type: "image" as const, data: "image", mimeType: "image/jpeg" };
const message = { role: "user" as const, content: [image], timestamp: 0 };
const model = makeAnthropicTransportModel({ input: ["text", "image"] });
const build = (messages: Context["messages"]) =>
  buildAnthropicRequest(model, { messages }, undefined, "transport", false, false);

beforeEach(() => {
  estimate.mockReset();
  configureAiTransportHost({
    normalizeAnthropicInlineContentBlocks: async (content) => [...content],
  });
});
afterEach(() => configureAiTransportHost({}));

it.each(["provider", "transport"] as const)(
  "preserves the order and source of failed screenshots on the %s route",
  async (profile) => {
    estimate.mockReturnValue(1);
    const screenshot = (data: string) => ({ ...image, data });
    const wireImage = (data: string) => ({
      type: "image",
      source: { type: "base64", media_type: image.mimeType, data },
    });
    const results = [
      {
        toolCallId: "first",
        isError: true,
        content: [textBlock("before"), screenshot("YQ=="), textBlock("after"), screenshot("Yg==")],
      },
      { toolCallId: "second", isError: false, content: [textBlock("success"), screenshot("Yw==")] },
      { toolCallId: "third", isError: true, content: [textBlock(" \n"), screenshot("ZA==")] },
      { toolCallId: "fourth", isError: true, content: [textBlock("plain error")] },
    ] satisfies Pick<ToolResultMessage, "toolCallId" | "isError" | "content">[];
    const messages: Context["messages"] = [
      userMessage("Take screenshots"),
      assistantMessage(
        model,
        results.map(({ toolCallId: id }) => ({
          type: "toolCall",
          id,
          name: "snapshot",
          arguments: {},
        })),
        { stopReason: "toolUse" },
      ),
      ...results.map(({ toolCallId, content, isError }) => ({
        role: "toolResult" as const,
        toolCallId,
        toolName: "snapshot",
        content,
        isError,
        timestamp: 1,
      })),
    ];
    const original = structuredClone(messages);
    const attached = textBlock("(image attached after the tool results)");
    const expectedTurn = {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "first",
          is_error: true,
          content: [textBlock("before"), attached, textBlock("after"), attached],
        },
        {
          type: "tool_result",
          tool_use_id: "second",
          is_error: false,
          content: [textBlock("success"), wireImage("Yw==")],
        },
        { type: "tool_result", tool_use_id: "third", is_error: true, content: [attached] },
        { type: "tool_result", tool_use_id: "fourth", is_error: true, content: "plain error" },
        textBlock("Images from failed tool call snapshot (first):"),
        wireImage("YQ=="),
        wireImage("Yg=="),
        textBlock("Images from failed tool call snapshot (third):"),
        wireImage("ZA=="),
      ],
    };
    for (const laterTurns of [
      [],
      [assistantMessage(model, [textBlock("done")]), userMessage("continue")],
    ]) {
      const { payload } = await captureAnthropicRequest(profile, {
        model,
        cacheRetention: "none",
        context: { messages: [...messages, ...laterTurns] },
      });
      expect(payload.messages).toMatchObject([
        { role: "user" },
        { role: "assistant" },
        expectedTurn,
        ...laterTurns.map(({ role }) => ({ role })),
      ]);
    }
    expect(messages).toEqual(original);
  },
);

it("bounds normalized images across all messages in each request", async () => {
  estimate.mockReturnValue(16 * 1024 * 1024);
  for (let request = 0; request < 2; request++) {
    await expect(build(Array.from({ length: 4 }, () => message))).resolves.toMatchObject({
      params: { messages: expect.any(Array) },
    });
  }
  expect(estimate).toHaveBeenCalledTimes(8);
  await expect(build(Array.from({ length: 5 }, () => message))).rejects.toThrow(
    "64 MB aggregate decoded safety limit",
  );
});

it("rejects oversized output from an embedding host", async () => {
  estimate.mockImplementation((data: string) => (data === "expanded" ? 64 * 1024 * 1024 + 1 : 1));
  configureAiTransportHost({
    normalizeAnthropicInlineContentBlocks: async () => [{ ...image, data: "expanded" }],
  });
  await expect(build([message])).rejects.toThrow("64 MB aggregate decoded safety limit");
});

it("normalizes image batches incrementally and preserves text order", async () => {
  estimate.mockReturnValue(1);
  const sizes: number[] = [];
  configureAiTransportHost({
    normalizeAnthropicInlineContentBlocks: async (content) => {
      sizes.push(content.length);
      return [...content];
    },
  });
  const text = { type: "text" as const, text: "between" };
  const content = [image, text, { ...image, mimeType: "image/png" }];
  const { params } = await build([{ ...message, content }]);
  expect(sizes).toEqual([1, 1]);
  expect(params.messages[0]?.content).toEqual([
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "image" } },
    { type: "text", text: "between" },
    {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "image" },
      cache_control: { type: "ephemeral" },
    },
  ]);
});
