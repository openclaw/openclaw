import http from "node:http";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import * as httpFixtures from "../../../../test/helpers/gateway-integration-fixtures.js";
import { createDeferred, withinTest } from "../../../../test/helpers/promise.js";
import { configureAiTransportHost } from "../host.js";
import { createBoundedMistralFetcher, streamMistral } from "./mistral.js";
import { makeProviderModel } from "./provider-model.test-support.js";
import { makeStallingStream, serializeSse } from "./provider-stream.test-support.js";

const MAX = 16 * 1024 * 1024;
const TOTAL = 18 * 1024 * 1024;

async function withServer<T>(handler: http.RequestListener, run: (url: string) => Promise<T>) {
  const server = http.createServer(handler);
  const url = await httpFixtures.listenLoopback(server);
  try {
    return await run(url);
  } finally {
    await httpFixtures.closeHttpServer(server);
  }
}

describe("Mistral bounded-stream-read real wire proof (loopback http.createServer)", () => {
  it("caps an oversized body streamed chunked over real wire", async () => {
    const fetcher = createBoundedMistralFetcher(fetch);
    const chunk = Buffer.alloc(1024 * 1024);
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        let sent = 0;
        const tick = setInterval(() => {
          if (sent < 18) {
            res.write(chunk);
            sent++;
          } else {
            clearInterval(tick);
            res.end();
          }
        }, 1);
      },
      async (url) => {
        const response = await fetcher(url);
        const captured = await response.arrayBuffer().catch((error: unknown) => error);
        assert.instanceOf(captured, Error);
        const match = captured.message.match(
          /mistral: stream body exceeds \d+ bytes \(got (\d+)\)/,
        );
        expect(match).not.toBeNull();
        const got = Number(match?.[1]);
        expect(got).toBeGreaterThan(MAX);
        expect(got).toBeLessThan(TOTAL);
      },
    );
  });
});

describe("Mistral bounded-stream-read direct (synthetic ReadableStream)", () => {
  it("finishes wrapped response cancellation after handing cleanup upstream", async ({
    signal,
  }) => {
    let cancelStarted = false;
    const upstreamBody = makeStallingStream([], () => {
      cancelStarted = true;
      return new Promise<void>(() => {});
    });
    const fetcher = createBoundedMistralFetcher(
      async () => new Response(upstreamBody, { status: 200 }),
    );
    const wrapped = await fetcher("http://unused.invalid/");
    const reader = wrapped.body?.getReader();
    assert(reader, "bounded Mistral response did not expose a body reader");

    await expect(withinTest(reader.cancel("done"), signal)).resolves.toBeUndefined();
    expect(cancelStarted).toBe(true);
    reader.releaseLock();
  });
});

type MistralTerminalFixture = {
  finishReason: string | null;
  done: boolean;
  abort?: boolean;
  toolArguments?: string[];
  text?: string | Array<{ type: "text"; text: string }>;
  followupTexts?: Array<string | Array<{ type: "text"; text: string }>>;
};

async function streamMistralTerminalFixture(fixture: MistralTerminalFixture) {
  return withServer(
    (request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      const toolCalls = fixture.toolArguments?.map((args, index) => ({
        index,
        id: `call_${index}`,
        type: "function",
        function: { name: `tool_${index}`, arguments: args },
      }));
      const write = (content: MistralTerminalFixture["text"], initial = false) =>
        response.write(
          serializeSse([
            {
              id: "mistral-terminal-owner-proof",
              ...(initial ? { object: "chat.completion.chunk", created: 1 } : {}),
              model: "mistral-large-latest",
              choices: [
                {
                  index: 0,
                  delta: {
                    content: content ?? null,
                    ...(initial && toolCalls ? { tool_calls: toolCalls } : {}),
                  },
                  finish_reason: fixture.finishReason,
                },
              ],
              ...(initial
                ? { usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }
                : {}),
            },
          ]),
        );
      write(fixture.text, true);
      for (const content of fixture.followupTexts ?? []) {
        write(content);
      }
      if (fixture.abort) {
        return;
      }
      response.end(fixture.done ? "data: [DONE]\n\n" : "");
    },
    async (baseUrl) => {
      const model = makeProviderModel("mistral-conversations", "mistral", "mistral-large-latest", {
        baseUrl,
        reasoning: false,
      });
      const abort = new AbortController();
      const stream = streamMistral(
        model,
        { messages: [{ role: "user", content: "Inspect only", timestamp: 1 }] },
        { apiKey: "redacted-fixture-token", ...(fixture.abort ? { signal: abort.signal } : {}) },
      );
      const events: string[] = [];
      const textIndexes: number[] = [];
      for await (const event of stream) {
        events.push(event.type);
        if (event.type === "text_delta") {
          assert.isDefined(event.partial);
          textIndexes.push(event.contentIndex);
        }
        if (fixture.abort && event.type === "toolcall_delta") {
          abort.abort(new Error("Operator canceled the incomplete tool"));
        }
      }
      return { result: await stream.result(), events, textIndexes };
    },
  );
}

describe("Mistral terminal ownership through the installed SDK and real HTTP/SSE", () => {
  it("preserves text and tool transitions across wire content forms", async () => {
    const { result, events, textIndexes } = await streamMistralTerminalFixture({
      text: [{ type: "text", text: "before" }],
      followupTexts: ["after"],
      finishReason: "tool_calls",
      done: true,
      toolArguments: ["{}"],
    });
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toEqual([
      { type: "text", text: "before" },
      expect.objectContaining({ type: "toolCall", name: "tool_0", arguments: {} }),
      { type: "text", text: "after" },
    ]);
    expect(textIndexes).toEqual([0, 2]);
    expect(events).toEqual(
      "start text_start text_delta text_end toolcall_start toolcall_delta text_start text_delta text_end toolcall_end done".split(
        " ",
      ),
    );
  });

  const partial = { type: "text", text: "Safe partial answer" };
  const eofError = "Mistral stream ended without a terminal finish reason";
  const unknownError = "Provider finish_reason: provider_guardrail";
  const badJson = expect.stringContaining("invalid JSON arguments");
  it.each([
    ["operator cancellation", null, false, true, "aborted", undefined, undefined],
    ["EOF", null, false, false, "error", eofError, "error"],
    ["unknown terminal", "provider_guardrail", true, false, "error", unknownError, "error"],
    ["malformed tool terminal", "tool_calls", true, false, "error", badJson, "error"],
    ["model_length alias", "model_length", true, false, "length", undefined, "done"],
  ] as const)(
    "never executes incomplete arguments after %s",
    async (_name, finishReason, done, abort, stopReason, errorMessage, terminalEvent) => {
      const { result, events } = await streamMistralTerminalFixture({
        finishReason,
        done,
        abort,
        toolArguments: ['{"action":"delete_all"'],
        ...(abort ? {} : { text: partial.text }),
      });
      expect(result.stopReason).toBe(stopReason);
      if (errorMessage !== undefined) {
        expect(result.errorMessage).toEqual(errorMessage);
      }
      if (terminalEvent) {
        expect(events).toContain(terminalEvent);
      }
      expect(events).not.toContain("toolcall_end");
      if (abort) {
        expect(result.content).not.toContainEqual(expect.objectContaining({ type: "toolCall" }));
      } else {
        expect(result.content).toEqual([partial]);
      }
    },
  );

  it("drops every pending parallel tool when a later call is truncated", async () => {
    const { result, events } = await streamMistralTerminalFixture({
      finishReason: "length",
      done: true,
      toolArguments: ['{"action":"inspect"}', '{"action":"delete_all"'],
    });
    expect(result.stopReason).toBe("length");
    expect(result.content).toEqual([]);
    expect(events).not.toContain("toolcall_end");
  });

  it("preserves unsafe integers in provider-confirmed tool arguments", async () => {
    const { result, events } = await streamMistralTerminalFixture({
      finishReason: "tool_calls",
      done: true,
      toolArguments: ['{"target":9223372036854775807}'],
    });
    expect(result.content).toContainEqual(
      expect.objectContaining({ type: "toolCall", arguments: { target: "9223372036854775807" } }),
    );
    expect(events).toContain("toolcall_end");
  });
});

describe("Mistral abort cancellation", () => {
  const sse = (deltas: Record<string, unknown>[], finish?: string) =>
    serializeSse(
      deltas.map((delta, i) => ({
        id: "m",
        model: "mistral-large-latest",
        choices: [
          { index: 0, delta, finish_reason: i === deltas.length - 1 ? (finish ?? null) : null },
        ],
      })),
    ) + (finish ? "data: [DONE]\n\n" : "");
  const textSse = sse([{ content: "first" }, { content: "late" }], "stop");
  const thinkSse = sse(
    [
      { content: [{ type: "thinking", thinking: [{ type: "text", text: "t1" }] }] },
      { content: [{ type: "thinking", thinking: [{ type: "text", text: "late" }] }] },
    ],
    "stop",
  );
  const tool = (a: string) => ({
    content: null,
    tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: a } }],
  });
  const toolSse = sse([tool('{"a":'), tool("1}")], "tool_calls");
  const stalledSse = sse([{ content: "first" }]);
  const firstText = [{ type: "text", text: "first" }];
  const firstThink = [{ type: "thinking", thinking: "t1" }];
  const textEvs = "start text_start text_delta error";
  const thinkEvs = "start thinking_start thinking_delta error";
  const toolEvs = "start toolcall_start toolcall_delta error";
  const runAbort = async (
    baseUrl: string,
    abort: AbortController,
    abortOn: string,
    sig?: AbortSignal,
  ) => {
    const model = makeProviderModel("mistral-conversations", "mistral", "mistral-large-latest", {
      baseUrl,
      reasoning: false,
    });
    const stream = streamMistral(
      model,
      { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
      { apiKey: "k", signal: abort.signal },
    );
    const events: string[] = [];
    const loop = (async () => {
      for await (const event of stream) {
        events.push(event.type);
        if (event.type === abortOn) {
          abort.abort(new Error(`aborted ${abortOn}`));
        }
      }
    })();
    await (sig ? withinTest(loop, sig) : loop);
    return { result: await stream.result(), events };
  };

  afterEach(() => configureAiTransportHost({}));

  it.for([
    ["before-consumption", false, textSse, "error", []],
    ["start", false, textSse, "start error", []],
    ["text_delta", false, textSse, textEvs, firstText],
    ["thinking_delta", false, thinkSse, thinkEvs, firstThink],
    ["toolcall_delta", false, toolSse, toolEvs, []],
    ["text_delta", true, stalledSse, textEvs, firstText],
  ] as const)(
    "stops buffered SSE and cancels stream when aborted on %s (stalled=%s)",
    async ([abortOn, hang, frames, evs, content], { signal }) => {
      const abort = new AbortController();
      let cancels = 0;
      const body = makeStallingStream([new TextEncoder().encode(frames)], () => {
        cancels += 1;
        return hang ? new Promise<void>(() => {}) : undefined;
      });
      configureAiTransportHost({
        buildModelFetch: () => async () => {
          const res = new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
          if (abortOn === "before-consumption") {
            abort.abort(new Error("aborted before consumption"));
          }
          return res;
        },
      });
      const { result, events } = await runAbort("https://api.mistral.ai", abort, abortOn, signal);
      expect(result).toMatchObject({ stopReason: "aborted", content });
      expect(events).toEqual(evs.split(" "));
      expect(cancels).toBe(1);
    },
  );

  it("drops buffered SSE frames after abort over loopback HTTP", async () => {
    const sameFrameText = sse(
      [
        {
          content: [
            { type: "text", text: "first" },
            { type: "text", text: "late" },
          ],
        },
      ],
      "stop",
    );
    const sameFrameThink = sse(
      [
        {
          content: [
            { type: "thinking", thinking: [{ type: "text", text: "t1" }] },
            { type: "text", text: "late" },
          ],
        },
      ],
      "stop",
    );
    const sameFrameTool = sse(
      [{ content: "first", tool_calls: tool('{"a":1}').tool_calls }],
      "tool_calls",
    );
    for (const [frames, abortOn, evs, content] of [
      [textSse, "text_delta", textEvs, firstText],
      [sameFrameText, "text_delta", textEvs, firstText],
      [sameFrameThink, "thinking_delta", thinkEvs, firstThink],
      [sameFrameTool, "text_delta", textEvs, firstText],
    ] as const) {
      await withServer(
        (req, res) => {
          req.resume();
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(frames);
        },
        async (baseUrl) => {
          const { result, events } = await runAbort(baseUrl, new AbortController(), abortOn);
          expect(result).toMatchObject({ stopReason: "aborted", content });
          expect(events).toEqual(evs.split(" "));
        },
      );
    }
  });

  it("aborts immediately at the 64-frame scheduler boundary under fake timers", async () => {
    vi.useFakeTimers();
    try {
      const frames = sse(Array.from({ length: 65 }, (_, i) => ({ content: `f${i}` })));
      let cancels = 0;
      const body = makeStallingStream([new TextEncoder().encode(frames)], () => {
        cancels += 1;
      });
      configureAiTransportHost({
        buildModelFetch: () => async () =>
          new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
      });
      const abort = new AbortController();
      const model = makeProviderModel("mistral-conversations", "mistral", "mistral-large-latest", {
        baseUrl: "https://api.mistral.ai",
        reasoning: false,
      });
      const stream = streamMistral(
        model,
        { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
        { apiKey: "k", signal: abort.signal },
      );
      let deltas = 0;
      const reached = createDeferred<void>();
      const consuming = (async () => {
        for await (const event of stream) {
          if (event.type === "text_delta" && ++deltas === 64) {
            reached.resolve();
          }
        }
        return await stream.result();
      })();
      await reached.promise;
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
      expect([deltas, cancels]).toEqual([64, 0]);
      abort.abort(new Error("aborted at scheduler boundary"));
      expect(await consuming).toMatchObject({ stopReason: "aborted" });
      expect(cancels).toBe(1);
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });
});
