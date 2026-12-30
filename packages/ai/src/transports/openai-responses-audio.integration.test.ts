import type { Context, Model } from "@openclaw/llm-core";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  PROVIDER_CONTEXT_HANDOFF,
  PROVIDER_MODEL_INPUT,
  PROVIDER_STATE_SCOPE,
  type AudioContent,
  type ProviderContext,
  type ProviderStreamOptions,
} from "../provider-types.js";
import {
  streamOpenAIResponses,
  streamSimpleOpenAIResponses,
} from "../providers/openai-responses.js";
import { claimConversationProviderState } from "../session-resources.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import {
  createResponsesLoopbackServer,
  responsesLoopbackModel,
} from "./openai-responses-loopback.test-support.js";
import { prepareCompactedInput } from "./openai-responses-params-internal.js";
import {
  completedResponse,
  userMessage,
  wireMessage,
  wireUser,
} from "./openai-stream-cases.test-support.js";

const model: Model<"openai-responses"> = { ...responsesLoopbackModel, input: ["text", "image"] };
const wav: AudioContent = { type: "audio", data: "UklGRgQAAABXQVZF", mimeType: "audio/wav" };
const mp3: AudioContent = { type: "audio", data: "SUQzBAAAAAAAFA==", mimeType: "audio/mpeg" };
const text = (value: string) => ({ type: "text" as const, text: value });
const wireWav = { type: "input_audio", input_audio: { format: "wav", data: wav.data } };
const wireMp3 = { type: "input_audio", input_audio: { format: "mp3", data: mp3.data } };
const transport = createOpenAIResponsesTransportStreamFn();
const options = {
  apiKey: "synthetic-key",
  transport: "sse",
  [PROVIDER_MODEL_INPUT]: ["text", "image", "audio"],
} satisfies ProviderStreamOptions;

async function loopback() {
  const server = await createResponsesLoopbackServer((turn) => [
    completedResponse(`resp_${turn}`, [wireMessage(`msg_${turn}`, `answer ${turn}`)]),
  ]);
  onTestFinished(() => server.close());
  return server;
}

it.each([
  ["direct", streamOpenAIResponses],
  ["simple", streamSimpleOpenAIResponses],
  ["managed", transport],
] as const)("sends %s audio in original user block order over HTTP", async (_, stream) => {
  const server = await loopback();
  const context = { messages: [userMessage("canonical")] };
  const image = {
    type: "image" as const,
    mimeType: "image/gif",
    data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
  };
  const projected: ProviderContext = {
    messages: [{ ...userMessage(""), content: [text("before"), wav, image, mp3, text("after")] }],
  };
  const handoff = vi.fn(async () => projected);
  const result = await (
    await stream(model, context, { ...options, [PROVIDER_CONTEXT_HANDOFF]: handoff })
  ).result();
  expect(result.stopReason).toBe("stop");
  expect(handoff).toHaveBeenCalledOnce();
  expect(context.messages).toEqual([userMessage("canonical")]);
  expect(model.input).toEqual(["text", "image"]);
  expect(server.requests[0]?.input).toEqual([
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "before" },
        wireWav,
        { type: "input_image", detail: "auto", image_url: `data:image/gif;base64,${image.data}` },
        wireMp3,
        { type: "input_text", text: "after" },
      ],
    },
  ]);
});

it.each([
  ["direct", streamOpenAIResponses],
  ["simple", streamSimpleOpenAIResponses],
  ["managed", transport],
] as const)(
  "sends %s user and tool-result recordings in the shape the custom endpoint declares",
  async (_, stream) => {
    const server = await loopback();
    const context = { messages: [userMessage("canonical")] };
    // Read-tool recordings reach the request as a user message after their tool result.
    const projected: ProviderContext = {
      messages: [
        { ...userMessage(""), content: [wav] },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_read|fc_read", name: "read", arguments: {} }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "call_read|fc_read",
          toolName: "read",
          content: [text("Read audio file")],
          isError: false,
          timestamp: 3,
        },
        {
          role: "user",
          synthetic: true,
          readAudio: true,
          content: [text("Recording from tool result call_read|fc_read:"), mp3],
          timestamp: 3,
        },
      ],
    };
    const requestOptions = { ...options, [PROVIDER_CONTEXT_HANDOFF]: async () => projected };
    for (const compat of [undefined, { requiresAudioUrl: true }]) {
      const custom = { ...model, baseUrl: server.baseUrl, compat };
      const result = await (await stream(custom, context, requestOptions)).result();
      expect(result.stopReason).toBe("stop");
    }
    const audioParts = server.requests.map((request) =>
      (request.input as { content?: { type: string }[] }[]).flatMap((item) =>
        Array.isArray(item.content)
          ? item.content.filter((part) => part.type === "input_audio")
          : [],
      ),
    );
    expect(audioParts).toEqual([
      [wireWav, wireMp3],
      [
        { type: "input_audio", audio_url: `data:audio/wav;base64,${wav.data}` },
        { type: "input_audio", audio_url: `data:audio/mpeg;base64,${mp3.data}` },
      ],
    ]);
  },
);

it.each([
  ["direct", streamOpenAIResponses],
  ["managed", transport],
] as const)("keeps %s unsupported media out of requests", async (_, stream) => {
  const server = await loopback();
  const context = { messages: [userMessage("Audio omitted")] };
  const handoff = vi.fn(async () => ({
    messages: [{ ...userMessage(""), content: [{ ...wav, mimeType: "audio/ogg" }] }],
  }));
  const requestOptions = { ...options, [PROVIDER_CONTEXT_HANDOFF]: handoff };
  const fallback = await (
    await stream(model, context, { ...requestOptions, [PROVIDER_MODEL_INPUT]: model.input })
  ).result();
  expect(fallback.stopReason).toBe("stop");
  expect(handoff).not.toHaveBeenCalled();
  expect(server.requests[0]?.input).toEqual([wireUser("Audio omitted")]);
  const invalid = await (await stream(model, context, requestOptions)).result();
  expect(invalid.stopReason).toBe("stop");
  expect(server.requests[1]?.input).toEqual([
    wireUser("(audio omitted: expected WAV or MP3 audio)"),
  ]);
});

it("rebuilds a prepared compacted request when the handoff supplies audio", async () => {
  const server = await loopback();
  const context = { messages: [userMessage("after compaction")] };
  const prepared = prepareCompactedInput(model, context, options, new Set());
  const requestOptions = {
    ...options,
    takeCompactedInput: prepared.take,
    missingCompactedDeadline: prepared.evidence,
    [PROVIDER_CONTEXT_HANDOFF]: async () => ({
      messages: [{ ...userMessage(""), content: [text("after compaction"), mp3] }],
    }),
  };
  const result = await (await transport(model, context, requestOptions)).result();
  expect(result.stopReason).toBe("stop");
  expect(prepared.input).toEqual([wireUser("after compaction")]);
  expect(server.requests[0]?.input).toEqual([
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "after compaction" }, wireMp3],
    },
  ]);
});

it("continues matching audio-only history and replays when its bytes change", async () => {
  const server = await loopback();
  const sessionId = "audio-history";
  const scope = claimConversationProviderState(sessionId);
  const first = userMessage("");
  const run = async (audio: AudioContent, ...tail: Context["messages"]) => {
    const requestOptions = {
      ...options,
      sessionId,
      [PROVIDER_STATE_SCOPE]: scope,
      [PROVIDER_CONTEXT_HANDOFF]: async () => ({
        messages: [{ ...first, content: [text(""), audio] }, ...tail],
      }),
      onPayload: (payload: unknown) => Object.assign({}, payload, { store: true }),
    } satisfies ProviderStreamOptions;
    return (await transport(model, { messages: [first, ...tail] }, requestOptions)).result();
  };
  const answer = await run(wav);
  const next = userMessage("continue", 2);
  const second = await run(wav, answer, next);
  const changed = { ...wav, data: "UklGRggAAABXQVZFAAAAAA==" };
  const third = await run(changed, answer, next, second, userMessage("again", 3));
  expect([answer.stopReason, second.stopReason, third.stopReason]).toEqual([
    "stop",
    "stop",
    "stop",
  ]);
  expect(server.requests[0]?.input).toEqual([
    { type: "message", role: "user", content: [wireWav] },
  ]);
  expect(server.requests[1]).toMatchObject({
    previous_response_id: "resp_1",
    input: [wireUser("continue")],
  });
  expect(server.requests[2]).not.toHaveProperty("previous_response_id");
  expect(server.requests[2]?.input).toContainEqual({
    type: "message",
    role: "user",
    content: [{ type: "input_audio", input_audio: { format: "wav", data: changed.data } }],
  });
});
