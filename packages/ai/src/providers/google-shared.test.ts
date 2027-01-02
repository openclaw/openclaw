import { FinishReason, GenerateContentResponse, type Part } from "@google/genai";
import { expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { createAssistantOutput } from "../transports/assistant-output.js";
import { withProviderAcceptanceObserver } from "../transports/transport-stream-shared.js";
import type { AssistantMessage, AssistantMessageEvent, Context, UserMessage } from "../types.js";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "../utils/system-prompt-cache-boundary.js";
import { normalizeToolParameterSchema } from "./agent-tools-parameter-schema.js";
import { convertGoogleTools, projectGoogleMessages } from "./google-messages.js";
import {
  buildGoogleGenerateContentParams as buildParams,
  buildGoogleSimpleThinking,
  type GoogleGenerateContentClient,
} from "./google-shared.js";
import {
  convertMessages,
  getFirstToolParameters,
  makeGeminiCliModel,
  makeGoogleAssistantMessage,
  makeModel,
} from "./google-shared.test-helpers.js";
import { streamGoogle } from "./google.js";

const googleSdk = vi.hoisted(() => ({
  generateContentStream: vi.fn<GoogleGenerateContentClient["models"]["generateContentStream"]>(),
}));
vi.mock("@google/genai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@google/genai")>()),
  GoogleGenAI: class {
    models = { generateContentStream: googleSdk.generateContentStream };
  },
}));

const user = (content: UserMessage["content"]): UserMessage => ({
  role: "user",
  content,
  timestamp: 0,
});
const model = {
  ...makeModel("gemini-test"),
  reasoning: true,
  cost: { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 0 },
};
const textPart = (text: string, thoughtSignature?: string): Part => ({
  text,
  ...(thoughtSignature && { thoughtSignature }),
});
const thoughtPart = (text: string, thoughtSignature?: string): Part => ({
  ...textPart(text, thoughtSignature),
  thought: true,
});
const textOutput = (text: string, textSignature?: string) => ({
  type: "text",
  text,
  textSignature,
});
const thoughtOutput = (thinking: string, thinkingSignature?: string) => ({
  type: "thinking",
  thinking,
  thinkingSignature,
});
const signature1 = "c2lnXzE=";
const signature2 = "c2lnXzI=";
const imageData = { mimeType: "image/png", data: "AAAA" };

it("omits an empty disabled thinking config for Gemini 2.5 Pro without an output cap", () => {
  expect(
    buildParams(
      { ...model, id: "gemini-2.5-pro" },
      { messages: [] },
      { thinking: { enabled: false } },
    ).config?.thinkingConfig,
  ).toBeUndefined();
});

it.each([{ enabled: false }, { enabled: true, budgetTokens: 0 }])(
  "keeps the capped Gemini 2.5 Pro minimum budget for %j",
  (thinking) => {
    const params = buildParams(
      { ...model, id: "google/Gemini-2.5-Pro-preview", maxTokens: 8192 },
      { messages: [] },
      { maxTokens: 2048, thinking },
    );
    expect(params.config?.thinkingConfig?.thinkingBudget).toBe(128);
  },
);

it("serializes XHIGH only for Gemini rows that map xhigh to xhigh", () => {
  const thinkingFor = (
    fixture: ReturnType<typeof makeModel>,
    reasoning: "xhigh" | "max" = "xhigh",
  ) =>
    buildParams(
      fixture,
      { messages: [] },
      {
        thinking: buildGoogleSimpleThinking(fixture, { reasoning }),
      },
    ).config?.thinkingConfig;
  const hydrogen = {
    ...makeModel("gemini-4-hydrogen"),
    reasoning: true,
    thinkingLevelMap: { minimal: null, xhigh: "xhigh" as const },
  };
  const carbon = {
    ...makeModel("gemini-4-carbon"),
    reasoning: true,
    thinkingLevelMap: { minimal: null, xhigh: null },
  };
  const argon = { ...makeModel("gemini-4-argon"), reasoning: true };

  expect(thinkingFor(hydrogen)).toEqual({ includeThoughts: true, thinkingLevel: "XHIGH" });
  expect(thinkingFor(hydrogen, "max")).toEqual({
    includeThoughts: true,
    thinkingLevel: "XHIGH",
  });
  expect(thinkingFor(carbon)).toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
  expect(thinkingFor(argon)).toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
});

const response = (fields: Partial<GenerateContentResponse>) =>
  Object.assign(new GenerateContentResponse(), fields);
function candidate(parts?: Part[], finishReason?: FinishReason, finishMessage?: string) {
  return {
    candidates: [
      { content: parts === undefined ? undefined : { parts }, finishReason, finishMessage },
    ],
  };
}
const finished = (parts?: Part[], reason = FinishReason.STOP, message?: string) =>
  candidate(parts, reason, message);
const partialFinish = (reason: FinishReason, message?: string) =>
  finished([textPart("partial output")], reason, message);
const usageChunk = (usageMetadata: GenerateContentResponse["usageMetadata"], terminal = false) => ({
  ...(terminal ? finished() : {}),
  usageMetadata,
});

function lookupPart(args: Record<string, unknown> = {}, thoughtSignature?: string): Part {
  return {
    functionCall: { id: "call_1", name: "lookup", args },
    ...(thoughtSignature && { thoughtSignature }),
  };
}

function toolCall(args: Record<string, unknown> = {}, signature?: string, id = "call_1") {
  return {
    type: "toolCall" as const,
    id,
    name: "lookup",
    arguments: args,
    ...(signature && { thoughtSignature: signature }),
  };
}

type GoogleFixtureOptions = {
  context?: Context;
  options?: Parameters<typeof streamGoogle>[2];
  generateContentStream?: GoogleGenerateContentClient["models"]["generateContentStream"];
};

async function runFixture(
  responses: Parameters<typeof response>[0][] = [],
  fixture: GoogleFixtureOptions = {},
) {
  googleSdk.generateContentStream.mockImplementation(
    fixture.generateContentStream ??
      async function* () {
        yield* responses.map(response);
      },
  );
  const clock = vi.spyOn(Date, "now").mockReturnValue(123);
  try {
    const stream = streamGoogle(model, fixture.context ?? { messages: [] }, {
      apiKey: "test-key",
      ...fixture.options,
    });
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }
    const result = await stream.result();
    return { output: result, events, result };
  } finally {
    clock.mockRestore();
  }
}

it("projects text, thinking, tool calls, response id, and usage into one stream", async () => {
  const { output, events } = await runFixture([
    {
      responseId: "response-1",
      ...candidate([
        thoughtPart("thinking", "dGhpbms="),
        textPart("hello"),
        { functionCall: { name: "lookup", args: { query: "cats" } } },
      ]),
    },
    usageChunk(
      {
        promptTokenCount: 10,
        cachedContentTokenCount: 2,
        candidatesTokenCount: 3,
        thoughtsTokenCount: 4,
        totalTokenCount: 17,
      },
      true,
    ),
  ]);
  expect(events.map((event) => event.type)).toEqual(
    "start thinking_start thinking_delta thinking_end text_start text_delta text_end toolcall_start toolcall_delta toolcall_end done".split(
      " ",
    ),
  );
  const toolDelta = events.find((event) => event.type === "toolcall_delta");
  expect(toolDelta).toMatchObject({ buffered: true });
  expect(events.find((event) => event.type === "text_delta")).not.toHaveProperty("buffered");
  expect(toolDelta?.partial?.content[toolDelta.contentIndex ?? -1]).toMatchObject({
    partialJson: '{"query":"cats"}',
  });
  expect(output).toMatchObject({
    responseId: "response-1",
    stopReason: "toolUse",
    usage: { input: 8, output: 7, cacheRead: 2, totalTokens: 17 },
  });
  expect(output.content).toEqual([
    thoughtOutput("thinking", "dGhpbms="),
    textOutput("hello"),
    toolCall({ query: "cats" }, undefined, "lookup_123_1"),
  ]);
  expect(output.usage.cost.total).toBeGreaterThan(0);
});

type UsageCase = [string, Partial<GenerateContentResponse>[], Partial<AssistantMessage["usage"]>];
it.each([
  [
    "retains prompt/cache/tool usage across sparse chunks",
    [
      usageChunk({
        promptTokenCount: 100,
        cachedContentTokenCount: 40,
        toolUsePromptTokenCount: 6,
        candidatesTokenCount: 1,
        totalTokenCount: 107,
      }),
      usageChunk({ candidatesTokenCount: 12, thoughtsTokenCount: 3 }, true),
    ],
    {
      input: 66,
      output: 15,
      cacheRead: 40,
      cacheTelemetry: { state: "available" },
      totalTokens: 121,
      contextUsage: { state: "available", promptTokens: 106, totalTokens: 121 },
    },
  ],
  [
    "clamps negative input from sparse cache usage",
    [usageChunk({ cachedContentTokenCount: 40, toolUsePromptTokenCount: 6 }, true)],
    { input: 6, cacheRead: 40, contextUsage: { state: "unavailable" } },
  ],
  [
    "measures no context before the terminal chunk",
    [usageChunk({ promptTokenCount: 100, candidatesTokenCount: 1, totalTokenCount: 101 })],
    { contextUsage: { state: "unavailable" } },
  ],
] satisfies UsageCase[])("%s", async (_name, responses, usage) => {
  expect((await runFixture(responses)).output.usage).toMatchObject(usage);
});

it.each([
  [undefined, "unavailable"],
  [0, "available"],
  [-1, "unavailable"],
  [0.5, "unavailable"],
  [Number.NaN, "unavailable"],
] as const)("distinguishes cache measurement %s from an omitted count", async (count, state) => {
  const result = await runFixture([
    usageChunk(
      { promptTokenCount: 100, candidatesTokenCount: 4, cachedContentTokenCount: count },
      true,
    ),
  ]);
  expect(result.output.usage).toMatchObject({
    input: 100,
    cacheRead: 0,
    cacheTelemetry: { state },
    totalTokens: 104,
  });
});

it.each([FinishReason.MAX_TOKENS, FinishReason.CONTINUATION])(
  "preserves %s when the partial response contains a function call",
  async (finishReason) => {
    const { output, events } = await runFixture([
      finished([{ functionCall: { name: "lookup", args: { query: "cats" } } }], finishReason),
    ]);
    expect(events.find((event) => event.type === "done")?.reason).toBe("length");
    expect(output.stopReason).toBe("length");
    expect(output.content).toEqual([expect.objectContaining({ type: "toolCall", name: "lookup" })]);
  },
);

type SignatureCase = [string, Part[][], unknown[], boolean?];
it.each<SignatureCase>([
  [
    "late standalone signature",
    [[lookupPart({ query: "cats" })], [{ thoughtSignature: "Y2FsbF9zaWc=" }]],
    [toolCall({ query: "cats" }, "Y2FsbF9zaWc=")],
  ],
  [
    "separate signature-only thought",
    [[lookupPart(), { thought: true, thoughtSignature: "dGhvdWdodF9zaWc=" }, thoughtPart("draft")]],
    [toolCall(), thoughtOutput("", "dGhvdWdodF9zaWc="), thoughtOutput("draft")],
  ],
  [
    "no signature overwrite",
    [[lookupPart({}, signature1), { thoughtSignature: signature2 }]],
    [toolCall({}, signature1), textOutput("", signature2)],
  ],
  [
    "no media signature attachment",
    [[lookupPart(), { inlineData: imageData, thoughtSignature: signature1 }]],
    [toolCall()],
  ],
  [
    "separate same-candidate signature",
    [[lookupPart(), { thoughtSignature: signature1 }]],
    [toolCall(), textOutput("", signature1)],
  ],
  [
    "signed empty thinking and text",
    [[thoughtPart("", signature1), textPart("", signature2), textPart("answer")]],
    [thoughtOutput("", signature1), textOutput("", signature2), textOutput("answer")],
    true,
  ],
  [
    "prose separated by an empty signed text part",
    [[textPart("one "), textPart("", signature1), textPart("two")]],
    [textOutput("one "), textOutput("", signature1), textOutput("two")],
    true,
  ],
  [
    "signed then unsigned text",
    [[textPart("signed", signature1), textPart("unsigned")]],
    [textOutput("signed", signature1), textOutput("unsigned")],
    true,
  ],
  [
    "separate thoughts with the same signature",
    [[thoughtPart("first", signature1), thoughtPart("second", signature1)]],
    [thoughtOutput("first", signature1), thoughtOutput("second", signature1)],
    true,
  ],
])("preserves %s", async (_name, chunks, content, roundTrip?: boolean) => {
  const { output, events } = await runFixture(
    chunks.map((parts, index) =>
      candidate(parts, index === chunks.length - 1 ? FinishReason.STOP : undefined),
    ),
  );
  expect(output.content).toEqual(content);
  if (roundTrip) {
    const parts = chunks.flat();
    expect(convertMessages(model, { messages: [output] })).toEqual([{ role: "model", parts }]);
    expect(
      events
        .filter((event) => event.type === "text_delta" || event.type === "thinking_delta")
        .map((event) => event.delta),
    ).toEqual(parts.map((part) => part.text));
  }
});

it("closes an unread SDK stream without waiting when acceptance fails", async () => {
  const close = vi.fn(() => new Promise<IteratorResult<GenerateContentResponse>>(() => {}));
  const googleStream = {
    next: vi.fn(),
    return: close,
    throw: vi.fn(),
    [Symbol.asyncIterator]() {
      return this;
    },
  } as unknown as AsyncGenerator<GenerateContentResponse>;
  const options = withProviderAcceptanceObserver({}, () => {
    throw new Error("acceptance observer failed");
  });
  const { result } = await runFixture([], {
    options,
    generateContentStream: async () => googleStream,
  });
  expect(result).toMatchObject({ stopReason: "error", errorMessage: "acceptance observer failed" });
  expect(close).toHaveBeenCalledOnce();
});

it("closes partial text before reporting a failed candidate", async () => {
  const { events, result } = await runFixture([
    partialFinish(FinishReason.SAFETY, "Provider rejected the generated response"),
  ]);
  expect(events.map((event) => event.type)).toEqual(
    "start text_start text_delta text_end error".split(" "),
  );
  expect(result).toMatchObject({
    stopReason: "error",
    errorCode: "SAFETY",
    errorType: "google_generation_failed",
    errorMessage: "Google generation stopped (SAFETY): Provider rejected the generated response",
  });
});

it("reports a malformed Google response as a typed generation failure", async () => {
  const { result } = await runFixture([
    partialFinish(FinishReason.MALFORMED_RESPONSE, "Model output could not be parsed"),
  ]);
  expect(result).toMatchObject({
    stopReason: "error",
    errorCode: "MALFORMED_RESPONSE",
    errorType: "google_generation_failed",
    errorMessage:
      "Google generation stopped (MALFORMED_RESPONSE): Model output could not be parsed",
  });
});

it("preserves cancellation precedence over an observed candidate failure", async () => {
  const controller = new AbortController();
  const abortReason = Object.assign(new Error("Google run restarted"), { code: "GATEWAY_RESTART" });
  const { result } = await runFixture([], {
    options: { signal: controller.signal },
    generateContentStream: async () => ({
      async *[Symbol.asyncIterator]() {
        yield response(partialFinish(FinishReason.SAFETY));
        controller.abort(abortReason);
      },
    }),
  });
  expect(result).toMatchObject({
    stopReason: "aborted",
    errorCode: "GATEWAY_RESTART",
    errorMessage: "Google run restarted",
  });
});

it("surfaces blocked Google prompts without a reason as typed stream errors", async () => {
  const { result } = await runFixture([
    {
      promptFeedback: { blockReasonMessage: "Prompt violates provider safety policy" },
      usageMetadata: { promptTokenCount: 12, cachedContentTokenCount: 2, totalTokenCount: 12 },
    },
  ]);
  expect(result).toMatchObject({
    stopReason: "error",
    errorCode: "PROMPT_BLOCKED",
    errorType: "google_prompt_blocked",
    errorMessage: "Google prompt blocked (PROMPT_BLOCKED): Prompt violates provider safety policy",
    content: [],
    usage: { input: 10, cacheRead: 2, totalTokens: 12 },
  });
  expect(result.usage.cost.total).toBeGreaterThan(0);
});

it("redacts generated video bytes from Google terminal fields", async () => {
  const media = "QUJDRA==";
  const error = Object.assign(new Error("502 status code (no body)"), {
    status: 502,
    body: { generatedVideos: [{ video: { videoBytes: media, mimeType: "video/mp4" } }] },
  });
  const { output } = await runFixture([], {
    generateContentStream: async () => {
      throw error;
    },
  });
  expect(output.errorCode).toBe("502");
  expect(JSON.stringify(output)).not.toContain(media);
});

it("forwards stop sequences to Google generation config", () => {
  const params = buildParams(model, { messages: [user("hello")] }, { stop: ["STOP"] });
  expect(params.config?.stopSequences).toEqual(["STOP"]);
});

it("keeps the SDK system prefix free of cache markers and session Runtime facts", () => {
  const params = buildParams(model, {
    systemPrompt: `Stable${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic\n<!-- OPENCLAW-RELOCATABLE-BOUNDARY -->\nRuntime: session=alpha\n<!-- /OPENCLAW-RELOCATABLE-BOUNDARY -->`,
    messages: [user("hello")],
  });
  expect(params.config?.systemInstruction).toBe("Stable\nDynamic");
  expect(JSON.stringify(params)).not.toContain("OPENCLAW_CACHE_BOUNDARY");
  expect(params.contents).toEqual([
    { role: "user", parts: [{ text: "Runtime: session=alpha" }] },
    { role: "user", parts: [{ text: "hello" }] },
  ]);
});

type GoogleSharedTestModel = ReturnType<typeof makeModel> | ReturnType<typeof makeGeminiCliModel>;
const convertMessagesForTest = convertMessages as unknown as (
  model: GoogleSharedTestModel,
  context: Context,
) => ReturnType<typeof convertMessages>;
const conversionModel = makeModel("gemini-3-flash");
const call = { type: "toolCall" as const, id: "call_1", name: "lookup", arguments: {} };
const result = makeTextToolResult("call_1", "lookup", "ok", false, 0);
const convert = (messages: Context["messages"], target: GoogleSharedTestModel = conversionModel) =>
  convertMessagesForTest(target, { messages });
function assistant(
  content: AssistantMessage["content"],
  target: GoogleSharedTestModel = conversionModel,
) {
  return { ...createAssistantOutput(target), content, timestamp: 0 };
}

it("omits optional metadata from normalized Gemini function declarations", () => {
  const parameters = normalizeToolParameterSchema(
    {
      type: "object",
      properties: { message: { type: "string" }, timeout: { type: "number", "~optional": true } },
      required: ["message"],
    },
    { modelProvider: "google", modelId: "gemini-2.5-flash" },
  );
  expect(
    getFirstToolParameters(
      convertGoogleTools([{ name: "demo", description: "Demo", parameters }]) ?? [],
    ),
  ).toStrictEqual({
    type: "object",
    properties: { message: { type: "string" }, timeout: { type: "number" } },
    required: ["message"],
  });
});

const keywordTool = {
  name: "lookup",
  description: "Look up a value",
  parameters: {
    type: "object",
    properties: {
      from: { type: "string" },
      from_: { type: "string" },
      from__: { type: "string" },
      class: { type: "string" },
      lambda: { type: "string" },
      data: { type: "object" },
    },
    required: ["from", "class", "lambda"],
  },
};

it("sends keyword parameters under distinct Python-safe names without changing the tool", () => {
  const original = JSON.stringify(keywordTool);
  const params = buildParams(model, { messages: [], tools: [keywordTool] });
  expect(params.config?.tools).toEqual([
    {
      functionDeclarations: [
        {
          name: "lookup",
          description: "Look up a value",
          parametersJsonSchema: {
            type: "object",
            properties: {
              from___: { type: "string" },
              from_: { type: "string" },
              from__: { type: "string" },
              class_: { type: "string" },
              lambda_: { type: "string" },
              data: { type: "object" },
            },
            required: ["from___", "class_", "lambda_"],
          },
        },
      ],
    },
  ]);
  expect(JSON.stringify(keywordTool)).toBe(original);
});

it("restores keyword arguments for execution and encodes them again for signed history", async () => {
  const wireArgs = {
    from___: "source",
    from_: "literal suffix",
    from__: "another suffix",
    class_: "first",
    lambda_: "second",
    data: { from___: "opaque", class: "opaque" },
  };
  const { output, events } = await runFixture([finished([lookupPart(wireArgs, signature1)])], {
    context: { messages: [user("look it up")], tools: [keywordTool] },
  });
  const expected = {
    type: "toolCall",
    id: "call_1",
    name: "lookup",
    thoughtSignature: signature1,
    arguments: {
      from: "source",
      from_: "literal suffix",
      from__: "another suffix",
      class: "first",
      lambda: "second",
      data: { from___: "opaque", class: "opaque" },
    },
  };
  expect(output.stopReason).toBe("toolUse");
  expect(output.content).toEqual([expected]);
  expect(events.find((event) => event.type === "toolcall_end")).toMatchObject({
    toolCall: expected,
  });
  expect(buildParams(model, { messages: [output, result], tools: [keywordTool] }).contents).toEqual(
    [
      {
        role: "model",
        parts: [
          {
            functionCall: { id: "call_1", name: "lookup", args: wireArgs },
            thoughtSignature: signature1,
          },
        ],
      },
      {
        role: "user",
        parts: [{ functionResponse: { id: "call_1", name: "lookup", response: { output: "ok" } } }],
      },
    ],
  );
});

it.each(["claude-test", "gpt-oss-test", "gemini-test"])(
  "uses the same cross-model ID rule for calls and results on %s",
  (id) => {
    const contents = projectGoogleMessages({
      model: makeModel(id),
      replay: "managed",
      requiresToolCallSignature: false,
      messages: [assistant([call]), result],
    });
    expect(contents[0]?.parts?.[0]?.functionCall?.name).toBe(call.name);
    expect(contents[1]?.parts?.[0]?.functionResponse?.name).toBe(call.name);
    const expected = id === "gemini-test" ? undefined : call.id;
    expect(contents[0]?.parts?.[0]?.functionCall?.id).toBe(expected);
    expect(contents[1]?.parts?.[0]?.functionResponse?.id).toBe(expected);
  },
);

it.each(["google-generative-ai", "google-vertex"] as const)(
  "keeps each result's name for a repeated ID on %s",
  (api) => {
    const read = { ...result, toolName: "read" };
    const exec = { ...result, toolName: "exec" };
    const pair = assistant([
      { ...call, name: "read" },
      { ...call, name: "exec" },
    ]);
    const contents = projectGoogleMessages({
      model: { ...conversionModel, api },
      replay: "managed",
      requiresToolCallSignature: false,
      messages: [
        pair,
        read,
        exec,
        pair,
        exec,
        read,
        pair,
        exec,
        assistant([{ ...call, name: "" }]),
        read,
      ],
    });
    const sent = contents.flatMap(({ parts }) =>
      parts.flatMap(({ functionResponse }) => (functionResponse ? [functionResponse.name] : [])),
    );
    expect(sent).toEqual(["read", "exec", "exec", "read", "exec", "unknown"]);
  },
);

it("preserves managed signature ownership with required signatures", () => {
  const args = { first: 1, nested: { alpha: 2, beta: 3 } };
  const reordered = { nested: { beta: 3, alpha: 2 }, first: 1 };
  const originalBytes = JSON.stringify([args, reordered]);
  const replayPair = (thoughtSignature: string) => [
    assistant([
      { ...call, arguments: args, thoughtSignature },
      { ...call, arguments: reordered },
    ]),
    result,
    result,
  ];
  const contents = projectGoogleMessages({
    model: conversionModel,
    replay: "managed",
    requiresToolCallSignature: true,
    messages: [
      ...replayPair(signature1),
      ...replayPair(signature2),
      assistant([{ ...call, arguments: reordered }]),
      result,
    ],
  });
  const parts = contents.flatMap((content) => content.parts).filter((part) => part.functionCall);
  expect(parts.map((part) => part.thoughtSignature)).toEqual([
    signature1,
    "skip_thought_signature_validator",
    signature2,
    signature1,
    signature2,
  ]);
  expect(parts.map((part) => part.functionCall?.args)).toEqual([
    args,
    reordered,
    args,
    reordered,
    reordered,
  ]);
  expect(parts[1]?.functionCall?.args).toBe(reordered);
  expect(JSON.stringify([args, reordered])).toBe(originalBytes);
});

it("coerces malformed serialized tool arguments to an SDK object", () => {
  const context = {
    messages: [
      makeGoogleAssistantMessage(conversionModel.id, [{ ...call, arguments: "{not valid json" }]),
    ],
  } as Context;
  expect(convert(context.messages)[0]?.parts?.[0]?.functionCall?.args).toEqual({});
});

it.each([
  ["empty user text", [user([{ type: "text", text: "" }])]],
  ["empty user parts", [user([])]],
  ["blank assistant", [assistant([{ type: "text", text: "   " }])]],
] satisfies Array<[string, Context["messages"]]>)(
  "keeps %s valid for the Google SDK",
  (_label, messages) => {
    expect(convert(messages)).toEqual([{ role: "user", parts: [{ text: " " }] }]);
  },
);

it("does not replay an earlier signature across a foreign route", () => {
  const contents = convert([
    assistant([{ ...call, thoughtSignature: "c2lnbmVk" }]),
    { ...assistant([call]), api: "google-vertex" },
  ] as Context["messages"]);
  expect(
    contents
      .flatMap((content) => content.parts ?? [])
      .filter((part) => part.functionCall)
      .map((part) => part.thoughtSignature),
  ).toEqual(["c2lnbmVk", "skip_thought_signature_validator"]);
});

it("strips call and response IDs for google-gemini-cli", () => {
  const target = makeGeminiCliModel(conversionModel.id);
  const contents = convert(
    [assistant([{ ...call, thoughtSignature: "dGVzdA==" }], target), result],
    target,
  );
  const parts = contents.flatMap((content) => content.parts ?? []);
  expect(parts.find((part) => part.functionCall)?.functionCall).toEqual({
    name: "lookup",
    args: {},
  });
  expect(parts.find((part) => part.functionResponse)?.functionResponse).toEqual({
    name: "lookup",
    response: { output: "ok" },
  });
});

it("omits payload-less tool images without media placeholders", () => {
  const contents = convert([
    { ...result, content: [{ type: "image", mimeType: "image/png", data: "" }] },
  ]);
  const serialized = JSON.stringify(contents);
  expect(serialized).toContain('"output":""');
  expect(serialized).not.toContain("inlineData");
  expect(serialized).not.toContain("see attached image");
});

it.each([
  { id: "google/gemini-2.5-pro", deferred: true },
  { id: "models/gemini-3.1-pro-preview", deferred: false },
])("keeps parallel image results in the supported location for $id", ({ id, deferred }) => {
  const target: ReturnType<typeof makeModel> = { ...makeModel(id), input: ["text", "image"] };
  const image = { inlineData: imageData };
  const contents = convert(
    [
      user("Screenshot the page and check the weather."),
      assistant(
        [
          { ...call, name: "screenshot" },
          { ...call, id: "call_2", name: "weather" },
        ],
        target,
      ),
      { ...result, toolName: "screenshot", content: [{ type: "image", ...image.inlineData }] },
      makeTextToolResult("call_2", "weather", "Sunny, 21C", false, 0),
    ],
    target,
  );
  expect(contents.map((entry) => entry.role)).toEqual(
    deferred ? ["user", "model", "user", "user"] : ["user", "model", "user"],
  );
  expect(contents[2]?.parts?.map((part) => part.functionResponse?.name)).toEqual([
    "screenshot",
    "weather",
  ]);
  expect(contents[1]?.parts?.map((part) => part.functionCall?.id)).toEqual(["call_1", "call_2"]);
  expect(contents[1]?.parts?.map((part) => part.thoughtSignature)).toEqual([
    "skip_thought_signature_validator",
    undefined,
  ]);
  expect(contents[2]?.parts?.map((part) => part.functionResponse?.id)).toEqual([
    "call_1",
    "call_2",
  ]);
  if (deferred) {
    expect(contents[3]).toEqual({ role: "user", parts: [{ text: "Tool result image:" }, image] });
    expect(
      contents
        .slice(3)
        .flatMap((content) => content.parts ?? [])
        .some((part) => part.functionResponse),
    ).toBe(false);
  } else {
    expect(contents[2]?.parts?.[0]?.functionResponse?.parts).toEqual([image]);
  }
});

it("resolves PROVIDER_CONTEXT_HANDOFF for Google Vertex SDK streams when audio is admitted", async () => {
  const { PROVIDER_CONTEXT_HANDOFF, PROVIDER_MODEL_INPUT } = await import("../provider-types.js");
  const { createGoogleGenerateContentStreams } = await import("./google-provider-stream.js");
  let captured: unknown;
  const { stream } = createGoogleGenerateContentStreams("google-vertex", () => ({
    models: {
      generateContentStream: async (params) => {
        captured = params;
        return (async function* () {
          yield {
            candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: FinishReason.STOP }],
          } as Awaited<
            ReturnType<import("@google/genai").GoogleGenAI["models"]["generateContentStream"]>
          > extends AsyncIterable<infer TChunk>
            ? TChunk
            : never;
        })();
      },
    },
  }));
  const handoff = vi.fn(async () => ({
    messages: [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "vertex sdk" },
          { type: "audio" as const, mimeType: "audio/wav", data: "UklGRg==" },
        ],
        timestamp: 1,
      },
    ],
  }));
  const vertexModel = {
    ...model,
    api: "google-vertex" as const,
    provider: "google-vertex",
  };
  const streamResult = await stream(
    vertexModel,
    { messages: [{ role: "user", content: "fallback", timestamp: 0 }] },
    {
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
      [PROVIDER_CONTEXT_HANDOFF]: handoff,
    } as Parameters<typeof stream>[2],
  ).result();
  expect(streamResult.stopReason).toBe("stop");
  expect(handoff).toHaveBeenCalledTimes(1);
  expect(captured).toMatchObject({
    contents: [
      {
        role: "user",
        parts: [
          { text: "vertex sdk" },
          { inlineData: { mimeType: "audio/wav", data: "UklGRg==" } },
        ],
      },
    ],
  });
});

it("fits Google SDK encoded audio history below 20 MB and refuses oversized current turns", async () => {
  const { PROVIDER_CONTEXT_HANDOFF, PROVIDER_MODEL_INPUT, providerAudioOmissions } =
    await import("../provider-types.js");
  const { createGoogleGenerateContentStreams } = await import("./google-provider-stream.js");
  const clip = (byte: number, mib: number) => ({
    type: "audio" as const,
    mimeType: "audio/wav",
    data: Buffer.alloc(mib * 1024 * 1024, byte).toString("base64"),
  });
  const generateContentStream = vi.fn(async (_params: unknown) =>
    (async function* () {
      yield {
        candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: FinishReason.STOP }],
      } as Awaited<
        ReturnType<import("@google/genai").GoogleGenAI["models"]["generateContentStream"]>
      > extends AsyncIterable<infer TChunk>
        ? TChunk
        : never;
    })(),
  );
  const { stream } = createGoogleGenerateContentStreams("google-vertex", () => ({
    models: { generateContentStream },
  }));
  const vertexModel = {
    ...model,
    api: "google-vertex" as const,
    provider: "google-vertex",
  };
  const oldest = clip(1, 4);
  const recent = clip(2, 4);
  const current = clip(3, 8);
  const fittedResult = await stream(
    vertexModel,
    { messages: [{ role: "user", content: "fallback", timestamp: 0 }] },
    {
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
      [PROVIDER_CONTEXT_HANDOFF]: async () => ({
        messages: [
          { role: "user" as const, content: [oldest], timestamp: 1 },
          { role: "user" as const, content: [recent], timestamp: 2 },
          { role: "user" as const, content: [current], timestamp: 3 },
        ],
      }),
    },
  ).result();
  expect(fittedResult.stopReason).toBe("stop");
  expect(generateContentStream).toHaveBeenCalledTimes(1);
  const sent = generateContentStream.mock.calls[0]?.[0] as {
    contents?: Array<{ parts?: unknown[] }>;
  };
  expect(sent.contents?.[0]?.parts).toEqual([
    { text: "(audio omitted: recording history limit reached)" },
  ]);
  expect(sent.contents?.[1]?.parts).toEqual([
    { inlineData: { mimeType: "audio/wav", data: recent.data } },
  ]);
  expect(sent.contents?.[2]?.parts).toEqual([
    { inlineData: { mimeType: "audio/wav", data: current.data } },
  ]);

  generateContentStream.mockClear();
  const human = clip(6, 1);
  const recording = clip(7, 15_000_000 / 1024 / 1024);
  const release = vi.fn();
  providerAudioOmissions.set(recording, release);
  const toolResult = await stream(
    vertexModel,
    { messages: [] },
    {
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
      [PROVIDER_CONTEXT_HANDOFF]: async () => ({
        messages: [
          { role: "user" as const, content: [human], timestamp: 1 },
          {
            role: "user" as const,
            synthetic: true as const,
            readAudio: true as const,
            content: [recording],
            timestamp: 2,
          },
        ],
      }),
    },
  ).result();
  expect(toolResult.stopReason).toBe("stop");
  expect(release).toHaveBeenCalledTimes(1);
  expect(generateContentStream.mock.calls[0]?.[0]).toMatchObject({
    contents: [
      { parts: [{ inlineData: { data: human.data } }] },
      { parts: [{ text: "(audio omitted: recording history limit reached)" }] },
    ],
  });

  generateContentStream.mockClear();
  const oversizedResult = await stream(
    vertexModel,
    { messages: [{ role: "user", content: "fallback", timestamp: 0 }] },
    {
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
      [PROVIDER_CONTEXT_HANDOFF]: async () => ({
        messages: [{ role: "user" as const, content: [clip(4, 16)], timestamp: 4 }],
      }),
    },
  ).result();
  expect(oversizedResult.stopReason).toBe("error");
  expect(oversizedResult.errorMessage).toContain(
    "Google's request size limit includes encoded audio and chat history.",
  );
  expect(generateContentStream).not.toHaveBeenCalled();

  generateContentStream.mockClear();
  const hookExpandedResult = await stream(
    vertexModel,
    { messages: [{ role: "user", content: "fallback", timestamp: 0 }] },
    {
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
      [PROVIDER_CONTEXT_HANDOFF]: async () => ({
        messages: [{ role: "user" as const, content: [clip(5, 8)], timestamp: 5 }],
      }),
      onPayload: (payload) => {
        const next = payload as { contents?: Array<{ role?: string; parts?: unknown[] }> };
        return {
          ...next,
          contents: [
            ...(next.contents ?? []),
            {
              role: "user",
              parts: [{ inlineData: { mimeType: "audio/wav", data: clip(6, 8).data } }],
            },
          ],
        };
      },
    },
  ).result();
  expect(hookExpandedResult.stopReason).toBe("error");
  expect(hookExpandedResult.errorMessage).toContain(
    "Google's request size limit includes encoded audio and chat history.",
  );
  expect(generateContentStream).not.toHaveBeenCalled();

  generateContentStream.mockClear();
  const nearLimitEnvelopeResult = await stream(
    vertexModel,
    { messages: [{ role: "user", content: "fallback", timestamp: 0 }] },
    {
      maxTokens: 64,
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
      [PROVIDER_CONTEXT_HANDOFF]: async () => ({
        messages: [
          {
            role: "user" as const,
            content: [
              {
                type: "audio" as const,
                mimeType: "audio/wav",
                data: "A".repeat(19_999_880),
              },
            ],
            timestamp: 6,
          },
        ],
      }),
    },
  ).result();
  expect(nearLimitEnvelopeResult.stopReason).toBe("error");
  expect(nearLimitEnvelopeResult.errorMessage).toContain(
    "Google's request size limit includes encoded audio and chat history.",
  );
  expect(generateContentStream).not.toHaveBeenCalled();

  generateContentStream.mockClear();
  for (const [size, override] of [
    [19_999_828, { systemInstruction: { text: "sys" } }],
    [19_999_828, { systemInstruction: [{ text: "sys" }] }],
    [19_999_800, { httpOptions: { extraBody: { extraPayload: "B".repeat(200) } } }],
    [
      19_999_000,
      {
        stopSequences: ["B".repeat(1200)],
        httpOptions: { extraBody: { generationConfig: { temperature: 0.5 } } },
      },
    ],
  ] as const) {
    const extraBodyEnvelopeResult = await stream(
      vertexModel,
      {
        systemPrompt: "sys",
        messages: [{ role: "user", content: "fallback", timestamp: 0 }],
      },
      {
        [PROVIDER_MODEL_INPUT]: ["text", "audio"],
        [PROVIDER_CONTEXT_HANDOFF]: async () => ({
          systemPrompt: "sys",
          messages: [
            {
              role: "user" as const,
              content: [
                {
                  type: "audio" as const,
                  mimeType: "audio/wav",
                  data: "A".repeat(size),
                },
              ],
              timestamp: 7,
            },
          ],
        }),
        onPayload: (payload) => {
          const next = payload as { config?: Record<string, unknown> };
          return {
            ...next,
            config: {
              ...("systemInstruction" in override ? {} : next.config),
              ...override,
            },
          };
        },
      },
    ).result();
    expect(extraBodyEnvelopeResult.stopReason).toBe("error");
    expect(extraBodyEnvelopeResult.errorMessage).toContain(
      "Google's request size limit includes encoded audio and chat history.",
    );
    expect(generateContentStream).not.toHaveBeenCalled();
  }
  const copiedResult = await stream(
    vertexModel,
    { messages: [{ role: "user", content: "fallback", timestamp: 0 }] },
    {
      onPayload: (payload) => structuredClone(payload),
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
      [PROVIDER_CONTEXT_HANDOFF]: async () => ({
        messages: [
          { role: "user" as const, content: [oldest], timestamp: 1 },
          { role: "user" as const, content: [recent], timestamp: 2 },
          { role: "user" as const, content: [current], timestamp: 3 },
        ],
      }),
    },
  ).result();
  expect(copiedResult.stopReason).toBe("stop");
  expect(generateContentStream.mock.calls.at(-1)?.[0]).toMatchObject({ contents: sent.contents });
});

it("closes the Google stream iterator without emitting start or text when aborted while opening", async () => {
  const controller = new AbortController();
  const returnMock = vi.fn(async () => ({ done: true as const, value: undefined }));
  const nextMock = vi
    .fn()
    .mockResolvedValueOnce({
      done: false as const,
      value: response(finished([textPart("should not appear")])),
    })
    .mockResolvedValue({ done: true as const, value: undefined });

  const { events, result: message } = await runFixture([], {
    options: { signal: controller.signal },
    generateContentStream: async () => {
      controller.abort();
      return {
        [Symbol.asyncIterator]() {
          return { next: nextMock, return: returnMock };
        },
      };
    },
  });

  expect(message.stopReason).toBe("aborted");
  expect(message.content).toEqual([]);
  expect(events.map((event) => event.type)).toEqual(["error"]);
  expect(nextMock).not.toHaveBeenCalled();
  expect(returnMock).toHaveBeenCalledTimes(1);
});

it("stops processing buffered Google chunks and omits text_end when aborted on start", async () => {
  const controller = new AbortController();
  let closed = false;
  googleSdk.generateContentStream.mockImplementation(async () => ({
    async *[Symbol.asyncIterator]() {
      try {
        yield response(candidate([textPart("hello")]));
        yield response(finished([textPart(" world")]));
      } finally {
        closed = true;
      }
    },
  }));

  const stream = streamGoogle(
    model,
    { messages: [] },
    {
      apiKey: "test-key",
      signal: controller.signal,
    },
  );
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (event.type === "start") {
      controller.abort();
    }
  }
  const message = await stream.result();

  expect(message.stopReason).toBe("aborted");
  expect(message.content).toEqual([]);
  expect(events.map((event) => event.type)).toEqual(["start", "error"]);
  expect(closed).toBe(true);
});

it("stops emitting text_end and drops subsequent buffered chunks when aborted mid-stream", async () => {
  const controller = new AbortController();
  let pulled = 0;
  let closed = false;
  googleSdk.generateContentStream.mockImplementation(async () => ({
    async *[Symbol.asyncIterator]() {
      try {
        pulled++;
        yield response(candidate([textPart("hello")]));
        pulled++;
        yield response(candidate([textPart(" world")]));
        pulled++;
        yield response(finished([textPart(" bye")]));
      } finally {
        closed = true;
      }
    },
  }));

  const stream = streamGoogle(
    model,
    { messages: [] },
    {
      apiKey: "test-key",
      signal: controller.signal,
    },
  );
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (event.type === "text_start") {
      controller.abort();
    }
  }
  const message = await stream.result();

  expect(message.stopReason).toBe("aborted");
  expect(message.content).toEqual([textOutput("hello")]);
  expect(events.some((event) => event.type === "text_end")).toBe(false);
  expect(pulled).toBeLessThan(3);
  expect(closed).toBe(true);
});
