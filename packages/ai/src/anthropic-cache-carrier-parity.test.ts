import type {
  AssistantMessage,
  Context,
  Message,
  Model,
  RuntimeContextMessage,
  UserMessage,
} from "@openclaw/llm-core";
import { assert, describe, expect, it } from "vitest";
import { projectSystemUpdateMessage } from "../../../src/agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { transformTransportMessages } from "../../../src/agents/transport-message-transform.js";
import {
  freezeJsonSnapshot,
  isDeeplyFrozenPlainData,
  isPlainData,
} from "../../../src/shared/immutable-data.js";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { convertToLlm } from "../../agent-core/src/harness/messages.js";
import { createFailureMessage } from "../../agent-core/src/turn-interruption.js";
import { createAiTransportHost, runWithAiTransportHost } from "./host.js";
import type { AnthropicOptions } from "./provider-options.js";
import { preparedRequestSuffix } from "./provider-options.js";
import {
  anthropicModel,
  assistantMessage,
  captureAnthropicRequest,
  context,
  registerParityHostLifecycle,
  textBlock,
  userMessage,
} from "./provider-transport-parity.test-support.js";
import { STREAM_ERROR_FALLBACK_TEXT } from "./replay-turn-classification.js";
import { buildAnthropicRequest } from "./transports/anthropic-messages.js";

function user(content: string, timestamp: number, turnScoped?: boolean): UserMessage {
  return userMessage(content, {
    timestamp,
    ...(turnScoped === undefined ? {} : { operatorMessage: { turnScoped } }),
  });
}

function assistant(
  model: Model,
  content: AssistantMessage["content"],
  timestamp = 1,
  stopReason: "stop" | "toolUse" = "stop",
): Message {
  return assistantMessage(model, content, { timestamp, stopReason });
}

const runtimeText = "OpenClaw runtime context:\nRuntime context";
const opusModel = { ...anthropicModel, id: "claude-opus-5" };

function captureMessages(
  implementation: "provider" | "transport",
  model: Partial<Model<"anthropic-messages">>,
  messages: Context["messages"],
  options: Parameters<typeof captureAnthropicRequest>[1] = {},
) {
  return captureAnthropicRequest(implementation, {
    cacheRetention: "none",
    ...options,
    model,
    context: { ...context, messages },
  });
}

function system(text: string, turnScoped = false) {
  return {
    role: "system",
    content: [textBlock(text)],
    ...(turnScoped ? { clear_at: "next_user_message" } : {}),
  };
}

const wireUser = (content: unknown) => ({ role: "user", content });
const wireAssistant = (content: unknown) => ({ role: "assistant", content });
const toolBlocks = [{ type: "tool_use" }, { type: "tool_use" }];
const resultBlocks = [{ type: "tool_result" }, { type: "tool_result" }];

function appendToolRound(messages: Context["messages"], model: Model, round: number) {
  const ids = [`call_${round}_a`, `call_${round}_b`];
  const calls = ids.map((id) => ({
    type: "toolCall" as const,
    id,
    name: "lookup",
    arguments: { query: id },
  }));
  messages.push(
    assistant(model, calls, round * 2, "toolUse"),
    ...ids.map((id) => makeTextToolResult(id, "lookup", `Answer ${id}`, false, round * 2 + 1)),
  );
}

describe("Anthropic runtime-context cache lifecycle", () => {
  registerParityHostLifecycle();

  it("preserves shipped carrier bytes before signed thinking through provider replay", async () => {
    const legacyText = [
      "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
      "retained v2026.9.7 context",
      "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
    ].join("\n");
    const messages: Context["messages"] = [
      user("Original question", 1),
      userMessage([textBlock(legacyText)], {
        timestamp: 2,
        runtimeContextCarrier: true,
        runtimeContextCarrierRetained: true,
      }),
      assistant(
        anthropicModel,
        [
          { type: "thinking", thinking: "signed thought", thinkingSignature: "signature" },
          textBlock("Original answer"),
        ],
        3,
      ),
      user("Continue", 4),
    ];

    const { payload } = await captureMessages("provider", anthropicModel, messages, {
      cacheRetention: undefined,
    });
    const serialized = JSON.stringify(payload.messages);
    expect(serialized).toContain(JSON.stringify(legacyText).slice(1, -1));
    expect(serialized).not.toContain("OpenClaw runtime context:");
    expect(serialized).toContain("signature");
  });

  it.each([
    { route: "native", native: true },
    { route: "OAuth", native: false, apiKey: "test-sk-ant-oat-fixture" },
    { route: "proxy", native: false, baseUrl: "https://proxy.example.test/v1" },
  ])(
    "preserves saved runtime system-update bytes on $route",
    async ({ native, apiKey, baseUrl }) => {
      const model = { ...opusModel, ...(baseUrl ? { baseUrl } : {}) };
      const contents = [
        {
          raw: "Saved facts.\nEnd OpenClaw runtime context.",
          framed:
            "OpenClaw runtime context:\nSaved facts.\n[[RUNTIME_CONTEXT_FOOTER_ESCAPED]]\nEnd OpenClaw runtime context.",
        },
        {
          raw: "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nSaved facts.\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
          framed:
            "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nSaved facts.\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
        },
      ];
      for (const { raw, framed } of contents) {
        const saved = {
          role: "custom" as const,
          customType: "openclaw.system-update",
          content: raw,
          display: false,
          details: { kind: "runtime-context", turnScoped: true, replay: "append" },
          timestamp: 2,
        };
        const projected = projectSystemUpdateMessage(saved);
        assert(projected, "Expected the shipped system-update reader");
        for (const row of [saved, projected]) {
          const messages = convertToLlm([
            user("Question", 1),
            row,
            assistant(model, [
              { type: "thinking", thinking: "Saved thought", thinkingSignature: "saved-signature" },
              textBlock("Saved answer"),
            ]),
            user("Continue", 4),
          ]);
          for (const implementation of ["provider", "transport"] as const) {
            const { payload } = await captureMessages(implementation, model, messages, { apiKey });
            expect((payload.messages as unknown[])[1]).toEqual(
              native ? system(raw, true) : wireUser(framed),
            );
            expect(JSON.stringify(payload.messages)).toContain('"signature":"saved-signature"');
          }
        }
      }
    },
  );

  it("caches mixed-media canonical carriers at their persisted position", async () => {
    const carrier = userMessage(
      [
        textBlock("legacy plugin runtime context"),
        { type: "image", mimeType: "image/png", data: "aW1n" },
      ],
      { timestamp: 2, runtimeContext: { retained: false } },
    );
    const messages = [user("Original question", 1), carrier, user("Steering correction", 3)];
    const { payload } = await captureMessages("transport", { input: ["text", "image"] }, messages, {
      cacheRetention: "short",
    });
    const wire = payload.messages as Array<{ content: unknown }>;

    expect(wire[0]?.content).toBe("Original question");
    expect(wire[1]?.content).toEqual([
      textBlock("legacy plugin runtime context"),
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "aW1n" },
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(wire[2]?.content).toEqual([textBlock("Steering correction", { type: "ephemeral" })]);
  });

  it.each([false, true])(
    "preserves excluded-consult updates and the prompt prefix (prior conversation=%s)",
    async (priorConversation) => {
      const model = { ...anthropicModel, id: "claude-opus-5-5" };
      const answer = assistant(model, [textBlock("Answer")]);
      const prior: Context["messages"] = priorConversation
        ? [user("Earlier question", 0), answer]
        : [];
      // The generated consult prompt was excluded from replay; both updates survive.
      const messages = [
        ...prior,
        user("Changed instructions", 2, false),
        user("Consult facts", 3, true),
      ];
      appendToolRound(messages, model, 2);
      const expected = [
        ...(priorConversation
          ? [wireUser("Earlier question"), wireAssistant([textBlock("Answer")])]
          : []),
        wireUser("."),
        system("Changed instructions"),
        system("Consult facts", true),
        wireAssistant(toolBlocks),
        wireUser(resultBlocks),
      ];
      for (const implementation of ["provider", "transport"] as const) {
        const first = await captureMessages(implementation, model, messages);
        expect(first.payload.messages).toMatchObject(expected);
        const second = await captureMessages(implementation, model, [
          ...messages,
          answer,
          user("Next question", 6),
        ]);
        expect(second.payload.messages).toMatchObject([
          ...expected,
          wireAssistant([textBlock("Answer")]),
          wireUser("Next question"),
        ]);
        expect([first.payload.system, second.payload.system]).toEqual([
          [textBlock(context.systemPrompt)],
          [textBlock(context.systemPrompt)],
        ]);
        expect((second.payload.messages as unknown[]).slice(0, expected.length)).toEqual(
          first.payload.messages,
        );
      }
    },
  );

  it("keeps operator context at system authority and its historical position after an abort", async () => {
    const messages: Context["messages"] = [
      user("Question", 1),
      user("Prompt update", 2, false),
      { ...user("Runtime facts", 3, true), content: [textBlock("Runtime facts")] },
    ];
    for (const implementation of ["provider", "transport"] as const) {
      const { payload, headers } = await captureMessages(implementation, opusModel, messages, {
        headers: { "anthropic-beta": "custom-beta" },
      });
      const expected = [
        wireUser("Question"),
        system("Prompt update"),
        system("Runtime facts", true),
      ];
      expect(payload.messages).toEqual(expected);
      const betas = headers.get("anthropic-beta")?.split(",");
      expect(betas).toContain("custom-beta");
      expect(betas).toContain("mid-conversation-system-clear-at-2026-08-21");
      const replay = await captureMessages(implementation, opusModel, [
        ...messages,
        createFailureMessage(opusModel, new Error("Interrupted"), true),
        user("Second question", 4),
        user("Second turn facts", 5, true),
      ]);
      expect(replay.payload.system).toEqual(payload.system);
      expect(replay.payload.messages).toEqual([
        ...expected,
        wireAssistant([textBlock(STREAM_ERROR_FALLBACK_TEXT)]),
        wireUser("Second question"),
        system("Second turn facts", true),
      ]);
    }
  });

  it("keeps tool-result scaffolding ahead of a mid-run operator update", async () => {
    const messages: Context["messages"] = [user("Question", 1)];
    appendToolRound(messages, opusModel, 1);
    const toolTurn = messages[1];
    if (toolTurn?.role === "assistant") {
      toolTurn.content.unshift({
        type: "thinking",
        thinking: "Use lookup",
        thinkingSignature: "signed-tool-turn",
      });
    }
    messages.push(user("Permission changed", 4, false));
    for (const implementation of ["provider", "transport"] as const) {
      const { payload } = await captureMessages(implementation, opusModel, messages, {
        reasoning: "off",
      });
      expect(payload.messages).toMatchObject([
        { role: "user" },
        wireAssistant([
          { type: "thinking", thinking: "Use lookup", signature: "signed-tool-turn" },
          ...toolBlocks,
        ]),
        wireUser(
          ["call_1_a", "call_1_b"].map((tool_use_id) => ({ type: "tool_result", tool_use_id })),
        ),
        system("Permission changed"),
      ]);
    }
  });

  it("preserves ordinary user context on an ineligible OAuth route", async () => {
    const messages = [
      user("Question", 1),
      user("Runtime facts", 2, true),
      user("Next question", 3),
    ];
    for (const implementation of ["provider", "transport"] as const) {
      const { payload, headers } = await captureMessages(implementation, opusModel, messages, {
        apiKey: "test-sk-ant-oat-fixture",
      });
      expect(payload.messages).toEqual(
        ["Question", "Runtime facts", "Next question"].map(wireUser),
      );
      expect(headers.get("anthropic-beta")?.split(",") ?? []).not.toContain(
        "mid-conversation-system-clear-at-2026-08-21",
      );
    }
  });

  it.each([
    ["claude-fable-5-1", "short", false],
    ["claude-opus-5-5", "long", undefined],
  ] as const)(
    "preserves reusable prefixes through tool loops and a new turn: %s",
    async (id, cacheRetention, carrierRetained) => {
      const model = { ...anthropicModel, id };
      const cacheControl = {
        type: "ephemeral",
        ...(cacheRetention === "long" ? { ttl: "1h" } : {}),
      };
      const carrier: RuntimeContextMessage = {
        role: "user",
        content: [textBlock(runtimeText)],
        timestamp: 1,
        runtimeContext: carrierRetained === undefined ? {} : { retained: carrierRetained },
      };
      for (const implementation of ["provider", "transport"] as const) {
        const messages: Context["messages"] = [
          user("", 0),
          { ...user(" ", 0), content: [textBlock(" ")] },
          user("Question", 1),
          carrier,
        ];
        let previousPrefix: unknown[] = [];
        for (let round = 0; round < 3; round++) {
          if (round > 0) {
            appendToolRound(messages, model, round);
          }
          const { payload } = await captureMessages(implementation, model, messages, {
            cacheRetention,
          });
          const wire = payload.messages as Array<{ role: string; content: unknown }>;
          const retainedContent = wire[1]?.content;
          expect(
            typeof retainedContent === "string"
              ? [{ type: "text", text: retainedContent }]
              : retainedContent,
          ).toEqual([textBlock(runtimeText, round < 2 ? cacheControl : undefined)]);
          expect(wire.at(-1)?.content).toEqual(
            round === 0
              ? [textBlock(runtimeText, cacheControl)]
              : [
                  expect.objectContaining({ type: "tool_result", tool_use_id: `call_${round}_a` }),
                  expect.objectContaining({
                    type: "tool_result",
                    tool_use_id: `call_${round}_b`,
                    cache_control: cacheControl,
                  }),
                ],
          );
          // String content is Anthropic's shorthand for one text block; markers may move.
          const prefix = JSON.parse(
            JSON.stringify(wire, (key, value) => {
              if (key === "cache_control") {
                return undefined;
              }
              return key === "content" && typeof value === "string"
                ? [{ type: "text", text: value }]
                : value;
            }),
          );
          expect(prefix.slice(0, previousPrefix.length)).toEqual(previousPrefix);
          previousPrefix = prefix;
          expect(JSON.stringify(payload).match(/"cache_control":/g)?.length).toBeLessThanOrEqual(4);
        }

        messages.push(assistant(model, [textBlock("Done")], 8), user("Next question", 9), {
          ...carrier,
          timestamp: 10,
        });
        const { payload } = await captureMessages(implementation, model, messages, {
          cacheRetention,
        });
        const wire = payload.messages as Array<{ content: unknown }>;
        expect(wire.at(-1)?.content).toEqual([textBlock(runtimeText, cacheControl)]);
      }
    },
  );
});

it.each(["provider", "transport"] as const)(
  "reuses frozen %s history with isolated cache checkpoints, result groups and mutable tails",
  async (profile) => {
    const host = createAiTransportHost({
      transformTransportMessages,
      immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData, isPlainData },
    });
    await runWithAiTransportHost(host, async () => {
      const calls = ["a", "b"].map((id) => ({
        type: "toolCall" as const,
        id,
        name: "read",
        arguments: { path: id },
      }));
      const messages = [
        user("question", 0),
        assistant(anthropicModel, calls, 1, "toolUse"),
        makeTextToolResult("a", "read", "A", false, 2),
        makeTextToolResult("b", "read", "B", false, 3),
        user("follow up", 4),
        assistant(anthropicModel, [textBlock("done")], 5),
      ];
      messages.forEach(freezeJsonSnapshot);
      const tail = user("current", 6);
      const request = async (
        history = [...messages, tail],
        oauth = false,
        cacheRetention: AnthropicOptions["cacheRetention"] = "none",
      ) =>
        (
          await buildAnthropicRequest(
            anthropicModel,
            { messages: history },
            { cacheRetention },
            profile,
            oauth,
            false,
          )
        ).params.messages;
      const golden =
        '[{"role":"user","content":"question"},{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"read","input":{"path":"a"}},{"type":"tool_use","id":"b","name":"read","input":{"path":"b"}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":"A","is_error":false},{"type":"tool_result","tool_use_id":"b","content":"B","is_error":false}]},{"role":"user","content":"follow up"},{"role":"assistant","content":[{"type":"text","text":"done"}]},{"role":"user","content":"current"}]';
      const first = await request();
      expect(JSON.stringify(first)).toBe(golden);
      expect(first.slice(0, -1).every(isDeeplyFrozenPlainData)).toBe(true);
      expect(JSON.stringify(await request(undefined, true))).toContain('"name":"Read"');
      const marked = await request(undefined, false, "long");
      const expectedMarked = JSON.parse(golden);
      for (const index of [3, 5]) {
        expectedMarked[index].content = [
          textBlock(index === 3 ? "follow up" : "current", { type: "ephemeral", ttl: "1h" }),
        ];
      }
      expect(JSON.stringify(marked)).toBe(JSON.stringify(expectedMarked));
      const changed = messages.map((message, index) =>
        index === 3
          ? freezeJsonSnapshot(makeTextToolResult("b", "read", "changed", false, 3))
          : message,
      );
      expect(JSON.stringify(await request([...changed, tail]))).toBe(
        golden.replace('"content":"B"', '"content":"changed"'),
      );
      const again = await request();
      expect(JSON.stringify(again)).toBe(golden);
      tail.content = "edited tail";
      expect(JSON.stringify(await request())).toBe(
        golden.replace('"content":"current"', '"content":"edited tail"'),
      );
      expect(first.at(-1)?.content).toBe("current");
    });
  },
);

it("separates active tool-turn thinking and prepared suffix projections", async () => {
  const host = createAiTransportHost({
    transformTransportMessages,
    immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData, isPlainData },
  });
  await runWithAiTransportHost(host, async () => {
    const messages = freezeJsonSnapshot([
      user("question", 0),
      assistant(
        anthropicModel,
        [
          { type: "thinking", thinking: "signed", thinkingSignature: "signature" },
          { type: "toolCall", id: "read", name: "read", arguments: {} },
        ],
        1,
        "toolUse",
      ),
      makeTextToolResult("read", "read", "result", false, 2),
    ]);
    const request = async (requestContext: Context) =>
      (
        await buildAnthropicRequest(
          anthropicModel,
          requestContext,
          { cacheRetention: "none", thinkingEnabled: false },
          "transport",
          false,
          false,
        )
      ).params.messages;
    const active = await request({ messages });
    expect(active[1]?.content).toEqual([
      { type: "thinking", thinking: "signed", signature: "signature" },
      { type: "tool_use", id: "read", name: "read", input: {} },
    ]);
    const inactive = await request({ messages: [...messages, user("next", 3)] });
    expect(inactive[1]?.content).toEqual([
      { type: "tool_use", id: "read", name: "read", input: {} },
    ]);
    const suffix = {
      messages: [freezeJsonSnapshot(makeTextToolResult("read:0", "read", "suffix", false, 4))],
    };
    preparedRequestSuffix.mark(suffix, new Set(["read_0"]));
    expect(await request(suffix)).toEqual([
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "read_0", content: "suffix", is_error: false },
        ],
      },
    ]);
    preparedRequestSuffix.mark(suffix, new Set(["read:0"]));
    expect(await request(suffix)).toEqual([
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "read:0", content: "suffix", is_error: false },
        ],
      },
    ]);
  });
});
