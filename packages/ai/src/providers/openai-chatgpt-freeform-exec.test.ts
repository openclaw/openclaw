import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeOpenAIResponsesFunctionCallId } from "../transports/openai-responses-tool-call-id-shape.js";
import type { Context } from "../types.js";
import {
  fromFreeformExecEvents,
  toFreeformExecRequestBody,
} from "./openai-chatgpt-freeform-exec.js";
import { streamOpenAICodexResponses } from "./openai-chatgpt-responses.js";
import {
  chatgptModel,
  createJwt,
  resetChatgptTransport,
  sseResponse,
} from "./openai-chatgpt-responses.test-helpers.js";

const apiKey = createJwt();
const codeModeExec = {
  name: "exec",
  description: "Run JavaScript in OpenClaw.",
  parameters: {
    type: "object",
    required: ["code"],
    properties: {
      title: { type: "string" },
      code: { type: "string" },
      awaitResults: { type: "boolean" },
    },
  },
};
const shellExec = {
  name: "exec",
  description: "Run a shell command.",
  parameters: {
    type: "object",
    required: ["command"],
    properties: { command: { type: "string" } },
  },
};

function contextWith(tools: Context["tools"]): Context {
  return {
    messages: [
      { role: "user", content: "total the orders", timestamp: 1 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call_prev|fc_prev",
            name: "exec",
            arguments: { title: "Load orders", code: "return 42;" },
          },
        ],
        api: "openai-chatgpt-responses",
        provider: "openai",
        model: chatgptModel.id,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: "call_prev|fc_prev",
        toolName: "exec",
        content: [{ type: "text", text: '{"status":"completed","value":42}' }],
        isError: false,
        timestamp: 3,
      },
    ],
    tools,
  } as Context;
}

function freeformExecEvents(input: string[]) {
  const item = { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "exec" };
  const full = input.join("");
  return [
    { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, input: "" } },
    ...input.map((delta) => ({
      type: "response.custom_tool_call_input.delta",
      output_index: 0,
      item_id: "ctc_1",
      delta,
    })),
    {
      type: "response.custom_tool_call_input.done",
      output_index: 0,
      item_id: "ctc_1",
      input: full,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { ...item, input: full, status: "completed" },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [{ ...item, input: full, status: "completed" }],
        usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
      },
    },
  ];
}

describe("ChatGPT freeform Code Mode exec", () => {
  afterEach(resetChatgptTransport);

  async function decodedArguments(input: string) {
    const events = async function* () {
      yield* freeformExecEvents([input]);
    };
    for await (const event of fromFreeformExecEvents(events())) {
      const item = (event as { type: string; item?: { type?: string; arguments?: string } }).item;
      if (event.type === "response.output_item.done" && item?.type === "function_call") {
        return JSON.parse(item.arguments ?? "null") as unknown;
      }
    }
    return undefined;
  }

  function encodedInput(args: object) {
    const body = toFreeformExecRequestBody({
      model: "gpt-5.5",
      tools: [
        { type: "function", name: "exec", parameters: codeModeExec.parameters, strict: false },
      ],
      input: [
        { type: "function_call", call_id: "c1", name: "exec", arguments: JSON.stringify(args) },
      ],
    });
    const [first] = body.input ?? [];
    return (first as { input?: string } | undefined)?.input;
  }

  it("round-trips title and awaitResults through a first-line pragma", async () => {
    const args = { title: "Load orders", code: "const a = 1;\nreturn a;", awaitResults: true };
    const input = encodedInput(args);
    expect(input).toBe(
      '// @exec: {"title":"Load orders","awaitResults":true}\nconst a = 1;\nreturn a;',
    );
    expect(await decodedArguments(input ?? "")).toEqual(args);
    expect(encodedInput({ code: "return 1;" })).toBe("return 1;");
    expect(await decodedArguments("return 1;")).toEqual({ code: "return 1;" });
  });

  it("keeps a malformed pragma in the source, where it is only a comment", async () => {
    const input = "// @exec: not json\nreturn 1;";
    expect(await decodedArguments(input)).toEqual({ code: input });
  });

  it("converts only the Code Mode exec tool and its replayed calls", () => {
    const body = toFreeformExecRequestBody({
      model: "gpt-5.5",
      tools: [
        { type: "function", name: "exec", parameters: codeModeExec.parameters, strict: false },
        { type: "function", name: "read", parameters: { type: "object" }, strict: false },
      ],
      input: [
        { type: "function_call", call_id: "c1", name: "exec", arguments: '{"code":"return 1;"}' },
        { type: "function_call_output", call_id: "c1", output: "1" },
        { type: "function_call", call_id: "c2", name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: "c2", output: "x" },
      ],
    });
    expect(body.tools?.map((tool) => tool.type)).toEqual(["custom", "function"]);
    expect(body.tools?.[0]).toMatchObject({
      type: "custom",
      name: "exec",
      format: { type: "grammar", syntax: "lark" },
    });
    expect(body.input?.map((item) => (item as { type: string }).type)).toEqual([
      "custom_tool_call",
      "custom_tool_call_output",
      "function_call",
      "function_call_output",
    ]);
    expect(body.input?.[0]).toMatchObject({ call_id: "c1", input: "return 1;" });

    const shell = {
      type: "function" as const,
      name: "exec",
      parameters: shellExec.parameters,
      strict: false,
    };
    const unchanged = { model: "gpt-5.5", tools: [shell] };
    expect(toFreeformExecRequestBody(unchanged)).toBe(unchanged);
  });

  it("sends freeform exec on the wire and returns canonical exec arguments", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseResponse(...freeformExecEvents(['// @exec: {"title":"Sum"}\n', "return ", "1 + 1;"])),
      );
    vi.stubGlobal("fetch", fetchMock);

    const stream = streamOpenAICodexResponses(chatgptModel, contextWith([codeModeExec]), {
      apiKey,
      transport: "sse",
    });
    const deltas: string[] = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta") {
        deltas.push(event.delta);
      }
    }
    const result = await stream.result();

    const rawBody = fetchMock.mock.calls[0]?.[1]?.body;
    const sent = JSON.parse(
      typeof rawBody === "string" ? rawBody : zstdDecompressSync(rawBody as Uint8Array).toString(),
    ) as {
      tools: { type: string; name: string }[];
      input: { type: string; input?: string }[];
    };
    expect(sent.tools).toEqual([expect.objectContaining({ type: "custom", name: "exec" })]);
    expect(sent.input.filter((item) => item.type.startsWith("custom_tool_call"))).toEqual([
      expect.objectContaining({
        type: "custom_tool_call",
        input: '// @exec: {"title":"Load orders"}\nreturn 42;',
      }),
      expect.objectContaining({ type: "custom_tool_call_output" }),
    ]);
    expect(sent.input.some((item) => item.type === "function_call")).toBe(false);

    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toEqual([
      expect.objectContaining({
        type: "toolCall",
        name: "exec",
        arguments: { title: "Sum", code: "return 1 + 1;" },
      }),
    ]);
    expect(deltas[0]?.startsWith('{"code":"')).toBe(true);
  });

  it("keeps canonical freeform call ids stable under OpenAI Responses id shaping", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(sseResponse(...freeformExecEvents(["return 1;"]))),
    );
    const stream = streamOpenAICodexResponses(chatgptModel, contextWith([codeModeExec]), {
      apiKey,
      transport: "sse",
    });
    const result = await stream.result();
    const call = result.content.find((block) => block.type === "toolCall");

    // History shaping must not rewrite the stored id, or prompt-cache checks see a changed message.
    expect(call?.id).toBe("call_1|fc_ctc_1");
    expect(normalizeOpenAIResponsesFunctionCallId(call?.id ?? "")).toBe(call?.id);

    const body = toFreeformExecRequestBody({
      model: "gpt-5.5",
      tools: [
        { type: "function", name: "exec", parameters: codeModeExec.parameters, strict: false },
      ],
      input: [
        {
          type: "function_call",
          id: "fc_ctc_1",
          call_id: "call_1",
          name: "exec",
          arguments: '{"code":"return 1;"}',
        },
      ],
    });
    expect(body.input?.[0]).toMatchObject({ type: "custom_tool_call", id: "ctc_1" });
  });

  it("streams freeform whitespace as argument whitespace for the runaway guard", async () => {
    const run = " ".repeat(512);
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(sseResponse(...freeformExecEvents(["\n", run, run]))),
    );
    const stream = streamOpenAICodexResponses(chatgptModel, contextWith([codeModeExec]), {
      apiKey,
      transport: "sse",
    });
    const deltas: string[] = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta") {
        deltas.push(event.delta);
      }
    }
    // The streamed deltas end in the same 1,024-space run the JSON shape produces;
    // only the done event appends the closing `"}`.
    expect(deltas.slice(0, 3)).toEqual(['{"code":"\\n', run, run]);
  });
});
