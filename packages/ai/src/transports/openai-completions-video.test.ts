import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { registerParityHostLifecycle } from "../provider-transport-parity.test-support.js";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_MODEL_INPUT,
  type ProviderContext,
  type ProviderStreamOptions,
} from "../provider-types.js";
import {
  streamOpenAICompletions,
  streamSimpleOpenAICompletions,
} from "../providers/openai-completions.js";
import type { Context } from "../types.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { makeCompletionsChunk, makeCompletionsModel } from "./openai-completions.test-support.js";
registerParityHostLifecycle();

type EntryPoint = "direct" | "simple" | "managed";
const entryPoints = {
  direct: streamOpenAICompletions,
  simple: streamSimpleOpenAICompletions,
  managed: createOpenAICompletionsTransportStreamFn(),
};
const videoData = "A".repeat(1_050_000);
const prompt = { type: "text" as const, text: "Inspect the clip." };
const video = { type: "video" as const, data: videoData, mimeType: "video/mp4" };
const videoUrl = { type: "video_url", video_url: { url: `data:video/mp4;base64,${videoData}` } };
const omittedVideo = {
  type: "text",
  text: "(video omitted: provider does not support video input)",
};

function captureRequests() {
  const requests: Request[] = [];
  configureAiTransportHost({
    ...getAiTransportHost(),
    buildModelFetch: () => async (url, init) => {
      requests.push(new Request(url, init));
      return new Response(
        `data: ${JSON.stringify(makeCompletionsChunk({ content: "clip received" }, "stop"))}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return requests;
}

it.each([
  ["direct", true, false],
  ["simple", true, false],
  ["managed", true, false],
  ["managed", false, false],
  ["managed", true, true],
] satisfies [EntryPoint, boolean, boolean][])(
  "sends %s video and audio (supported=%s, native tools=%s)",
  async (entryPoint, supported, native) => {
    const requests = captureRequests();
    const model = makeCompletionsModel({
      provider: native ? "openai" : "custom-local",
      baseUrl: native ? "https://api.openai.com/v1" : "http://127.0.0.1:1234/v1",
      reasoning: native,
      input: ["text", "image"],
    });
    const context: Context = {
      ...(native
        ? { tools: [{ name: "lookup", description: "Look up", parameters: Type.Object({}) }] }
        : {}),
      messages: [{ role: "user", content: "canonical turn", timestamp: 1 }],
    };
    const providerContext: ProviderContext = {
      ...context,
      messages: [
        {
          role: "user",
          content: [
            { ...prompt },
            { ...video },
            { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
            { type: "audio", mimeType: "audio/mpeg", data: "SUQz" },
          ],
          timestamp: 1,
        },
      ],
    };
    const handoff = vi.fn(async () => providerContext);
    const options = {
      apiKey: "test-key",
      maxTokens: 8_192,
      [PROVIDER_CONTEXT_HANDOFF]: handoff,
      [PROVIDER_MODEL_INPUT]: supported ? ["text", "image", "video", "audio"] : undefined,
    } satisfies ProviderStreamOptions;
    const stream = entryPoints[entryPoint](model, context, options);
    if (stream instanceof Promise) {
      throw new Error("Completions streams must be returned synchronously");
    }
    const result = await stream.result();
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "clip received" }]);
    expect(handoff).toHaveBeenCalledOnce();
    expect(model.input).toEqual(["text", "image"]);
    expect(context.messages[0]?.content).toBe("canonical turn");
    expect(requests).toHaveLength(1);
    const [request] = requests;
    if (!request) {
      throw new Error("Expected a completions request");
    }
    expect(new URL(request.url).pathname).toBe("/v1/chat/completions");
    const body = await request.json();
    expect(body.messages).toEqual([
      {
        role: "user",
        content: supported
          ? [
              prompt,
              videoUrl,
              { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
              { type: "input_audio", input_audio: { data: "SUQz", format: "mp3" } },
            ]
          : [
              prompt,
              omittedVideo,
              { type: "text", text: "(audio omitted: provider does not support audio input)" },
            ],
      },
    ]);
    expect(body.max_completion_tokens).toBe(8_192);
  },
);

it.each([true, false])(
  "budgets a fresh OpenRouter request by content type (audio: %s)",
  async (audio) => {
    const requests = captureRequests();
    const wav = Buffer.alloc(1024 * 1024);
    wav.write("UklGRvj/DwBXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YdT/DwA=", "base64");
    const data = wav.toString("base64");
    const model = makeCompletionsModel({
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      contextWindow: 128_000,
      reasoning: false,
    });
    const context: ProviderContext = {
      messages: [
        {
          role: "user",
          timestamp: 1,
          content: [
            prompt,
            audio ? { type: "audio", mimeType: "audio/wav", data } : { type: "text", text: data },
          ],
        },
      ],
    };
    const options = {
      apiKey: "test-key",
      maxTokens: 8_192,
      [PROVIDER_CONTEXT_HANDOFF]: async () => context,
      [PROVIDER_MODEL_INPUT]: ["text", "audio"],
    } satisfies ProviderStreamOptions;
    const stream = await entryPoints.managed(
      model,
      { messages: [{ role: "user", timestamp: 1, content: prompt.text }] },
      options,
    );
    const result = await stream.result();
    if (!audio) {
      expect(requests).toHaveLength(0);
      expect(result.errorMessage).toMatch(/context window exceeded/i);
      return;
    }
    expect(result.errorMessage).toBeUndefined();
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) {
      throw new Error("Missing OpenRouter request");
    }
    expect(request.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    const body = await request.json();
    expect(body.max_completion_tokens ?? body.max_tokens).toBe(8_192);
    expect(body.messages[0].content).toEqual([
      prompt,
      { type: "input_audio", input_audio: { format: "wav", data } },
    ]);
  },
);
