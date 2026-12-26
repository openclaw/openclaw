import { afterEach, expect, it, vi } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../../../packages/ai/src/host.js";
import { createAnthropicMessagesTransportStreamFn } from "../../../packages/ai/src/transports/anthropic-transport-stream.js";
import { modelRequestBodyState } from "../../../packages/ai/src/transports/model-request-body.js";
import { createOpenAICompletionsTransportStreamFn } from "../../../packages/ai/src/transports/openai-completions-transport.js";
import {
  createAzureOpenAIResponsesTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "../../../packages/ai/src/transports/openai-responses-client.js";
import * as fx from "../../../packages/ai/src/transports/openai-responses-prompt-observer.test-support.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";

const originalHost = getAiTransportHost();
afterEach(() => configureAiTransportHost(originalHost));

const model = (api: string) =>
  makeProviderModelFixture({
    id: "fixture-model",
    provider: api === "anthropic-messages" ? "anthropic" : "custom",
    api,
    baseUrl: "https://provider.invalid/v1",
  } as never);

const text = (value: string) => ({ type: "text", text: value });
const EVERYWHERE = "only in metadata, instructions or tool output";
const sentUserText = {
  input: [
    { role: "user", content: [{ type: "input_text", text: "sent" }, { type: "input_image" }] },
    { type: "function_call_output", output: EVERYWHERE },
    { role: "developer", content: EVERYWHERE },
    { role: "user", content: "sent too", metadata: { note: EVERYWHERE } },
  ],
  messages: [
    { role: "user", content: [text("sent")] },
    { role: "assistant", content: [text(EVERYWHERE)] },
    { role: "user", content: "sent too" },
  ],
  metadata: { user_id: EVERYWHERE },
  instructions: EVERYWHERE,
};

it.each([
  ["openai-responses", createOpenAIResponsesTransportStreamFn(), "input"],
  ["azure-openai-responses", createAzureOpenAIResponsesTransportStreamFn(), "input"],
  ["openai-completions", createOpenAICompletionsTransportStreamFn(), "messages"],
  ["anthropic-messages", createAnthropicMessagesTransportStreamFn(), "messages"],
] as const)("reports the user text the %s transport sends", async (api, stream, field) => {
  let requests = 0;
  configureAiTransportHost({
    ...originalHost,
    buildModelFetch: () => async () => {
      requests++;
      return Response.json({ error: { message: "stop here" } }, { status: 400 });
    },
  });
  const options = {
    apiKey: "synthetic",
    onPayload: (payload: unknown) => ({
      ...(payload as object),
      metadata: sentUserText.metadata,
      instructions: sentUserText.instructions,
      [field]: sentUserText[field],
    }),
  };
  const send = async () => {
    const whole = (value: unknown) =>
      typeof value === "string" && value.includes('"sent"') && value.includes('"sent too"');
    const stringify = vi.spyOn(JSON, "stringify");
    const parse = vi.spyOn(JSON, "parse");
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    try {
      await (await stream(model(api), fx.createContext("raw"), options)).result();
      return {
        written: stringify.mock.results.filter(({ value }) => whole(value)).length,
        read: parse.mock.calls.filter(([json]) => whole(json)).length,
        decoded: decode.mock.results.filter(({ value }) => whole(value)).length,
      };
    } finally {
      stringify.mockRestore();
      parse.mockRestore();
      decode.mockRestore();
    }
  };
  const unreported = await send();
  const readers: Array<(() => string[]) | undefined> = [];
  modelRequestBodyState(options).onDispatch = (read) => readers.push(read);
  expect(await send()).toEqual(unreported);
  expect(requests).toBe(2);
  expect(readers.map((read) => read?.())).toEqual([["sent", "sent too"]]);
});

it.each([
  { name: "an answer", delta: { content: "done" }, confirms: true },
  { name: "a refusal", delta: { refusal: "I can't help with that." }, confirms: false },
])(
  "keeps the report of a Completions request after $name: $confirms",
  async ({ delta, confirms }) => {
    configureAiTransportHost({
      ...originalHost,
      buildModelFetch: () => async () =>
        new Response(
          [{ delta }, { delta: {}, finish_reason: "stop" }]
            .map((choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`)
            .join("") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    const options = { apiKey: "synthetic" };
    let reported = false;
    modelRequestBodyState(options).onDispatch = (read) => {
      reported = read!().length > 0;
    };
    const stream = createOpenAICompletionsTransportStreamFn();
    const message = await (
      await stream(model("openai-completions"), fx.createContext("raw"), options)
    ).result();
    expect(message.stopReason).toBe("stop");
    expect(reported).toBe(confirms);
  },
);
