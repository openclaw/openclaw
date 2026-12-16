import { createServer, type Server } from "node:http";
import type { AssistantMessage, Context, Model } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, describe, expect, it } from "vitest";
import { listenLoopback } from "../../../../test/helpers/gateway-integration-fixtures.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { PROVIDER_STATE_SCOPE } from "../provider-types.js";
import { claimConversationProviderState, cleanupSessionResources } from "../session-resources.js";
import { bindModelInputMessage, modelDictationRecording } from "./dictation.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import type { OpenAIResponsesOptions } from "./openai-responses-contracts.js";
import * as fixtures from "./openai-responses-prompt-observer.test-support.js";
import { normalizeOpenAIResponsesFunctionCallId } from "./openai-responses-tool-call-id-shape.js";

class ScriptedResponsesServer {
  readonly requests: Array<Record<string, unknown>> = [];
  private server: Server | undefined;

  constructor(private readonly script: string[]) {
    servers.push(this);
  }

  async listen(): Promise<string> {
    this.server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        const index = this.requests.length;
        this.requests.push(parsed);
        const frame = this.script[index];
        if (!frame) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: { message: `no scripted response for request ${index}` } }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`data: ${frame}\n\n`);
        res.end();
      });
    });
    return `${await listenLoopback(this.server)}/v1`;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server?.close((error) => (error ? reject(error) : resolve()));
    });
  }
}
const servers: ScriptedResponsesServer[] = [];

const RAW_CALL_ID = "functions.gateway:0";
const RAW_ITEM_ID = "fc_tmp_kegospxl46";

function completedFrame(responseId: string, output: unknown[]): string {
  return JSON.stringify(
    fixtures.completedResponse(responseId, output, { usage: fixtures.responseUsage }),
  );
}

function toolCallCompletedFrame(responseId: string, colliding = false): string {
  const calls = colliding
    ? [
        { id: "fc_1", call_id: " x", name: "first" },
        { id: "fc_1", call_id: "x", name: "second" },
      ]
    : [{ id: RAW_ITEM_ID, call_id: RAW_CALL_ID, name: "gateway" }];
  return completedFrame(
    responseId,
    calls.map((call) =>
      Object.assign(call, { type: "function_call", status: "completed", arguments: "{}" }),
    ),
  );
}

function textCompletedFrame(responseId: string, content: string): string {
  return completedFrame(responseId, [fixtures.outputMessage(content, `msg_${responseId}`)]);
}

function customEndpointModel(baseUrl: string): Model<"openai-responses"> {
  return Object.assign(
    fixtures.createModel({
      id: "scripted-model",
      name: "Scripted Model",
      provider: "omniroute",
      baseUrl,
      compat: { supportsResponsesContinuation: true },
    }),
    { [Symbol.for("openclaw.modelProviderRequestTransport")]: { allowPrivateNetwork: true } },
  );
}

async function run(
  model: Model<"openai-responses">,
  messages: Context["messages"],
  sessionId: string,
): Promise<AssistantMessage> {
  const stream = await createOpenAIResponsesTransportStreamFn()(model, { messages, tools: [] }, {
    apiKey: "test-key",
    sessionId,
    [PROVIDER_STATE_SCOPE]: claimConversationProviderState(sessionId),
    transport: "sse",
    reasoningEffort: "low",
    onPayload: (payload: Record<string, unknown>) => ({ ...payload, store: true }),
  } as never);
  return stream.result();
}

describe("HTTP continuation on a custom Responses endpoint (loopback server, no SDK mocking)", () => {
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
    cleanupSessionResources();
  });

  it("keeps recordings out of stored continuation and resumes chaining on text turns", async () => {
    const server = new ScriptedResponsesServer(
      [1, 2, 3, 4].map((n) => textCompletedFrame(`resp_${n}`, `answer ${n}`)),
    );
    const model = {
      ...customEndpointModel(await server.listen()),
      catalogInput: ["text", "audio"],
    };
    const sessionId = "recorded-continuation";
    const stream = createOpenAIResponsesTransportStreamFn();
    const messages: Context["messages"] = [];
    for (const clip of ["YQ==", "Yg==", undefined, undefined]) {
      const user = fixtures.userMessage("same question", messages.length + 1);
      const options = {
        apiKey: "test-key",
        sessionId,
        [PROVIDER_STATE_SCOPE]: claimConversationProviderState(sessionId),
        transport: "sse" as const,
        onPayload: (payload: unknown) => {
          assert(isRecord(payload));
          return { ...payload, store: true };
        },
      };
      if (clip) {
        modelDictationRecording.set(options, {
          matchesInput: bindModelInputMessage(user),
          take: () => clip,
          onCompleted() {},
        });
      }
      const result = await (
        await stream(model, { messages: [...messages, user] }, options)
      ).result();
      expect(result.stopReason).toBe("stop");
      messages.push(user, result);
    }
    expect(server.requests.map((r) => [r.store, r.previous_response_id])).toEqual([
      [false, undefined],
      [false, undefined],
      [true, undefined],
      [true, "resp_3"],
    ]);
    expect(
      server.requests.map((r) =>
        JSON.stringify(r.input).match(/data:audio\/wav;base64,[A-Za-z0-9+/=]+/g),
      ),
    ).toEqual([["data:audio/wav;base64,YQ=="], ["data:audio/wav;base64,Yg=="], null, null]);
  });

  it("reshapes, matches, and restores a raw non-canonical call_id/id pair on continuation", async () => {
    const server = new ScriptedResponsesServer([
      toolCallCompletedFrame("resp_1"),
      textCompletedFrame("resp_2", "recorded"),
    ]);
    const baseUrl = await server.listen();
    const model = customEndpointModel(baseUrl);
    const sessionId = "real-sse-noncanonical-id";
    const firstUser = fixtures.userMessage("call the gateway tool", 1);
    const callTurn = await run(model, [firstUser], sessionId);

    const toolCall = callTurn.content.find((block) => block.type === "toolCall");
    assert(toolCall, "Expected a completed tool call");
    expect(toolCall.id).toBe(`${RAW_CALL_ID}|${RAW_ITEM_ID}`);

    const reshapedId = normalizeOpenAIResponsesFunctionCallId(toolCall.id);
    expect(reshapedId).not.toBe(toolCall.id);
    expect(reshapedId.endsWith(`|${RAW_ITEM_ID}`)).toBe(true);
    const reshapedToolCall = { ...callTurn, content: [{ ...toolCall, id: reshapedId }] };

    const toolResultMsg = makeTextToolResult(reshapedId, "gateway", "recorded", false, 2);
    const afterToolResult = await run(
      model,
      [firstUser, reshapedToolCall, toolResultMsg],
      sessionId,
    );
    expect(afterToolResult.stopReason).toBe("stop");

    expect(server.requests).toHaveLength(2);
    const secondRequest = server.requests[1];
    expect(secondRequest).toHaveProperty("previous_response_id", "resp_1");
    expect(secondRequest?.input).toEqual([
      { type: "function_call_output", call_id: RAW_CALL_ID, output: "recorded" },
    ]);
  });

  it("resends full history when distinct cached calls share a replay ID shape", async () => {
    const server = new ScriptedResponsesServer([
      toolCallCompletedFrame("resp_1", true),
      textCompletedFrame("resp_2", "recorded"),
    ]);
    const baseUrl = await server.listen();
    const model = customEndpointModel(baseUrl);
    const sessionId = "real-sse-ambiguous-noncanonical-ids";
    const firstUser = fixtures.userMessage("call both tools", 1);
    const callTurn = await run(model, [firstUser], sessionId);
    const toolCalls = callTurn.content.filter((block) => block.type === "toolCall");

    expect(toolCalls).toHaveLength(2);
    const replayedToolCalls = toolCalls.map((toolCall) =>
      Object.assign({}, toolCall, { id: normalizeOpenAIResponsesFunctionCallId(toolCall.id) }),
    );
    expect(replayedToolCalls[0]?.id).toBe(replayedToolCalls[1]?.id);
    const toolResults = replayedToolCalls.map((call, index) =>
      makeTextToolResult(call.id, call.name, `result ${index + 1}`, false, index + 2),
    );
    const messages: Context["messages"] = [
      firstUser,
      { ...callTurn, content: replayedToolCalls },
      ...toolResults,
    ];
    const afterToolResults = await run(model, messages, sessionId);

    expect(afterToolResults.stopReason).toBe("stop");
    expect(server.requests).toHaveLength(2);
    const secondRequest = server.requests[1];
    expect(secondRequest).not.toHaveProperty("previous_response_id");
    const input = secondRequest?.input as Array<Record<string, unknown>>;
    expect(input.some((item) => item.type === "function_call")).toBe(true);
    expect(input.some((item) => item.type === "function_call_output")).toBe(true);
  });

  it("stores and advances only new messages across three real chained turns", async () => {
    const questions = ["first question", "second question", "third question"];
    const server = new ScriptedResponsesServer(
      questions.map((_, index) => textCompletedFrame(`resp_${index + 1}`, `answer ${index + 1}`)),
    );
    const model = customEndpointModel(await server.listen());
    const context: Context = { messages: [], tools: [] };
    for (const [index, content] of questions.entries()) {
      context.messages.push({ role: "user", content, timestamp: index + 1 });
      const options = {
        apiKey: "test-key",
        sessionId: "real-sse-store-policy",
        [PROVIDER_STATE_SCOPE]: claimConversationProviderState("real-sse-store-policy"),
        transport: "sse",
        reasoningEffort: "low",
      } satisfies OpenAIResponsesOptions;
      const stream = await createOpenAIResponsesTransportStreamFn()(model, context, options);
      context.messages.push(await stream.result());
    }
    const { requests } = server;
    expect(requests).toHaveLength(3);
    expect(requests.map((request) => request.store)).toEqual([true, true, true]);
    expect(requests[0]).not.toHaveProperty("previous_response_id");
    expect(requests[1]).toMatchObject({ previous_response_id: "resp_1" });
    expect(requests[2]).toMatchObject({ previous_response_id: "resp_2" });
    expect(requests.slice(1).map((request) => request.input)).toEqual(
      ["second question", "third question"].map((text) => [fixtures.inputMessage(text)]),
    );
  });
});
