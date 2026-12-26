import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import type { OpenAICompletionsOptions } from "../provider-options.js";
import { streamSimpleOpenAICompletions } from "../providers/openai-completions.js";
import {
  collectStream,
  replyContext,
  startSse,
  withServer,
  writeSse,
} from "./openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { makeCompletionsChunk, makeCompletionsModel } from "./openai-completions.test-support.js";

it.each([undefined, "application/vnd.api+json"])(
  "marks JSON decoding as buffered regardless of its content type (%s)",
  async (contentType) => {
    await withServer(
      (_request, response) => {
        response.writeHead(200, contentType ? { "content-type": contentType } : {});
        response.end(
          JSON.stringify({
            id: "sample",
            choices: [
              { index: 0, message: { role: "assistant", content: "reply" }, finish_reason: "stop" },
            ],
          }),
        );
      },
      async (baseUrl) => {
        const options = {
          apiKey: "synthetic",
          streaming: false,
        } satisfies OpenAICompletionsOptions;
        for (const createStream of [
          createOpenAICompletionsTransportStreamFn(),
          streamSimpleOpenAICompletions,
        ]) {
          const { result } = await collectStream(
            createStream(makeCompletionsModel({ baseUrl }), replyContext(), options),
          );
          expect(result.stopReason).toBe("stop");
          expect(result.diagnostics).toContainEqual({
            type: "provider_response_buffered",
            timestamp: expect.any(Number),
          });
        }
      },
    );
  },
);

it("marks successful delayed context-budget replay as buffered", async () => {
  let finished = false;
  let release: Promise<void> | undefined;
  await withServer(
    (_request, response, body) => {
      expect(JSON.parse(body).max_completion_tokens).toBeLessThan(9000);
      startSse(response);
      writeSse(response, makeCompletionsChunk({ content: "first" }));
      release = delay(20).then(() => {
        finished = true;
        writeSse(response, makeCompletionsChunk({ content: "last" }, "stop"));
        response.end("data: [DONE]\n\n");
      });
    },
    async (baseUrl) => {
      const source = await createOpenAICompletionsTransportStreamFn()(
        makeCompletionsModel({ baseUrl, provider: "local", contextWindow: 10000, maxTokens: 9000 }),
        replyContext("x".repeat(4000)),
        { apiKey: "synthetic" },
      );
      for await (const event of source) {
        if (event.type === "text_delta") {
          expect(finished).toBe(true);
        }
      }
      const result = await source.result();
      expect(result.stopReason).toBe("stop");
      expect(result.diagnostics).toContainEqual({
        type: "provider_response_buffered",
        timestamp: expect.any(Number),
      });
      await release;
    },
  );
});
