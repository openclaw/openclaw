import type { AddressInfo } from "node:net";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceResponseOutcome,
} from "openclaw/plugin-sdk/realtime-voice";
import { withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { buildXaiRealtimeVoiceProvider } from "./realtime-voice-provider.js";

type CaptureRealtimeOutcomeOptions = {
  onIncompleteTranscript?: (text: string) => void;
  closeOnToolCall?: boolean;
  completeQueuedResponse?: boolean;
  queuedUserMessage?: string;
  throwOnResponseDone?: boolean;
};

async function captureRealtimeOutcome(
  eventInput: Record<string, unknown> | Record<string, unknown>[],
  options: CaptureRealtimeOutcomeOptions = {},
) {
  const events = Array.isArray(eventInput) ? eventInput : [eventInput];
  const callbackOrder: string[] = [];
  const errors: string[] = [];
  const outcomes: RealtimeVoiceResponseOutcome[] = [];
  const transcripts: Array<{ speaker: string; text: string; final: boolean }> = [];
  const tools: Parameters<NonNullable<RealtimeVoiceBridgeCreateRequest["onToolCall"]>>[0][] = [];
  const clientEvents: string[] = [];
  const finished = createDeferred<void>();
  const responseCreatedHandled = createDeferred<void>();
  const waitFor = (promise: Promise<void>, phase: string) =>
    withTimeout(promise, 2_000, { message: `timed out waiting for ${phase}` });
  let socket: WebSocket;
  const send = (...batch: Record<string, unknown>[]) =>
    batch.forEach((event) => socket.send(JSON.stringify(event)));
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1", maxPayload: 1024 * 1024 });
  wss.on("connection", (ws) => {
    socket = ws;
    ws.on("message", (message) => {
      const { type } = JSON.parse(rawDataToString(message, "utf8")) as { type: string };
      clientEvents.push(type);
      if (type === "response.create" && options.queuedUserMessage) {
        if (options.completeQueuedResponse) {
          send(
            { type: "response.created", response: { id: "response_2" } },
            terminal("completed", { id: "response_2" }),
          );
        } else {
          finished.resolve();
        }
      } else if (type === "session.update") {
        send({ type: "session.updated" });
      }
    });
  });
  await new Promise<void>((resolve) => {
    wss.once("listening", resolve);
  });
  const port = (wss.address() as AddressInfo).port;
  const bridge = buildXaiRealtimeVoiceProvider().createBridge({
    providerConfig: { apiKey: "fixture-value", baseUrl: `http://127.0.0.1:${port}/v1` },
    ...(options.onIncompleteTranscript
      ? { onIncompleteTranscript: options.onIncompleteTranscript }
      : {}),
    onAudio() {},
    onClearAudio() {},
    onError: (error) => errors.push(error.message),
    onResponseDone: (responseOutcome) => {
      callbackOrder.push("outcome");
      outcomes.push(responseOutcome);
      if (responseOutcome.responseId === "response_2") {
        finished.resolve();
      }
      if (options.throwOnResponseDone && responseOutcome.responseId === "response_1") {
        throw new Error("consumer callback failed");
      }
    },
    onTranscript: (speaker, text, final) => {
      callbackOrder.push("transcript");
      transcripts.push({ speaker, text, final });
    },
    onToolCall: (tool) => {
      callbackOrder.push("tool");
      tools.push(tool);
      if (options.closeOnToolCall) {
        void bridge.close();
      }
    },
    onEvent: (observed) => {
      if (observed.direction !== "server") {
        return;
      }
      if (observed.type === "response.done") {
        callbackOrder.push("terminal");
      }
      if (observed.type === "response.created") {
        responseCreatedHandled.resolve();
      }
      if (observed.type === events.at(-1)?.type && !options.queuedUserMessage) {
        finished.resolve();
      }
    },
  });

  try {
    await bridge.connect();
    send({ type: "response.created", response: { id: "response_1" } });
    await waitFor(responseCreatedHandled.promise, "response.created");
    if (options.queuedUserMessage) {
      bridge.sendUserMessage?.(options.queuedUserMessage);
    }
    send(...events);
    await (options.queuedUserMessage
      ? waitFor(finished.promise, "queued response completion")
      : finished.promise);
    return { callbackOrder, errors, outcomes, transcripts, tools, clientEvents };
  } finally {
    await bridge.close();
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  }
}

const completedTool = {
  id: "item_tool",
  type: "function_call",
  call_id: "call_tool",
  name: "lookup_weather",
  arguments: JSON.stringify({ city: "Paris" }),
};
const expectedTool = {
  itemId: "item_tool",
  callId: "call_tool",
  name: "lookup_weather",
  args: { city: "Paris" },
};

function terminal(status?: string, response: Record<string, unknown> = {}) {
  return {
    type: "response.done",
    response: status === undefined ? response : { status, ...response },
  };
}

function scenario(
  name: string,
  event: Parameters<typeof captureRealtimeOutcome>[0],
  status?: "failed" | "completed",
  message?: string,
) {
  return { name, event, outcomes: status ? [{ status, ...(message ? { message } : {}) }] : [] };
}

function assistantAudio(transcript: string) {
  return { type: "message", role: "assistant", content: [{ type: "output_audio", transcript }] };
}

const toolArguments = {
  type: "response.function_call_arguments.done",
  item_id: completedTool.id,
  call_id: completedTool.call_id,
  name: completedTool.name,
  arguments: completedTool.arguments,
};

it("drains a queued follow-up when the terminal consumer throws", async () => {
  const outcome = await captureRealtimeOutcome(terminal("failed", { id: "response_1" }), {
    completeQueuedResponse: true,
    queuedUserMessage: "Continue after the terminal callback fails.",
    throwOnResponseDone: true,
  });

  expect(outcome.errors).toEqual([]);
  expect(outcome.outcomes).toEqual([
    {
      responseId: "response_1",
      status: "failed",
      message: "xAI realtime voice response failed",
    },
    { responseId: "response_2", status: "completed" },
  ]);
});

it("keeps valid terminal transcripts beside malformed output and flushes the queued turn", async () => {
  const outcome = await captureRealtimeOutcome(
    terminal("completed", {
      output: [
        null,
        {
          type: "message",
          role: "assistant",
          content: [
            null,
            { type: "output_text", text: "Valid text " },
            { type: "output_audio", transcript: "and audio" },
          ],
        },
      ],
    }),
    {
      queuedUserMessage: "Continue after malformed terminal output.",
    },
  );

  expect(outcome).toEqual({
    callbackOrder: ["transcript", "outcome", "terminal"],
    errors: [],
    outcomes: [{ status: "completed" }],
    transcripts: [{ speaker: "assistant", text: "Valid text and audio", final: true }],
    tools: [],
    clientEvents: ["session.update", "conversation.item.create", "response.create"],
  });
});

it("stops terminal output when a tool callback closes the bridge", async () => {
  const outcome = await captureRealtimeOutcome(
    terminal("completed", {
      id: "response_1",
      output: [
        completedTool,
        { ...completedTool, id: "item_late", call_id: "call_late" },
        assistantAudio("late answer"),
      ],
    }),
    { closeOnToolCall: true },
  );

  expect(outcome.errors).toEqual([]);
  expect(outcome.tools).toEqual([expectedTool]);
  expect(outcome.transcripts).toEqual([]);
  expect(outcome.outcomes).toEqual([{ responseId: "response_1", status: "completed" }]);
  expect(outcome.callbackOrder).toEqual(["tool", "outcome", "terminal"]);
});

it.each([
  scenario(
    "surfaces provider failure details",
    terminal("failed", { status_details: { error: { code: "rate_limit_exceeded" } } }),
    "failed",
    "xAI realtime voice response failed: rate_limit_exceeded",
  ),
  scenario("ignores nonterminal output items", {
    type: "response.output_item.done",
    item: completedTool,
  }),
  scenario(
    "discards buffered and terminal calls after failure",
    [toolArguments, terminal("failed", { output: [completedTool] })],
    "failed",
    "xAI realtime voice response failed",
  ),
  scenario("ignores incomplete replayed calls", {
    type: "conversation.item.created",
    item: { ...completedTool, status: "incomplete" },
  }),
  scenario(
    "ignores incomplete terminal calls",
    terminal("completed", { output: [{ ...completedTool, status: "incomplete" }] }),
    "completed",
  ),
])("$name", async ({ event, outcomes }) => {
  const actual = await captureRealtimeOutcome(event);
  expect(actual).toMatchObject({ errors: [], transcripts: [], tools: [], outcomes });
  if (outcomes.length) {
    expect(actual.callbackOrder.slice(-2)).toEqual(["outcome", "terminal"]);
  }
});

it.each(["failed", "incomplete"])(
  "separates unfinished assistant text on %s for opted-in recorders",
  async (status) => {
    const fragments: string[] = [];
    const result = await captureRealtimeOutcome(
      terminal(status, { output: [assistantAudio("Unfinished")] }),
      { onIncompleteTranscript: (text) => fragments.push(text) },
    );
    expect(result.transcripts).toEqual([]);
    expect(fragments).toEqual(["Unfinished"]);
  },
);

it.each([
  "response.text.done",
  "response.output_text.done",
  "response.output_audio_transcript.done",
])("classifies %s at the response boundary for opted-in recorders", async (type) => {
  const item = {
    type,
    ...(type.endsWith("transcript.done") ? { transcript: "Bring the" } : { text: "Bring the" }),
  };
  const legacy = await captureRealtimeOutcome(item);
  expect(legacy.transcripts).toEqual([{ speaker: "assistant", text: "Bring the", final: true }]);
  for (const status of ["failed", "incomplete", "completed"]) {
    const fragments: string[] = [];
    const result = await captureRealtimeOutcome([item, terminal(status)], {
      onIncompleteTranscript: (text) => fragments.push(text),
    });
    expect(result.transcripts).toEqual(status === "completed" ? legacy.transcripts : []);
    expect(fragments).toEqual(status === "completed" ? [] : ["Bring the"]);
  }
});

it("retains distinct item finals until a successful response with no output text", async () => {
  const fragments: string[] = [];
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.done", item_id: "a", text: "First. " },
      { type: "response.output_text.done", item_id: "b", text: "Second." },
      terminal("completed"),
    ],
    { onIncompleteTranscript: (text) => fragments.push(text) },
  );
  expect(result.transcripts).toEqual([
    { speaker: "assistant", text: "First. Second.", final: true },
  ]);
  expect(fragments).toEqual([]);
});
it("reports an item as incomplete on local close without a response outcome", async () => {
  const fragments: string[] = [];
  const result = await captureRealtimeOutcome(
    { type: "response.output_text.done", item_id: "a", text: "Pending" },
    { onIncompleteTranscript: (text) => fragments.push(text) },
  );
  expect(result.transcripts).toEqual([]);
  expect(fragments).toEqual(["Pending"]);
});

it("keeps a cancelled item out of confirmed transcripts", async () => {
  const fragments: string[] = [];
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.done", item_id: "first", text: "Bring the" },
      terminal("cancelled"),
    ],
    { onIncompleteTranscript: (text) => fragments.push(text) },
  );
  expect(result.transcripts).toEqual([]);
  expect(fragments).toEqual(["Bring the"]);
});
it("confirms the transcript before the response outcome", async () => {
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.done", item_id: "first", text: "Stop now" },
      terminal("completed"),
    ],
    { onIncompleteTranscript: () => {} },
  );
  expect(result.callbackOrder).toEqual(["transcript", "outcome", "terminal"]);
  expect(result.transcripts).toEqual([{ speaker: "assistant", text: "Stop now", final: true }]);
});

it("preserves legacy transcript delivery", async () => {
  const result = await captureRealtimeOutcome(
    { type: "response.output_text.done", item_id: "first", text: "Stop now" },
    {},
  );
  expect(result.transcripts).toEqual([{ speaker: "assistant", text: "Stop now", final: true }]);
  expect(result.callbackOrder).toEqual(["transcript"]);
});

it("delivers buffered deltas before the legacy final", async () => {
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.delta", item_id: "first", delta: "Stop " },
      { type: "response.output_text.delta", item_id: "first", delta: "now" },
      { type: "response.output_text.done", item_id: "first" },
    ],
    {},
  );
  expect(result.transcripts.filter((t) => t.final)).toEqual([
    { speaker: "assistant", text: "Stop now", final: true },
  ]);
  expect(result.callbackOrder).toEqual(["transcript", "transcript", "transcript"]);
});

it("keeps the first item when terminal output revises only the second", async () => {
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.done", item_id: "a", text: "First. " },
      { type: "response.output_text.done", item_id: "b", text: "Draft." },
      terminal("completed", {
        output: [
          {
            type: "message",
            role: "assistant",
            id: "b",
            content: [{ type: "output_text", text: "Second." }],
          },
        ],
      }),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts).toEqual([
    { speaker: "assistant", text: "First. Second.", final: true },
  ]);
});
it("does not duplicate an identified delta when the done event omits its ID", async () => {
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.delta", item_id: "a", delta: "Hi" },
      { type: "response.output_text.done", text: "Hi" },
      terminal("completed"),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts.filter((t) => t.final)).toEqual([
    { speaker: "assistant", text: "Hi", final: true },
  ]);
});
it("keeps a completed item before a different unkeyed final", async () => {
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.done", item_id: "a", text: "First. " },
      { type: "response.output_text.done", text: "Second." },
      terminal("completed"),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts.filter((t) => t.final)).toEqual([
    { speaker: "assistant", text: "First. Second.", final: true },
  ]);
});
it.each([
  ["Second.", "First. Second."],
  ["First. ", "First. "],
  ["First. Second.", "First. Second."],
])("reconciles unkeyed terminal text %s", async (text, expected) => {
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.done", item_id: "a", text: "First. " },
      terminal("completed", {
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
      }),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts.filter((t) => t.final)).toEqual([
    { speaker: "assistant", text: expected, final: true },
  ]);
});
it.each([
  {
    name: "interleaved IDs",
    early: [],
    output: [
      ["", "One. "],
      ["b", "Two. "],
      ["", "Three."],
    ],
    expected: "One. Two. Three.",
  },
  {
    name: "partial terminal repeat",
    early: [
      ["a", "One. "],
      ["b", "Two."],
    ],
    output: [["", "Two."]],
    expected: "One. Two.",
  },
  {
    name: "new terminal-only item",
    early: [["a", "One. "]],
    output: [["b", "Two."]],
    expected: "One. Two.",
  },
])("reconciles mixed output: $name", async ({ early, output, expected }) => {
  const result = await captureRealtimeOutcome(
    [
      ...early.map(([id, text]) => ({ type: "response.output_text.done", item_id: id, text })),
      terminal("completed", {
        output: output.map(([id, text]) => ({
          type: "message",
          role: "assistant",
          ...(id ? { id } : {}),
          content: [{ type: "output_text", text }],
        })),
      }),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts.filter((t) => t.final)).toEqual([
    { speaker: "assistant", text: expected, final: true },
  ]);
  expect(result.transcripts.filter((t) => t.final)).toHaveLength(1);
});
it("preserves sequential anonymous item finals", async () => {
  const result = await captureRealtimeOutcome(
    [
      ...["First. ", "Second."].flatMap((text) => [
        { type: "response.output_text.delta", delta: text },
        { type: "response.output_text.done", text },
      ]),
      terminal("completed"),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts.filter((t) => t.final)).toEqual([
    { speaker: "assistant", text: "First. Second.", final: true },
  ]);
});
it("does not duplicate an anonymous delta confirmed with an ID", async () => {
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.delta", delta: "Hi" },
      terminal("completed", {
        output: [
          {
            type: "message",
            id: "a",
            role: "assistant",
            content: [{ type: "output_text", text: "Hi" }],
          },
        ],
      }),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts.filter((t) => t.final)).toEqual([
    { speaker: "assistant", text: "Hi", final: true },
  ]);
});
it.each([
  {
    name: "partial first revision",
    early: { item_id: "a", text: "Draft. " },
    last: { item_id: "b", text: "Second." },
    output: [["a", "First. "]],
    expected: "First. Second.",
  },
  {
    name: "reverse arrival",
    early: { item_id: "b", text: "Second." },
    last: { item_id: "a", text: "First. " },
    output: [
      ["a", "First. "],
      ["b", "Second."],
    ],
    expected: "First. Second.",
  },
  { name: "late ID", early: { text: "Hi" }, output: [["a", "Hi"]], expected: "Hi" },
  {
    name: "earlier terminal item",
    early: { item_id: "b", text: "Second." },
    output: [
      ["a", "First. "],
      ["b", "Second."],
    ],
    expected: "First. Second.",
  },
  {
    name: "middle terminal item",
    early: { item_id: "a", text: "First. " },
    last: { item_id: "c", text: "Third." },
    output: [
      ["a", "First. "],
      ["b", "Second. "],
      ["c", "Third."],
    ],
    expected: "First. Second. Third.",
  },
])("uses provider order with $name", async ({ early, last, output, expected }) => {
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.done", ...early },
      ...(last ? [{ type: "response.output_text.done", ...last }] : []),
      terminal("completed", {
        output: output.map(([id, text]) => ({
          type: "message",
          id,
          role: "assistant",
          content: [{ type: "output_text", text }],
        })),
      }),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts.filter((t) => t.final)).toEqual([
    { speaker: "assistant", text: expected, final: true },
  ]);
});
it.each([
  {
    name: "delta then keyed completion",
    events: [
      { type: "response.output_text.delta", delta: "Hi" },
      { type: "response.output_text.done", item_id: "a", text: "Hi" },
    ],
    output: [],
    expected: "Hi",
  },
  {
    name: "extended anonymous final",
    events: [{ type: "response.output_text.done", text: "Notice." }],
    output: [["a", "Notice. Thursday at two."]],
    expected: "Notice. Thursday at two.",
  },
  {
    name: "corrected anonymous delta",
    events: [{ type: "response.output_text.delta", delta: "Hello their" }],
    output: [["a", "Hello there"]],
    expected: "Hello there",
  },
  {
    name: "combined anonymous and keyed items",
    events: [
      { type: "response.output_text.done", text: "Hello " },
      { type: "response.output_text.done", item_id: "b", text: "World" },
    ],
    output: [["c", "Hello World"]],
    expected: "Hello World",
  },
  {
    name: "extended delta",
    events: [{ type: "response.output_text.delta", delta: "Hi" }],
    output: [["a", "Hi there"]],
    expected: "Hi there",
  },
  {
    name: "late anonymous second",
    events: [{ type: "response.output_text.done", text: "Second." }],
    output: [
      ["a", "First. "],
      ["b", "Second."],
    ],
    expected: "First. Second.",
  },
  {
    name: "equal distinct keyed items",
    events: [{ type: "response.output_text.done", item_id: "a", text: "Hi" }],
    output: [
      ["a", "Hi"],
      ["b", "Hi"],
    ],
    expected: "HiHi",
  },
])("reconciles delayed identity: $name", async ({ events, output, expected }) => {
  const result = await captureRealtimeOutcome(
    [
      ...events,
      terminal("completed", {
        output: output.map(([id, text]) => ({
          type: "message",
          role: "assistant",
          id,
          content: [{ type: "output_text", text }],
        })),
      }),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts.filter((t) => t.final)).toEqual([
    { speaker: "assistant", text: expected, final: true },
  ]);
});
it.each([true, false])("handles an ID acquired between deltas (completion: %s)", async (done) => {
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.delta", delta: "Hello" },
      { type: "response.output_text.delta", delta: " there", item_id: "a" },
      ...(done ? [{ type: "response.output_text.done", item_id: "a", text: "Hello there" }] : []),
      terminal("completed", {
        output: [
          {
            type: "message",
            role: "assistant",
            id: "a",
            content: [{ type: "output_text", text: "Hello there" }],
          },
        ],
      }),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts.filter((t) => t.final)).toEqual([
    { speaker: "assistant", text: "Hello there", final: true },
  ]);
});
it.each([true, false])(
  "keeps an anonymous continuation inside its open keyed item (resume: %s)",
  async (resume) => {
    const text = resume ? "Hello there!" : "Hello there";
    const result = await captureRealtimeOutcome(
      [
        { type: "response.output_text.delta", item_id: "a", delta: "Hello" },
        { type: "response.output_text.delta", delta: " there" },
        ...(resume ? [{ type: "response.output_text.delta", item_id: "a", delta: "!" }] : []),
        { type: "response.output_text.done", item_id: "a", text },
        terminal("completed", {
          output: [
            {
              type: "message",
              id: "a",
              role: "assistant",
              content: [{ type: "output_text", text }],
            },
          ],
        }),
      ],
      { onIncompleteTranscript: vi.fn() },
    );
    expect(result.transcripts.filter((t) => t.final)).toEqual([
      { speaker: "assistant", text, final: true },
    ]);
  },
);
it("uses the keyed correction of a provisional delta", async () => {
  const result = await captureRealtimeOutcome(
    [
      { type: "response.output_text.delta", delta: "Hello their" },
      { type: "response.output_text.done", item_id: "a", text: "Hello there" },
      terminal("completed"),
    ],
    { onIncompleteTranscript: vi.fn() },
  );
  expect(result.transcripts.filter((t) => t.final).map((t) => t.text)).toEqual(["Hello there"]);
});
