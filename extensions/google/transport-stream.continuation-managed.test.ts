import { convertToLlm, runAgentLoop, type AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { Type } from "typebox";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { makeProviderModel } from "../../packages/ai/src/providers/provider-model.test-support.js";
import { buildGoogleProvider } from "./provider-registration.js";

const token = "synthetic-managed-continuation";
const continued = `data: ${JSON.stringify({
  candidates: [
    {
      finishReason: "CONTINUATION",
      continuationToken: token,
      content: { parts: [{ text: "partial response" }] },
    },
  ],
})}\n\n`;
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const checkpoint = (finishReason: null | undefined, continuationToken: unknown = "checkpoint") =>
  frame({
    candidates: [
      { continuationToken, finishReason, content: { parts: [{ text: "checkpoint " }] } },
    ],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 2, totalTokenCount: 14 },
  });

type ManagedCase = {
  name: string;
  tail?: string;
  wire?: string;
  error?: string;
  receipt?: boolean;
  checkpointOnly?: boolean;
  preservesCheckpoint?: boolean;
  keepBodyOpen?: boolean;
  stopReason?: "length" | "stop";
};

afterEach(() => vi.unstubAllEnvs());

describe("Google continuation through managed HTTP", () => {
  it("round-trips a split Gemini tool call and its replay metadata through managed HTTP", async () => {
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_ENABLED", "0");
    const thoughtSignature = "b3BhcXVlLnNpZy11cmxfc2FmZX4x";
    const lead = { text: "Checking the counter." };
    const call = { thoughtSignature, functionCall: { id: "call_1", name: "lookup", args: {} } };
    const draft = { text: "The counter might be closed." };
    const answer = { text: "Counter B is open." };
    const user = { role: "user", parts: [{ text: "Check the counter." }] };
    const followup = { role: "user", parts: [{ text: "Where is it?" }] };
    const path =
      "/v1/native/google-gemini/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse";
    const replies = [[lead, call, draft], [answer], [{ text: "It is near the entrance." }]];
    const requests: { method?: string; url?: string; contents: unknown }[] = [];
    await withServer(
      (request, response) => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.once("end", () => {
          const parts = replies[requests.length];
          requests.push({
            method: request.method,
            url: request.url,
            contents: JSON.parse(body).contents,
          });
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(frame({ candidates: [{ finishReason: "STOP", content: { parts } }] }));
        });
      },
      async (origin) => {
        const model = makeProviderModel("google-generative-ai", "clawrouter", "gemini-3.5-flash", {
          baseUrl: `${origin}/v1/native/google-gemini/v1beta`,
        });
        const stream = buildGoogleProvider().createStreamFn?.({
          provider: model.provider,
          modelId: model.id,
          model,
        });
        assert(stream);
        const tool = {
          name: "lookup",
          label: "Lookup",
          description: "Look up a counter",
          parameters: Type.Object({}),
          execute: async () => ({
            content: [{ type: "text" as const, text: "lookup result" }],
            details: {},
          }),
        };
        const completed: AgentMessage[] = [];
        const messages = await runAgentLoop(
          [{ role: "user", content: "Check the counter.", timestamp: 0 }],
          { systemPrompt: "", messages: [], tools: [tool] },
          {
            model,
            convertToLlm,
            toolRepeatRecoveryAttempts: 1,
            getApiKey: () => "test-key",
            onResponseCompleted: (message) => {
              completed.push(structuredClone(message));
            },
          },
          () => {},
          undefined,
          stream,
        );
        expect(messages).toMatchObject([
          { role: "user" },
          {
            role: "assistant",
            provider: model.provider,
            model: model.id,
            openclawSplitAnswer: true,
            content: [
              { type: "text", ...lead },
              { type: "toolCall", id: "call_1", thoughtSignature },
            ],
          },
          { role: "toolResult", toolCallId: "call_1", isError: false },
          { role: "assistant", content: [{ type: "text", ...draft }], endTurn: false },
          { role: "assistant", content: [{ type: "text", ...answer }], stopReason: "stop" },
        ]);
        expect(completed).toMatchObject([
          {
            role: "assistant",
            content: [
              { type: "text", ...lead },
              { type: "toolCall", id: "call_1", thoughtSignature },
              { type: "text", ...draft },
            ],
            endTurn: false,
          },
          { role: "assistant", content: [{ type: "text", ...answer }] },
        ]);
        const history = convertToLlm([
          ...messages,
          { role: "user", content: "Where is it?", timestamp: 1 },
        ]);
        const saved = structuredClone(history);
        const result = await (
          await stream(model, { messages: history, tools: [tool] }, { apiKey: "test-key" })
        ).result();
        expect(result.stopReason).toBe("stop");
        expect(history).toEqual(saved);
      },
    );
    const continuation = [
      user,
      { role: "model", parts: [lead, call, draft] },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "call_1",
              name: "lookup",
              response: { output: "lookup result" },
            },
          },
        ],
      },
    ];
    expect(requests).toEqual([
      { method: "POST", url: path, contents: [user] },
      { method: "POST", url: path, contents: continuation },
      {
        method: "POST",
        url: path,
        contents: [...continuation, { role: "model", parts: [answer] }, followup],
      },
    ]);
  });

  it.each<ManagedCase>([
    { name: "completed continuation", tail: "", error: undefined },
    {
      name: "standalone error event",
      tail: "event: error\n\n",
      error: "Google continuation stream returned an error event",
    },
    ...["", "\n\n"].map((delimiter) => ({
      name: `${delimiter ? "delimited" : "unterminated"} bare JSON error tail`,
      tail:
        JSON.stringify({ error: { message: "synthetic terminal failure", code: 503 } }) + delimiter,
      error: "synthetic terminal failure",
    })),
    {
      name: "ordinary STOP at DONE with an open body",
      wire: frame({ candidates: [{ finishReason: "STOP" }] }) + "data: [DONE]\n\n",
      keepBodyOpen: true,
      stopReason: "stop",
      receipt: false,
    },
    ...[undefined, null].flatMap((finishReason) => [
      {
        name: `${String(finishReason)} checkpoint before final continuation`,
        wire: checkpoint(finishReason) + continued,
        preservesCheckpoint: true,
      },
      {
        name: `${String(finishReason)} checkpoint alone`,
        wire: checkpoint(finishReason),
        error: "Google stream ended before a terminal finish reason",
        receipt: false,
        checkpointOnly: true,
        preservesCheckpoint: true,
      },
    ]),
    ...["", 42, "x".repeat(16 * 1024 + 1)].map((invalidToken, index) => ({
      name: `malformed checkpoint token ${index}`,
      wire: checkpoint(null, invalidToken) + continued,
      receipt: false,
    })),
    {
      name: "contradictory final tokens",
      wire:
        continued +
        frame({ candidates: [{ finishReason: "CONTINUATION", continuationToken: "other" }] }),
      receipt: false,
    },
    ...["STOP", "FINISH_REASON_UNSPECIFIED"].map((finishReason) => ({
      name: `token with ${finishReason}`,
      wire: frame({ candidates: [{ finishReason, continuationToken: "checkpoint" }] }) + continued,
      receipt: false,
    })),
  ])("preserves $name through managed HTTP", async (testCase) => {
    const {
      tail = "",
      wire = continued + tail,
      error,
      receipt = true,
      checkpointOnly = false,
      preservesCheckpoint = false,
      keepBodyOpen = false,
      stopReason = "length",
    } = testCase;
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_ENABLED", "0");
    const requests: Record<"method" | "url" | "key", string | undefined>[] = [];
    const bodyClosed = Promise.withResolvers<void>();
    await withServer(
      (request, response) => {
        requests.push({
          method: request.method,
          url: request.url,
          key: request.headers.authorization,
        });
        request.resume();
        response.once("close", () => bodyClosed.resolve());
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (keepBodyOpen) {
          response.write(wire);
        } else {
          response.end(wire);
        }
      },
      async (origin) => {
        const model = makeProviderModel("google-generative-ai", "clawrouter", "gemini-3.5-flash", {
          baseUrl: `${origin}/v1/native/google-gemini/v1beta`,
        });
        const streamFn = buildGoogleProvider().createStreamFn?.({
          provider: model.provider,
          modelId: model.id,
          model,
        });
        assert(streamFn, "registered Google transport must be available");
        const signal = keepBodyOpen ? AbortSignal.timeout(2_000) : undefined;
        const stream = await streamFn(
          model,
          { messages: [{ role: "user", content: "synthetic request", timestamp: 0 }] },
          {
            apiKey: "synthetic-router-key",
            headers: { Authorization: "Bearer synthetic-router-key" },
            signal,
          },
        );
        const result = await stream.result();
        expect(requests).toEqual([
          {
            method: "POST",
            url: "/v1/native/google-gemini/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse",
            key: "Bearer synthetic-router-key",
          },
        ]);
        if (error) {
          expect(result.providerReplay).toBeUndefined();
          expect(result.stopReason).toBe("error");
          expect(result.errorMessage).toContain(error);
        } else {
          expect(result.stopReason).toBe(stopReason);
          if (receipt) {
            expect(result.providerReplay?.id).toBe(token);
          } else {
            expect(result.providerReplay).toBeUndefined();
          }
        }
        if (keepBodyOpen) {
          await bodyClosed.promise;
          expect(signal?.aborted).toBe(false);
        }
        if (preservesCheckpoint) {
          expect(result.content).toEqual([
            expect.objectContaining({
              type: "text",
              text: checkpointOnly ? "checkpoint " : "checkpoint partial response",
            }),
          ]);
          expect(result.usage).toMatchObject({ input: 12, output: 2, totalTokens: 14 });
        }
      },
    );
  });
});
