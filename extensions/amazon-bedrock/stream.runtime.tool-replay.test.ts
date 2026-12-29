import {
  BedrockRuntimeClient,
  ConversationRole,
  StopReason as BedrockStopReason,
} from "@aws-sdk/client-bedrock-runtime";
import { runSplitToolResponse } from "openclaw/plugin-sdk/provider-test-contracts";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BedrockOptions } from "./bedrock-options.js";
import { bedrockModel, streamEvents } from "./bedrock.test-support.js";
import { streamSimpleBedrock } from "./stream.runtime.js";

async function captureCommandInput(
  model: Parameters<typeof streamSimpleBedrock>[0],
  context: Parameters<typeof streamSimpleBedrock>[1],
  options: BedrockOptions = {},
  validateRequest?: (input: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
  const response = {
    $metadata: { httpStatusCode: 200 },
    stream: streamEvents([
      { messageStart: { role: ConversationRole.ASSISTANT } },
      { messageStop: { stopReason: BedrockStopReason.END_TURN } },
    ]),
  };
  const send = vi.spyOn(BedrockRuntimeClient.prototype, "send");
  if (validateRequest) {
    send.mockImplementation((command) => {
      const input = (command as unknown as { input?: Record<string, unknown> }).input;
      if (!input) {
        throw new Error("expected ConverseStreamCommand input");
      }
      validateRequest(input);
      return response as never;
    });
  } else {
    send.mockResolvedValue(response as never);
  }
  const result = await streamSimpleBedrock(model, context, options as never).result();
  if (validateRequest && result.stopReason !== "stop") {
    throw new Error(
      `Bedrock request fixture rejected replay: ${result.errorMessage ?? result.stopReason}`,
    );
  }
  const command = send.mock.calls.at(-1)?.[0] as { input?: Record<string, unknown> } | undefined;
  if (!command?.input) {
    throw new Error("expected ConverseStreamCommand input");
  }
  return command.input;
}

function findToolUse(input: Record<string, unknown>) {
  const messages = input.messages as Array<{
    content?: Array<{ toolUse?: { input?: unknown } }>;
  }>;
  return messages.flatMap((message) => message.content ?? []).find((block) => block.toolUse)
    ?.toolUse;
}

function expectObjectToolUseInput(input: Record<string, unknown>): void {
  const toolInput = findToolUse(input)?.input;
  expect(toolInput).toEqual(expect.any(Object));
  expect(Array.isArray(toolInput)).toBe(false);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Bedrock tool-result replay", () => {
  const replayTools = [
    {
      name: "inspect",
      description: "Inspect",
      parameters: { type: "object", properties: {} },
    },
  ];

  it("sends the split response before its result in Converse", async () => {
    const [, continuation, followup] = await runSplitToolResponse(false);
    const model = bedrockModel({});
    const tools = [
      { name: "lookup", description: "Look up a counter", parameters: Type.Object({}) },
    ];
    const expected = [
      { role: "user", content: [{ text: "Check the counter." }] },
      {
        role: "assistant",
        content: [
          { text: "Checking the counter." },
          { toolUse: { toolUseId: "lookup_1", name: "lookup", input: {} } },
          { text: "The counter might be closed." },
        ],
      },
      {
        role: "user",
        content: [{ toolResult: { toolUseId: "lookup_1", content: [{ text: "lookup result" }] } }],
      },
    ];
    for (const [index, messages] of [continuation!, followup!].entries()) {
      const saved = structuredClone(messages);
      const input = await captureCommandInput(model, { messages, tools });
      expect
        .soft(input.messages)
        .toMatchObject(
          index === 0
            ? expected
            : [
                ...expected,
                { role: "assistant", content: [{ text: "Counter B is open." }] },
                { role: "user", content: [{ text: "Where is it?" }] },
              ],
        );
      expect(messages).toEqual(saved);
    }
  });

  it("drops model-bound opaque reasoning when switching between Claude models", async () => {
    const input = await captureCommandInput(
      bedrockModel({
        id: "anthropic.claude-sonnet-4-5-20250929-v1:0",
        name: "Claude Sonnet 4.5",
      }),
      {
        messages: [
          {
            role: "assistant",
            api: "bedrock-converse-stream",
            provider: "amazon-bedrock",
            model: "anthropic.claude-haiku-4-5-20251001-v1:0",
            content: [
              {
                type: "thinking",
                thinking: "[Reasoning redacted]",
                thinkingSignature: "3q2+7w==",
                redacted: true,
              },
              { type: "text", text: "Safe visible response" },
            ],
          },
        ],
      } as never,
    );

    expect(input.messages).toMatchObject([{ content: [{ text: "Safe visible response" }] }]);
  });

  it("replays unsupported audio attachments as their canonical text placeholder", async () => {
    const input = await captureCommandInput(bedrockModel({ input: ["text", "image"] }), {
      messages: [
        {
          role: "toolResult",
          toolCallId: "call_audio",
          toolName: "listen",
          content: [{ type: "audio", mimeType: "audio/wav", data: "YXVkaW8=" }],
          isError: false,
        },
      ],
      tools: replayTools,
    } as never);
    const messages = input.messages as Array<Record<string, unknown>>;

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: ConversationRole.USER,
      content: [
        {
          toolResult: {
            toolUseId: "call_audio",
            content: [{ text: "(see attached audio)" }],
          },
        },
      ],
    });
  });

  it("drops payload-less image husks from consecutive tool results", async () => {
    const input = await captureCommandInput(bedrockModel({ input: ["text", "image"] }), {
      messages: [
        {
          role: "toolResult",
          toolCallId: "call_husk",
          toolName: "screenshot",
          content: [{ type: "image", mimeType: "image/png", data: "" }],
          isError: false,
        },
        {
          role: "toolResult",
          toolCallId: "call_text",
          toolName: "read",
          content: [{ type: "text", text: "actual tool output" }],
          isError: false,
        },
      ],
      tools: replayTools,
    } as never);
    const messages = input.messages as Array<Record<string, unknown>>;

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: ConversationRole.USER,
      content: [
        { toolResult: { toolUseId: "call_husk", content: [{ text: "(no output)" }] } },
        { toolResult: { toolUseId: "call_text", content: [{ text: "actual tool output" }] } },
      ],
    });
    expect(JSON.stringify(messages)).not.toContain('"image"');
    expect(JSON.stringify(messages)).not.toContain("see attached image");
  });
});

describe("Bedrock assistant tool-use replay", () => {
  const replayContext = (argumentsValue: unknown) =>
    ({
      messages: [
        {
          role: "assistant",
          provider: "amazon-bedrock",
          api: "bedrock-converse-stream",
          model: "amazon.nova-micro-v1:0",
          content: [
            {
              type: "toolCall",
              id: "call_replay",
              name: "read",
              arguments: argumentsValue,
            },
          ],
          timestamp: 0,
        },
        {
          role: "toolResult",
          toolCallId: "call_replay",
          toolName: "read",
          content: [{ type: "text", text: "existing result" }],
          isError: false,
          timestamp: 1,
        },
        { role: "user", content: "continue", timestamp: 2 },
      ],
      tools: [
        {
          name: "read",
          description: "Read a file",
          parameters: { type: "object", properties: {} },
        },
      ],
    }) as never;

  it.each(['{"path":'])(
    "normalizes invalid stored arguments %j at the Bedrock request boundary",
    async (malformedArguments) => {
      const context = replayContext(malformedArguments);
      const originalContext = JSON.stringify(context);
      const input = await captureCommandInput(
        bedrockModel({}),
        context,
        {},
        expectObjectToolUseInput,
      );
      expect(findToolUse(input)?.input).toEqual({});
      expect(JSON.stringify(context)).toBe(originalContext);
    },
  );
});

describe("Bedrock tool-free tool history", () => {
  const settledTurnContext = () =>
    ({
      messages: [
        { role: "user", content: "Post the deploy note to #general.", timestamp: 0 },
        {
          role: "assistant",
          provider: "amazon-bedrock",
          api: "bedrock-converse-stream",
          model: "amazon.nova-micro-v1:0",
          content: [
            {
              type: "toolCall",
              id: "call_send",
              name: "message",
              arguments: { channel: "#general", text: "Deploy done" },
            },
          ],
          timestamp: 1,
        },
        {
          role: "toolResult",
          toolCallId: "call_send",
          toolName: "message",
          content: [{ type: "text", text: "Delivered to #general" }],
          isError: false,
          timestamp: 2,
        },
        { role: "user", content: "Summarize what was done.", timestamp: 3 },
      ],
      tools: [],
    }) as never;

  it.each([
    { toolChoice: undefined, tools: [] },
    {
      toolChoice: "none" as const,
      tools: [
        {
          name: "message",
          description: "Send a message",
          parameters: { type: "object", properties: {} },
        },
      ],
    },
  ])(
    "represents completed tool history as text when the request omits toolConfig ($toolChoice)",
    async ({ toolChoice, tools }) => {
      const context = settledTurnContext() as { tools: unknown[] };
      context.tools = tools;
      const input = await captureCommandInput(
        bedrockModel({}),
        context as never,
        toolChoice === undefined ? {} : { toolChoice },
      );
      expect(input.toolConfig).toBeUndefined();
      const messages = input.messages as Array<{
        role: string;
        content?: Array<Record<string, unknown>>;
      }>;
      const blocks = messages.flatMap((message) => message.content ?? []);
      expect(blocks.some((block) => "toolUse" in block || "toolResult" in block)).toBe(false);
      const assistant = messages.find((message) => message.role === ConversationRole.ASSISTANT);
      expect(assistant?.content).toEqual([
        { text: '[Assistant tool call]: message({"channel":"#general","text":"Deploy done"})' },
      ]);
      const toolEvidence = messages.find((message) =>
        message.content?.some(
          (block) => typeof block.text === "string" && block.text.includes("Delivered to #general"),
        ),
      );
      expect(toolEvidence?.role).toBe(ConversationRole.USER);
      expect(toolEvidence?.content).toEqual([
        { text: "[Tool result: message]:" },
        { text: "Delivered to #general" },
      ]);
    },
  );
});
