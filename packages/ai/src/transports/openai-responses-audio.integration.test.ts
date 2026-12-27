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

it("projects video references for an image-only model without enabling audio", async () => {
  const server = await loopback();
  const context = {
    messages: [userMessage("canonical")],
    tools: [
      {
        name: "video_view",
        description: "View video",
        parameters: { type: "object" as const, properties: {} },
      },
    ],
  };
  const imageOnly = {
    ...options,
    [PROVIDER_MODEL_INPUT]: ["text", "image"],
    [PROVIDER_CONTEXT_HANDOFF]: async () => ({
      messages: [userMessage("video_view source_ref=clip")],
    }),
  } satisfies ProviderStreamOptions;
  const result = await (await transport(model, context, imageOnly)).result();
  expect(result.stopReason).toBe("stop");
  expect(server.requests[0]?.input).toEqual([wireUser("video_view source_ref=clip")]);
});

it.each(["replacement", "replay"] as const)("keeps video sound out of a %s", async (mode) => {
  const { VIDEO_TOOL_AUDIO } = await import("../provider-types.js");
  const { convertProviderResponsesMessages } =
    await import("./openai-responses-replay-messages-internal.js");
  const { createAssistant } = await import("./openai-responses-prompt-observer.test-support.js");
  const call = createAssistant(
    model,
    [{ type: "toolCall", id: "call_clip", name: "video_view", arguments: {} }],
    { stopReason: "toolUse" },
  );
  const marker = Object.freeze(text("Audio available"));
  const result = Object.freeze({
    role: "toolResult" as const,
    toolCallId: "call_clip",
    toolName: "video_view",
    isError: false,
    timestamp: 2,
    content: [marker],
  });
  Object.freeze(result.content);
  const clips = new Map([[result.toolCallId, { marker, text: marker.text, data: wav.data }]]);
  const send = (message: typeof result, active: boolean) =>
    JSON.stringify(
      convertProviderResponsesMessages(
        model,
        { messages: [call, message], ...(active ? { [VIDEO_TOOL_AUDIO]: clips } : {}) },
        new Set([model.provider]),
        { providerInput: ["text", "image", "audio"] },
      ),
    );
  expect(send(result, true)).toContain(wav.data);
  const replacement = { ...result, content: [text("withheld")] };
  expect(mode === "replacement" ? send(replacement, true) : send(result, false)).not.toContain(
    wav.data,
  );
});

async function videoSoundFixture() {
  const { VIDEO_TOOL_AUDIO } = await import("../provider-types.js");
  const { convertProviderResponsesMessages } =
    await import("./openai-responses-replay-messages-internal.js");
  const { createAssistant } = await import("./openai-responses-prompt-observer.test-support.js");
  const ids = ["call_a", "call_b"];
  const call = createAssistant(
    model,
    ids.map((id) => ({ type: "toolCall" as const, id, name: "video_view", arguments: {} })),
    { stopReason: "toolUse" },
  );
  const markers = ids.map((id) => ({ id, marker: text(`Audio available ${id}`) }));
  const results = markers.map(({ id, marker }) => ({
    role: "toolResult" as const,
    toolCallId: id,
    toolName: "video_view",
    isError: false,
    timestamp: 2,
    content: [marker],
  }));
  const clips = new Map(
    markers.map(({ id, marker }) => [id, { marker, text: marker.text, data: wav.data }]),
  );
  const send = (messages: Context["messages"], active: boolean) =>
    convertProviderResponsesMessages(
      model,
      { messages, ...(active ? { [VIDEO_TOOL_AUDIO]: clips } : {}) },
      new Set([model.provider]),
      { providerInput: ["text", "image", "audio"] },
    );
  return { messages: [call, ...results], send };
}

it("sends video sound as ordinary user audio after the whole tool result batch", async () => {
  const { messages, send } = await videoSoundFixture();
  const wire = send(messages, true);
  expect(wire.map((item) => item.type)).toEqual([
    "function_call",
    "function_call",
    "function_call_output",
    "function_call_output",
    "message",
  ]);
  expect(JSON.stringify(wire.slice(0, 4))).not.toContain(wav.data);
  expect(wire[4]).toMatchObject({
    role: "user",
    content: [{ type: "input_text" }, wireWav, { type: "input_text" }, wireWav],
  });
});

it("adds video sound outside the reused tool result projection", async () => {
  const { configureAiTransportHost, getAiTransportHost } = await import("../host.js");
  const { freezeJsonSnapshot, isDeeplyFrozenPlainData } =
    await import("../../../../src/shared/immutable-data.js");
  const host = getAiTransportHost();
  onTestFinished(() => configureAiTransportHost(host));
  configureAiTransportHost({ immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData } });
  const { messages, send } = await videoSoundFixture();
  const frozen = messages.map(freezeJsonSnapshot);
  const first = send(frozen, true);
  expect(JSON.stringify(first)).toContain(wav.data);
  const replay = send(frozen, false);
  // The same output object shows the second conversion came from the cache.
  expect(replay[2]).toBe(first[2]);
  expect(JSON.stringify(replay)).not.toContain(wav.data);
});
