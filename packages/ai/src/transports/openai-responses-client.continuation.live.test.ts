import { createServer } from "node:http";
import https from "node:https";
import type { AddressInfo, Server } from "node:net";
import type { AssistantMessage, Context, Model } from "@openclaw/llm-core";
import { afterEach, describe, expect, it } from "vitest";
import { writerState } from "../provider-state.test-support.js";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { cleanupSessionResources } from "../session-resources.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";

const LIVE = process.env.OPENCLAW_LIVE_TEST === "1";
const OPENAI_KEY = process.env.OPENAI_API_KEY ?? "";
const describeLive = LIVE && OPENAI_KEY ? describe : describe.skip;
const LIVE_MODEL_ID = process.env.OPENCLAW_LIVE_RESPONSES_MODEL || "gpt-5.6-luna";
const LIVE_TIMEOUT_MS = 120_000;

class CapturingOpenAIForwardProxy {
  readonly requests: Array<Record<string, unknown>> = [];
  private server: Server | undefined;

  async listen(): Promise<string> {
    this.server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        this.requests.push(JSON.parse(body) as Record<string, unknown>);
        const { host: _host, ...forwardHeaders } = req.headers;
        const upstream = https.request(
          {
            hostname: "api.openai.com",
            path: req.url,
            method: req.method,
            headers: { ...forwardHeaders, host: "api.openai.com" },
          },
          (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
            upstreamRes.pipe(res);
          },
        );
        upstream.on("error", (error) => {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: String(error) } }));
        });
        upstream.end(body);
      });
    });
    await new Promise<void>((resolve) => {
      this.server?.listen(0, "127.0.0.1", resolve);
    });
    const address = this.server?.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}/v1`;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server?.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function userMessage(text: string, timestamp: number) {
  return { role: "user" as const, content: text, timestamp };
}

async function run(
  model: Model<"openai-responses">,
  context: Context,
  sessionId: string,
): Promise<AssistantMessage> {
  const stream = await createOpenAIResponsesTransportStreamFn()(model, context, {
    apiKey: OPENAI_KEY,
    sessionId,
    ...writerState(sessionId),
    transport: "sse",
    reasoningEffort: "low",
    maxTokens: 256,
  } as never);
  return stream.result();
}

describeLive("OpenAI Responses HTTP continuation (real api.openai.com)", () => {
  afterEach(() => {
    cleanupSessionResources();
  });

  it(
    "sends previous_response_id and only the new message to the real API on turn 2",
    async () => {
      const proxy = new CapturingOpenAIForwardProxy();
      const baseUrl = await proxy.listen();
      try {
        const model: Model<"openai-responses"> = {
          ...makeProviderModel("openai-responses", "openai", LIVE_MODEL_ID, {
            baseUrl,
            contextWindow: 200_000,
            compat: { supportsResponsesContinuation: true },
          }),
          [Symbol.for("openclaw.modelProviderRequestTransport")]: { allowPrivateNetwork: true },
        };
        const sessionId = "live-http-continuation";
        const secretCode = "QUARTZ-NEBULA-7719";
        const firstUser = userMessage(
          `This is an automated test. Remember this secret code: ${secretCode}. ` +
            "Do not reply with the code yet -- just reply with exactly: ack",
          1,
        );
        const first = await run(model, { messages: [firstUser], tools: [] }, sessionId);
        expect(first.stopReason).toBe("stop");

        const second = await run(
          model,
          {
            messages: [
              firstUser,
              first,
              userMessage("What was the secret code I gave you? Reply with exactly that code.", 2),
            ],
            tools: [],
          },
          sessionId,
        );
        expect(second.stopReason).toBe("stop");
        const secondText = second.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("");
        expect(secondText).toContain(secretCode);

        expect(proxy.requests).toHaveLength(2);
        expect(proxy.requests[0]?.store).toBe(true);
        expect(proxy.requests[1]?.store).toBe(true);
        expect(proxy.requests[0]).not.toHaveProperty("previous_response_id");
        expect(proxy.requests[1]).toHaveProperty("previous_response_id");
        expect(typeof proxy.requests[1]?.previous_response_id).toBe("string");
        expect(
          (proxy.requests[1]?.previous_response_id as string | undefined)?.length,
        ).toBeGreaterThan(0);
        expect(proxy.requests[1]?.input).toEqual([
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "What was the secret code I gave you? Reply with exactly that code.",
              },
            ],
          },
        ]);
        expect(JSON.stringify(proxy.requests[1])).not.toContain(secretCode);
      } finally {
        await proxy.close();
      }
    },
    LIVE_TIMEOUT_MS,
  );
});
