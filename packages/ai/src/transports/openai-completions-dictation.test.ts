import { createAssistantMessageEventStream } from "@openclaw/llm-core/event-stream";
import { describe, expect, it, vi } from "vitest";
import { createApiRegistry } from "../api-registry.js";
import { streamSimpleOpenAICompletions } from "../providers/openai-completions.js";
import { createLlmRuntime } from "../stream.js";
import type { SimpleStreamOptions } from "../types.js";
import { modelDictationRecording, bindModelInputMessage } from "./dictation.js";
import {
  collectStream,
  startSse,
  withServer,
  writeSse,
} from "./openai-completions-suite.test-support.js";
import { createOpenAICompletionsTransportStreamFn } from "./openai-completions-transport.js";
import { makeCompletionsChunk, makeCompletionsModel } from "./openai-completions.test-support.js";

const audio = "UklGRlc=";
const audioCatalog = { catalogInput: ["text", "audio"] };
function fixture(onPayload?: SimpleStreamOptions["onPayload"]) {
  const source = { role: "user" as const, content: "same", timestamp: 2 };
  const context = { messages: [{ ...source, timestamp: 1 }, source] };
  const options: SimpleStreamOptions = { apiKey: "test", onPayload };
  const recording = {
    matchesInput: bindModelInputMessage(source),
    take: vi.fn<() => string | undefined>().mockReturnValueOnce(audio),
    onCompleted: vi.fn(),
  };
  modelDictationRecording.set(options, recording);
  return { context, options, recording };
}

it("rejects a recorded turn before dispatch when an adapter switches to Messages", () => {
  const { context, options, recording } = fixture();
  const registry = createApiRegistry();
  const dispatch = vi.fn(() => createAssistantMessageEventStream());
  registry.registerApiProvider({
    api: "anthropic-messages",
    stream: dispatch,
    streamSimple: dispatch,
  });
  const runtime = createLlmRuntime(registry);
  const model = {
    ...makeCompletionsModel({ baseUrl: "http://localhost", ...audioCatalog }),
    api: "anthropic-messages" as const,
    compat: undefined,
  };
  expect(() => runtime.streamSimple(model, context, { ...options })).toThrow("Send again as text");
  expect(dispatch).not.toHaveBeenCalled();
  expect(recording.take).not.toHaveBeenCalled();
});

it("keeps the selected WAV on the correct turn under strict message keys", async () => {
  const { context, options } = fixture();
  const run = createOpenAICompletionsTransportStreamFn();
  let sent: unknown;
  await withServer(
    (_req, res, body) => {
      sent = JSON.parse(body).messages;
      startSse(res);
      writeSse(res, makeCompletionsChunk({ content: "ok" }, "stop"));
      res.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const base = makeCompletionsModel({ baseUrl, ...audioCatalog });
      const model = { ...base, compat: { ...base.compat, strictMessageKeys: true } };
      expect((await collectStream(run(model, context, options))).result.stopReason).toBe("stop");
    },
  );
  expect(sent).toEqual([
    { role: "user", content: "same" },
    {
      role: "user",
      content: [
        { type: "text", text: "same" },
        { type: "input_audio", input_audio: { data: audio, format: "wav" } },
      ],
    },
  ]);
});

describe.each([
  ["managed", createOpenAICompletionsTransportStreamFn()],
  ["direct", streamSimpleOpenAICompletions],
] as const)("%s Chat Completions dictation", (_, run) => {
  it("sends WAV only on the bound turn after hooks and keeps subsequent history text-only", async () => {
    const bodies: unknown[] = [];
    let observed: unknown;
    const { context, options, recording } = fixture((payload) => {
      observed = payload;
    });
    await withServer(
      (_req, res, body) => {
        bodies.push(JSON.parse(body));
        startSse(res);
        writeSse(res, makeCompletionsChunk({ content: "ok" }, "stop"));
        res.end("data: [DONE]\n\n");
      },
      async (baseUrl) => {
        const model = makeCompletionsModel({
          baseUrl,
          ...audioCatalog,
          compat: { supportsStore: true },
        });
        expect((await collectStream(run(model, context, options))).result.stopReason).toBe("stop");
        expect(recording.onCompleted).toHaveBeenCalledOnce();
        expect(JSON.stringify([observed, context])).not.toContain(audio);
        expect(
          (await collectStream(run(model, context, { apiKey: "test" }))).result.stopReason,
        ).toBe("stop");
      },
    );
    const text = { role: "user", content: "same" };
    expect(bodies).toMatchObject([
      {
        store: false,
        messages: [
          text,
          {
            role: "user",
            content: [
              { type: "text", text: "same" },
              { type: "input_audio", input_audio: { data: audio, format: "wav" } },
            ],
          },
        ],
      },
      { messages: [text, text] },
    ]);
  });
  it("omits unsupported store and preserves the spent recording on an empty length stop", async () => {
    const { context, options, recording } = fixture();
    let sent: unknown;
    await withServer(
      (_req, res, body) => {
        sent = JSON.parse(body);
        startSse(res);
        writeSse(res, makeCompletionsChunk({}, "length"));
        res.end("data: [DONE]\n\n");
      },
      async (baseUrl) => {
        const model = makeCompletionsModel({
          baseUrl,
          ...audioCatalog,
          compat: { supportsStore: false },
        });
        const { result } = await collectStream(run(model, context, options));
        expect(result).toMatchObject({ stopReason: "length", content: [] });
      },
    );
    expect(sent).toHaveProperty("messages.1.content.1.input_audio.data", audio);
    expect.soft(sent).not.toHaveProperty("store");
    expect(recording.onCompleted).not.toHaveBeenCalled();
  });
  it("rejects a string-only route before consuming the recording", async () => {
    const { context, options, recording } = fixture();
    const base = makeCompletionsModel({ baseUrl: "http://127.0.0.1:1", ...audioCatalog });
    const model = { ...base, compat: { ...base.compat, requiresStringContent: true } };
    const { result } = await collectStream(run(model, context, options));
    expect(result.errorMessage).toContain("Send again as text");
    expect(recording.take).not.toHaveBeenCalled();
  });
  it("does not replay an uncertain request", async () => {
    const { context, options, recording } = fixture();
    let count = 0;
    await withServer(
      (_req, res) => {
        count++;
        res.writeHead(503);
        res.end();
      },
      async (baseUrl) => {
        const model = makeCompletionsModel({ baseUrl, ...audioCatalog });
        for (let i = 0; i < 2; i++) {
          expect((await collectStream(run(model, context, options))).result.stopReason).toBe(
            "error",
          );
        }
      },
    );
    expect(count).toBe(1);
    expect(recording.onCompleted).not.toHaveBeenCalled();
  });
  it.each(["lost", "duplicated"])(
    "rejects %s identity before consuming the recording",
    async (change) => {
      const { context, options, recording } = fixture((payload) => {
        if (change === "lost") {
          return structuredClone(payload);
        }
        if (
          payload &&
          typeof payload === "object" &&
          "messages" in payload &&
          Array.isArray(payload.messages)
        ) {
          payload.messages.push(payload.messages.at(-1));
        }
        return undefined;
      });
      const model = makeCompletionsModel({
        baseUrl: "http://127.0.0.1:1",
        ...audioCatalog,
      });
      const { result } = await collectStream(run(model, context, options));
      expect(result.errorMessage).toContain("ambiguous dictation input");
      expect(recording.take).not.toHaveBeenCalled();
    },
  );
});
