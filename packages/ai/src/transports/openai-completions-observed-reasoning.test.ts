import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
} from "../../../../test/helpers/gateway-integration-fixtures.js";
import type { AssistantMessage, Context } from "../types.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { makeCompletionsModel } from "./openai-completions.test-support.js";

type Reply = {
  status?: number;
  error?: string;
  param?: string;
  reasoning?: [string, string];
  usageFirst?: boolean;
  deltas?: Record<string, unknown>[];
  cut?: boolean;
  text: string;
};

let baseUrl = "";
let replies: Reply[] = [];
let bodies: string[] = [];

function writeReply(response: ServerResponse, reply: Reply) {
  if (reply.status) {
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        error: { message: reply.error, type: "invalid_request_error", param: reply.param },
      }),
    );
    return;
  }
  const deltas: Record<string, unknown>[] = [
    ...(reply.usageFirst ? [{ role: "assistant" }] : []),
    ...(reply.reasoning ? [{ role: "assistant", [reply.reasoning[0]]: reply.reasoning[1] }] : []),
    ...(reply.deltas ?? []),
    { content: reply.text },
  ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const [index, delta] of deltas.entries()) {
    const finish = index === deltas.length - 1 ? "stop" : null;
    if (reply.cut && finish) {
      response.destroy();
      return;
    }
    response.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-observed",
        object: "chat.completion.chunk",
        created: 1,
        model: "qwen-local",
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(reply.usageFirst && index === 0
          ? {
              usage: {
                prompt_tokens: 1,
                completion_tokens: 3,
                completion_tokens_details: { reasoning_tokens: 3 },
              },
            }
          : {}),
      })}\n\n`,
    );
  }
  response.end("data: [DONE]\n\n");
}

const server = createServer((request, response) => {
  void readRequestText(request).then((body) => {
    bodies.push(body);
    writeReply(response, replies.shift() ?? { text: "ok" });
  });
});

beforeAll(async () => {
  baseUrl = `${await listenLoopback(server)}/v1`;
});

afterAll(async () => {
  await closeHttpServer(server);
});

beforeEach(() => {
  replies = [];
  bodies = [];
});

function customModel(reasoning: "unset" | boolean) {
  const model = makeCompletionsModel({
    id: "qwen-local",
    provider: "local-vllm",
    baseUrl,
    reasoning: reasoning === true,
  });
  return reasoning === "unset"
    ? Object.assign(model, { reasoningSource: "default" as const })
    : model;
}

async function turn(
  model: ReturnType<typeof customModel>,
  messages: Context["messages"],
  sessionId = "session-a",
): Promise<AssistantMessage> {
  const stream = await createOpenAICompletionsTransportStreamFn()(
    model,
    { systemPrompt: "You are terse.", messages },
    { apiKey: randomUUID(), sessionId },
  );
  return stream.result();
}

function recorded(
  content: AssistantMessage["content"],
  route: Pick<AssistantMessage, "api" | "provider" | "model"> = {
    api: "openai-completions",
    provider: "local-vllm",
    model: "qwen-local",
  },
): AssistantMessage {
  return {
    role: "assistant",
    content,
    ...route,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

function withAssistant(...assistants: AssistantMessage[]): Context["messages"] {
  return assistants
    .flatMap((assistant, index) => [
      { role: "user" as const, content: `turn ${index}`, timestamp: index },
      assistant,
    ])
    .concat({ role: "user", content: "next", timestamp: 99 });
}

function assistantMessages(body = '{"messages":[]}'): Record<string, unknown>[] {
  const parsed = JSON.parse(body) as { messages: Record<string, unknown>[] };
  return parsed.messages.filter((message) => message.role === "assistant");
}

async function twoTurns(model: ReturnType<typeof customModel>) {
  const first = await turn(model, [{ role: "user", content: "first", timestamp: 1 }]);
  await turn(model, [
    { role: "user", content: "first", timestamp: 1 },
    first,
    { role: "user", content: "second", timestamp: 2 },
  ]);
  return first;
}

it.each(["reasoning", "reasoning_content"])(
  "keeps %s streamed by an endpoint without a reasoning setting and echoes it unchanged",
  async (field) => {
    replies = [{ reasoning: [field, "plan: answer briefly"], text: "one" }, { text: "two" }];
    const first = await twoTurns(customModel("unset"));

    expect(first.content).toContainEqual({
      type: "thinking",
      thinking: "plan: answer briefly",
      thinkingSignature: field,
    });
    const [assistant] = assistantMessages(bodies[1]);
    expect(assistant).toMatchObject({ [field]: "plan: answer briefly", content: "one" });
    expect(Object.keys(assistant ?? {}).filter((key) => key.startsWith("reasoning"))).toEqual([
      field,
    ]);
    const request = JSON.parse(bodies[1] ?? "{}") as Record<string, unknown> & {
      messages: { role: string }[];
    };
    expect(request.messages[0]?.role).toBe("system");
    expect(request).not.toHaveProperty("reasoning_effort");
  },
);

it("still drops streamed reasoning when reasoning is explicitly false", async () => {
  replies = [{ reasoning: ["reasoning", "plan"], text: "one" }, { text: "two" }];
  const first = await twoTurns(customModel(false));

  expect(first.content.some((block) => block.type === "thinking")).toBe(false);
  expect(Object.keys(assistantMessages(bodies[1])[0] ?? {})).toEqual(["role", "content"]);
});

it("sends byte-identical requests when the endpoint streams no reasoning", async () => {
  await twoTurns(customModel(false));
  const explicitFalse = bodies;
  bodies = [];
  await twoTurns(customModel("unset"));

  expect(bodies).toEqual(explicitFalse);
});

it("resends once without the echoed field when a 400 names it, then stops echoing", async () => {
  const model = customModel("unset");
  replies = [
    { reasoning: ["reasoning", "plan"], text: "one" },
    { status: 400, error: "property 'reasoning' is unsupported", text: "" },
    { text: "two" },
    { text: "three" },
  ];
  const first = await turn(model, [{ role: "user", content: "first", timestamp: 1 }], "session-b");
  const history: Context["messages"] = [
    { role: "user", content: "first", timestamp: 1 },
    first,
    { role: "user", content: "second", timestamp: 2 },
  ];
  const second = await turn(model, history, "session-b");
  await turn(
    model,
    [...history, second, { role: "user", content: "third", timestamp: 3 }],
    "session-b",
  );

  expect(second.stopReason).toBe("stop");
  expect(bodies).toHaveLength(4);
  expect(assistantMessages(bodies[1])[0]).toHaveProperty("reasoning", "plan");
  expect(assistantMessages(bodies[2])[0]).not.toHaveProperty("reasoning");
  expect(assistantMessages(bodies[3]).some((message) => "reasoning" in message)).toBe(false);
});

it("does not resend on a 400 that does not name the echoed field", async () => {
  const model = customModel("unset");
  replies = [
    { reasoning: ["reasoning", "plan"], text: "one" },
    { status: 400, error: "unsupported parameter: reasoning_effort", text: "" },
  ];
  const first = await turn(model, [{ role: "user", content: "first", timestamp: 1 }], "session-c");
  const second = await turn(
    model,
    [
      { role: "user", content: "first", timestamp: 1 },
      first,
      { role: "user", content: "second", timestamp: 2 },
    ],
    "session-c",
  );

  expect(second.stopReason).toBe("error");
  expect(bodies).toHaveLength(2);
});

it("does not resend when a 400 says the echoed field is required", async () => {
  replies = [
    { status: 400, error: "reasoning_content is required on assistant messages", text: "" },
  ];
  const result = await turn(
    customModel("unset"),
    withAssistant(
      recorded([
        { type: "thinking", thinking: "plan", thinkingSignature: "reasoning_content" },
        { type: "text", text: "one" },
      ]),
    ),
    "session-required",
  );

  expect(result.stopReason).toBe("error");
  expect(bodies).toHaveLength(1);
});

it("keeps echoing when the resend without the field also fails", async () => {
  const history = withAssistant(
    recorded([
      { type: "thinking", thinking: "plan", thinkingSignature: "reasoning" },
      { type: "text", text: "one" },
    ]),
  );
  replies = [
    { status: 400, error: "unknown field: reasoning", text: "" },
    { status: 400, error: "context length exceeded", text: "" },
    { text: "two" },
  ];
  const failed = await turn(customModel("unset"), history, "session-failed-resend");
  await turn(customModel("unset"), history, "session-failed-resend");

  expect(failed.stopReason).toBe("error");
  expect(bodies).toHaveLength(3);
  expect(assistantMessages(bodies[2])[0]).toHaveProperty("reasoning", "plan");
});

it("drops only the rejected field when history mixes reasoning field names", async () => {
  replies = [
    { status: 400, error: "unrecognized property 'reasoning_content'", text: "" },
    { text: "two" },
  ];
  await turn(
    customModel("unset"),
    withAssistant(
      recorded([
        { type: "thinking", thinking: "old plan", thinkingSignature: "reasoning" },
        { type: "text", text: "one" },
      ]),
      recorded([
        { type: "thinking", thinking: "new plan", thinkingSignature: "reasoning_content" },
        { type: "text", text: "two" },
      ]),
    ),
    "session-mixed",
  );

  expect(bodies).toHaveLength(2);
  const [older, newer] = assistantMessages(bodies[1]);
  expect(older).toHaveProperty("reasoning", "old plan");
  expect(newer).not.toHaveProperty("reasoning_content");
});

it("signs reasoning that follows a usage-only reasoning chunk", async () => {
  replies = [{ usageFirst: true, reasoning: ["reasoning_content", "plan"], text: "one" }];
  const first = await turn(customModel("unset"), [
    { role: "user", content: "first", timestamp: 1 },
  ]);

  expect(first.content).toContainEqual({
    type: "thinking",
    thinking: "plan",
    thinkingSignature: "reasoning_content",
  });
});

it("does not resend when the same 400 also says a reasoning field is required", async () => {
  replies = [
    { status: 400, error: "reasoning is required; reasoning_content is unsupported", text: "" },
  ];
  const result = await turn(
    customModel("unset"),
    withAssistant(
      recorded([
        { type: "thinking", thinking: "old plan", thinkingSignature: "reasoning" },
        { type: "text", text: "one" },
      ]),
      recorded([
        { type: "thinking", thinking: "new plan", thinkingSignature: "reasoning_content" },
        { type: "text", text: "two" },
      ]),
    ),
    "session-clauses",
  );

  expect(result.stopReason).toBe("error");
  expect(bodies).toHaveLength(1);
});

it("does not resend when the 400 rejects a different dotted parameter", async () => {
  replies = [{ status: 400, error: "unsupported parameter: reasoning.effort", text: "" }];
  const result = await turn(
    customModel("unset"),
    withAssistant(
      recorded([
        { type: "thinking", thinking: "plan", thinkingSignature: "reasoning" },
        { type: "text", text: "one" },
      ]),
    ),
    "session-dotted",
  );

  expect(result.stopReason).toBe("error");
  expect(bodies).toHaveLength(1);
});

it("keeps each streamed field separate within one assistant turn", async () => {
  replies = [
    {
      reasoning: ["reasoning", "first"],
      deltas: [{ reasoning_content: "second" }],
      text: "one",
    },
    { text: "two" },
  ];
  await twoTurns(customModel("unset"));

  expect(assistantMessages(bodies[1])[0]).toMatchObject({
    reasoning: "first",
    reasoning_content: "second",
  });
});

it("does not resend when a structured parameter error says the field is required", async () => {
  replies = [
    {
      status: 400,
      error: "reasoning_content is required for this model",
      param: "messages.1.reasoning_content",
      text: "",
    },
  ];
  const result = await turn(
    customModel("unset"),
    withAssistant(
      recorded([
        { type: "thinking", thinking: "plan", thinkingSignature: "reasoning_content" },
        { type: "text", text: "one" },
      ]),
    ),
    "session-param-required",
  );

  expect(result.stopReason).toBe("error");
  expect(bodies).toHaveLength(1);
});

it("keeps plain reasoning streamed alongside structured details in one chunk", async () => {
  replies = [
    {
      deltas: [
        {
          reasoning_content: "plain plan",
          reasoning_details: [{ type: "reasoning.text", text: "plain plan" }],
        },
      ],
      text: "one",
    },
    { text: "two" },
  ];
  await twoTurns(customModel("unset"));

  expect(assistantMessages(bodies[1])[0]).toHaveProperty("reasoning_content", "plain plan");
});
it("does not capture structured reasoning details for a model without a reasoning setting", async () => {
  replies = [
    {
      deltas: [{ reasoning_details: [{ type: "reasoning.text", text: "detail secret" }] }],
      text: "one",
    },
  ];
  const first = await turn(customModel("unset"), [
    { role: "user", content: "first", timestamp: 1 },
  ]);

  expect(JSON.stringify(first.content)).not.toContain("secret");
});
it("converts captured reasoning to text on a model switch exactly like explicit reasoning", async () => {
  const other = makeCompletionsModel({
    id: "glm-local",
    provider: "other-vllm",
    baseUrl,
    reasoning: true,
  });
  const switchedRequest = async (source: ReturnType<typeof customModel>) => {
    replies = [{ reasoning: ["reasoning", "plan A"], text: "one" }, { text: "two" }];
    bodies = [];
    const first = await turn(source, [{ role: "user", content: "first", timestamp: 1 }]);
    await turn(other, [
      { role: "user", content: "first", timestamp: 1 },
      first,
      { role: "user", content: "second", timestamp: 2 },
    ]);
    return bodies[1];
  };
  const fromUnset = await switchedRequest(customModel("unset"));
  const fromExplicit = await switchedRequest(customModel(true));

  expect(fromUnset).toBe(fromExplicit);
  const [assistant] = assistantMessages(fromUnset);
  expect(Object.keys(assistant ?? {}).filter((key) => key.startsWith("reasoning"))).toEqual([]);
  expect(JSON.stringify(assistant)).toContain("plan A");
});

it("echoes only its own reasoning after switching back to the unset model", async () => {
  const unset = customModel("unset");
  const other = makeCompletionsModel({
    id: "glm-local",
    provider: "other-vllm",
    baseUrl,
    reasoning: true,
  });
  replies = [
    { reasoning: ["reasoning_content", "plan A"], text: "one" },
    { reasoning: ["reasoning", "plan B"], text: "two" },
    { text: "three" },
  ];
  const first = await turn(unset, [{ role: "user", content: "first", timestamp: 1 }]);
  const history: Context["messages"] = [
    { role: "user", content: "first", timestamp: 1 },
    first,
    { role: "user", content: "second", timestamp: 2 },
  ];
  const second = await turn(other, history);
  await turn(unset, [...history, second, { role: "user", content: "third", timestamp: 3 }]);

  const [own, foreign] = assistantMessages(bodies[2]);
  expect(own).toHaveProperty("reasoning_content", "plan A");
  expect(Object.keys(foreign ?? {}).filter((key) => key.startsWith("reasoning"))).toEqual([]);
  expect(JSON.stringify(foreign)).toContain("plan B");
});

it("keeps configured visible details streamed alongside plain reasoning", async () => {
  const model = Object.assign(customModel("unset"), {
    compat: { visibleReasoningDetailTypes: ["response.output_text"] },
  });
  replies = [
    {
      deltas: [
        {
          reasoning_content: "plan",
          reasoning_details: [
            { type: "reasoning.text", text: "plan" },
            { type: "response.output_text", text: "visible answer" },
          ],
        },
      ],
      text: "",
    },
  ];
  const first = await turn(model, [{ role: "user", content: "first", timestamp: 1 }]);

  expect(first.content).toContainEqual({ type: "text", text: "visible answer" });
  expect(first.content).toContainEqual({
    type: "thinking",
    thinking: "plan",
    thinkingSignature: "reasoning_content",
  });
});

it("resends once when a 400 names the echoed field by message path", async () => {
  replies = [
    {
      status: 400,
      error: "Unsupported parameter: messages.1.reasoning_content",
      param: "messages.1.reasoning_content",
      text: "",
    },
    { text: "two" },
  ];
  const result = await turn(
    customModel("unset"),
    withAssistant(
      recorded([
        { type: "thinking", thinking: "plan", thinkingSignature: "reasoning_content" },
        { type: "text", text: "one" },
      ]),
    ),
    "session-param-path",
  );

  expect(result.stopReason).toBe("stop");
  expect(bodies).toHaveLength(2);
  expect(assistantMessages(bodies[1])[0]).not.toHaveProperty("reasoning_content");
});

it("reports structured-only reasoning with no answer exactly like reasoning false", async () => {
  const detailsOnly = (): Reply => ({
    deltas: [{ reasoning_details: [{ type: "reasoning.text", text: "hidden plan" }] }],
    text: "",
  });
  replies = [detailsOnly()];
  const unset = await turn(customModel("unset"), [{ role: "user", content: "q", timestamp: 1 }]);
  replies = [detailsOnly()];
  const disabled = await turn(customModel(false), [{ role: "user", content: "q", timestamp: 1 }]);

  expect(unset.stopReason).toBe(disabled.stopReason);
  expect(unset.errorMessage).toBe(disabled.errorMessage);
  expect(unset.content).toEqual(disabled.content);
});

it("keeps two reasoning fields delivered in the same delta", async () => {
  replies = [
    { deltas: [{ reasoning_content: "first", reasoning: "second" }], text: "one" },
    { text: "two" },
  ];
  await twoTurns(customModel("unset"));

  expect(assistantMessages(bodies[1])[0]).toMatchObject({
    reasoning_content: "first",
    reasoning: "second",
  });
});

it("ignores an unsupported-parameter 400 whose structured param is unrelated", async () => {
  replies = [
    {
      status: 400,
      error: "Unsupported parameter: temperature for reasoning models",
      param: "temperature",
      text: "",
    },
  ];
  const result = await turn(
    customModel("unset"),
    withAssistant(
      recorded([
        { type: "thinking", thinking: "plan", thinkingSignature: "reasoning" },
        { type: "text", text: "one" },
      ]),
    ),
    "session-unrelated-param",
  );

  expect(result.stopReason).toBe("error");
  expect(bodies).toHaveLength(1);
});

it("resends when only the structured param names the echoed field", async () => {
  replies = [
    { status: 400, error: "Unsupported parameter", param: "messages.1.reasoning", text: "" },
    { text: "two" },
  ];
  const result = await turn(
    customModel("unset"),
    withAssistant(
      recorded([
        { type: "thinking", thinking: "plan", thinkingSignature: "reasoning" },
        { type: "text", text: "one" },
      ]),
    ),
    "session-param-only",
  );

  expect(result.stopReason).toBe("stop");
  expect(bodies).toHaveLength(2);
});

it("reassembles alternating field fragments in wire order without separators", async () => {
  replies = [
    {
      deltas: [{ reasoning_content: "hel" }, { reasoning: "x" }, { reasoning_content: "lo" }],
      text: "one",
    },
    { text: "two" },
  ];
  await twoTurns(customModel("unset"));

  expect(assistantMessages(bodies[1])[0]).toMatchObject({
    reasoning_content: "hello",
    reasoning: "x",
  });
});

it("ignores a 400 for a tool schema property that shares the field name", async () => {
  replies = [
    {
      status: 400,
      error: "Unsupported property",
      param: "tools.0.function.parameters.properties.reasoning",
      text: "",
    },
  ];
  const result = await turn(
    customModel("unset"),
    withAssistant(
      recorded([
        { type: "thinking", thinking: "plan", thinkingSignature: "reasoning" },
        { type: "text", text: "one" },
      ]),
    ),
    "session-tool-schema",
  );

  expect(result.stopReason).toBe("error");
  expect(bodies).toHaveLength(1);
});

it("keeps echoing when the resend is accepted but its stream breaks", async () => {
  const history = withAssistant(
    recorded([
      { type: "thinking", thinking: "plan", thinkingSignature: "reasoning" },
      { type: "text", text: "one" },
    ]),
  );
  replies = [
    { status: 400, error: "unknown field: reasoning", text: "" },
    { cut: true, text: "partial" },
    { text: "two" },
  ];
  const broken = await turn(customModel("unset"), history, "session-cut-resend");
  await turn(customModel("unset"), history, "session-cut-resend");

  expect(broken.stopReason).toBe("error");
  expect(assistantMessages(bodies[2])[0]).toHaveProperty("reasoning", "plan");
});

it("keeps whitespace fragments when field names alternate", async () => {
  replies = [
    {
      deltas: [
        { reasoning_content: "hello" },
        { reasoning: "a" },
        { reasoning_content: " " },
        { reasoning: "b" },
        { reasoning_content: "world" },
      ],
      text: "one",
    },
    { text: "two" },
  ];
  await twoTurns(customModel("unset"));

  expect(assistantMessages(bodies[1])[0]).toMatchObject({
    reasoning_content: "hello world",
    reasoning: "ab",
  });
});

it("resends when the rejection message ends with a period after the field", async () => {
  replies = [
    { status: 400, error: "Unknown field: reasoning_content.", text: "" },
    { text: "two" },
  ];
  const result = await turn(
    customModel("unset"),
    withAssistant(
      recorded([
        { type: "thinking", thinking: "plan", thinkingSignature: "reasoning_content" },
        { type: "text", text: "one" },
      ]),
    ),
    "session-period",
  );

  expect(result.stopReason).toBe("stop");
  expect(bodies).toHaveLength(2);
});

it("ignores an unstructured 400 that names reasoning only as context for another parameter", async () => {
  const history = withAssistant(
    recorded([
      { type: "thinking", thinking: "plan", thinkingSignature: "reasoning" },
      { type: "text", text: "one" },
    ]),
  );
  replies = [
    {
      status: 400,
      error: "Unsupported parameter: temperature when reasoning is enabled",
      text: "",
    },
    { text: "two" },
  ];
  const failed = await turn(customModel("unset"), history, "session-temperature");
  await turn(customModel("unset"), history, "session-temperature");

  expect(failed.stopReason).toBe("error");
  expect(bodies).toHaveLength(2);
  expect(assistantMessages(bodies[1])[0]).toHaveProperty("reasoning", "plan");
});

it("keeps each field under its own name when the stream also carries reasoning_opaque", async () => {
  replies = [
    {
      deltas: [
        { reasoning_content: "first" },
        { reasoning: "second" },
        { reasoning_opaque: "blob" },
      ],
      text: "one",
    },
    { text: "two" },
  ];
  await twoTurns(customModel("unset"));

  expect(assistantMessages(bodies[1])[0]).toMatchObject({
    reasoning_content: "first",
    reasoning: "second",
    reasoning_opaque: "blob",
  });
});

it("keeps the original error when a structured 400 limits the echoed field's value", async () => {
  replies = [
    {
      status: 400,
      error: "String exceeds maximum length",
      param: "messages.1.reasoning_content",
      text: "",
    },
    { text: "two" },
  ];
  const history = withAssistant(
    recorded([
      { type: "thinking", thinking: "plan", thinkingSignature: "reasoning_content" },
      { type: "text", text: "one" },
    ]),
  );
  const failed = await turn(customModel("unset"), history, "session-param-length");
  await turn(customModel("unset"), history, "session-param-length");

  expect(failed.stopReason).toBe("error");
  expect(failed.errorMessage).toContain("String exceeds maximum length");
  expect(bodies).toHaveLength(2);
  expect(assistantMessages(bodies[1])[0]).toHaveProperty("reasoning_content", "plan");
});
