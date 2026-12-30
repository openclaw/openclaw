import { setImmediate as nextTurn } from "node:timers/promises";
import { providerRequestObservation, providerSnapshotText } from "@openclaw/ai/internal/shared";
import type { AssistantHistoryMessage, AssistantMessageEvent, ToolCall } from "@openclaw/llm-core";
import {
  copyAssistantEventTimes,
  createAssistantMessageEventStream,
  getAssistantEventTimes,
  recordAssistantEventSnapshot,
  setStreamTimingInterest,
} from "@openclaw/llm-core/event-stream";
import { APIConnectionError, APIError, APIUserAbortError } from "openai/core/error";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  bedrockModel,
  mockStream,
  startEvent,
  streamBedrockForTest,
} from "../extensions/amazon-bedrock/test-api.js";
import {
  installRealOtelSdkTestHarness,
  startOtelService,
} from "../extensions/diagnostics-otel/test-api.js";
import { streamAgentResponse } from "../packages/agent-core/src/agent-stream-response.js";
import { configureAiTransportHost, getAiTransportHost } from "../packages/ai/src/host.js";
import { anthropicModel } from "../packages/ai/src/provider-transport-parity.test-support.js";
import { streamAnthropic } from "../packages/ai/src/providers/anthropic.js";
import { streamGoogleInteractions } from "../packages/ai/src/providers/google-interactions.js";
import { consumeGoogleGenerateContentStream } from "../packages/ai/src/providers/google-stream.js";
import { streamMistral } from "../packages/ai/src/providers/mistral.js";
import { finalizeOpenAICompletionsToolCalls } from "../packages/ai/src/providers/openai-completions-tool-calls.js";
import { createAnthropicMessagesTransportStreamFn } from "../packages/ai/src/transports/anthropic-transport-stream.js";
import { processCompletionsStream } from "../packages/ai/src/transports/openai-completions-stream.js";
import { createOpenAICompletionsTransportStreamFn } from "../packages/ai/src/transports/openai-completions-transport.js";
import {
  createAssistantOutput,
  makeCompletionsChunk,
  makeCompletionsModel,
  createDeepSeekCompletionsModel,
  makeCompletionsToolDelta,
  openRouterModel,
} from "../packages/ai/src/transports/openai-completions.test-support.js";
import { processResponsesStream } from "../packages/ai/src/transports/openai-responses-stream-internal.js";
import {
  failTransportStream,
  finalizeTransportStream,
} from "../packages/ai/src/transports/transport-stream-shared.js";
import { onLlmRequestActivity } from "../packages/ai/src/utils/llm-request-activity.js";
import { wrapStreamFnTrimToolCallNames } from "../src/agents/embedded-agent-runner/run/attempt-tool-call-stream-normalization.js";
import { wrapStreamFnPromoteStandaloneTextToolCalls } from "../src/agents/embedded-agent-runner/run/attempt-tool-call-text-promotion.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "../src/agents/embedded-agent-runner/run/attempt.model-diagnostic-events.js";
import { wrapStreamFnTextTransforms } from "../src/agents/plugin-text-transforms.js";
import { buildGuardedModelFetch } from "../src/agents/provider-transport-fetch.js";
import type { StreamFn } from "../src/agents/runtime/index.js";
import { makeAssistantMessageFixture } from "../src/agents/test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../src/agents/test-helpers/provider-model-fixture.js";
import {
  areDiagnosticsEnabledForProcess,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../src/infra/diagnostic-events.js";
import { createDiagnosticTraceContext } from "../src/infra/diagnostic-trace-context.js";
import { createOpenCodeResponsesStreamWrapper } from "../src/llm/providers/stream-wrappers/opencode-responses.js";
import { createPlainTextToolCallCompatWrapper } from "../src/plugin-sdk/provider-stream-shared.js";

const start = 1_800_000_000_000;

function caseProduct<A extends Record<string, readonly unknown[]>>(axes: A) {
  const entries = Object.entries(axes),
    rows: Record<string, unknown>[] = [];
  const row: Record<string, unknown> = {};
  function expand(index: number) {
    const axis = entries[index];
    if (!axis) {
      rows.push({ ...row });
      return;
    }
    const [key, values] = axis;
    for (const value of values) {
      row[key] = value;
      expand(index + 1);
    }
  }
  expand(0);
  return rows as { [K in keyof A]: A[K][number] }[];
}

function producerClock() {
  return vi.spyOn(Date, "now").mockReturnValue(start);
}

function callContext(
  model: Pick<Parameters<StreamFn>[0], "provider" | "id" | "api">,
  runId: string,
  callId = runId,
) {
  return {
    runId,
    provider: model.provider,
    model: model.id,
    api: model.api,
    trace: createDiagnosticTraceContext(),
    nextCallId: () => callId,
  };
}

const sdk = installRealOtelSdkTestHarness();
let enabled: boolean;
beforeEach(async () => {
  enabled = areDiagnosticsEnabledForProcess();
  setDiagnosticsEnabledForProcess(true);
  await startOtelService({ traces: true, captureModelServerAddress: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  setDiagnosticsEnabledForProcess(enabled);
});

function responsesModel() {
  return makeProviderModelFixture({
    provider: "synthetic",
    baseUrl: "https://example.test/v1",
    id: "test",
    api: "openai-responses",
  });
}

function outputText(text: string) {
  return { type: "output_text", text, annotations: [] };
}

function responseMessage(id: string, parts: string | readonly string[] = []) {
  const values = typeof parts === "string" ? (parts ? [parts] : []) : parts;
  return { type: "message", id, role: "assistant", content: values.map(outputText) };
}
function responseSeed(kind: "text" | "reasoning", id: string, text: string) {
  return kind === "text"
    ? responseMessage(id, text)
    : { type: "reasoning", id, summary: text ? [{ type: "summary_text", text }] : [] };
}
function responseItem(boundary: "added" | "done", item: unknown, output_index = 0) {
  return { type: `response.output_item.${boundary}`, output_index, item };
}

function responseText(
  boundary: "delta" | "done",
  item_id: string,
  value: unknown,
  content_index = 0,
  output_index = 0,
) {
  return {
    type: `response.output_text.${boundary}`,
    output_index,
    item_id,
    content_index,
    ...(boundary === "delta" ? { delta: value } : { text: value }),
  };
}

function responsePart(item_id: string, part: unknown, content_index = 0, output_index = 0) {
  return { type: "response.content_part.added", output_index, item_id, content_index, part };
}

function completedResponse(output: unknown[]) {
  return { type: "response.completed", response: { id: "resp", status: "completed", output } };
}

function observeStream(
  source: StreamFn,
  model: Parameters<StreamFn>[0],
  runId: string,
  callId = runId,
) {
  return wrapStreamFnWithDiagnosticModelCallEvents(source, callContext(model, runId, callId))(
    model,
    { messages: [] },
  );
}

function emptyResponse() {
  return makeAssistantMessageFixture({ content: [], stopReason: "stop", errorMessage: undefined });
}

function failedResponse(id: string, message: string) {
  return {
    type: "response.failed",
    response: { id, status: "failed", error: { code: "server_error", message } },
  };
}

async function captureResponseCall(
  runId: string,
  wrap: (produce: StreamFn) => StreamFn,
  callId = runId,
) {
  const model = responsesModel();
  const source = createAssistantMessageEventStream();
  let options: Parameters<StreamFn>[2];
  const produce: StreamFn = (_model, _context, request) => {
    options = request;
    return source;
  };

  const stream = await observeStream(wrap(produce), model, runId, callId);
  return {
    model,
    source,
    stream,
    requestObservation: providerRequestObservation.get(options),
    projectSnapshotText: providerSnapshotText.get(options),
  };
}

function observeResponses(runId: string, output?: TextRules, callId = runId, outer?: TextRules) {
  return captureResponseCall(
    runId,
    (produce) => {
      const inner = output ? wrapStreamFnTextTransforms({ streamFn: produce, output }) : produce;
      return outer ? wrapStreamFnTextTransforms({ streamFn: inner, output: outer }) : inner;
    },
    callId,
  );
}
function observePreview(remove?: string) {
  return observeResponses("preview", remove ? [{ from: remove, to: "" }] : undefined, "model-call");
}

async function finishResponses(
  wire: AsyncIterable<unknown>,
  {
    source,
    model,
    requestObservation,
    projectSnapshotText,
  }: Omit<Awaited<ReturnType<typeof observeResponses>>, "stream">,
  reason: "stop" | "toolUse" = "stop",
) {
  const message = makeAssistantMessageFixture({ content: [], stopReason: "stop" });
  const { terminalAt } = await processResponsesStream(wire, message, source, model, {
    requestObservation,
    projectSnapshotText,
  });
  source.push({ type: "done", reason, message }, terminalAt);
  source.end(message);
}

function liveTiming(first: number, generation: number) {
  return { first, generation, bound: undefined };
}

function boundedTiming(bound: number | undefined) {
  return { first: undefined, generation: undefined, bound };
}

function copyTextDelta(
  event: Extract<AssistantMessageEvent, { type: "text_delta" }>,
  replay: boolean,
) {
  const copy = { ...event };
  copyAssistantEventTimes(event, copy, replay);
  return copy;
}

function textDelta(delta: string) {
  return { type: "text_delta" as const, contentIndex: 0, delta };
}

function observeText(
  model: ReturnType<typeof makeCompletionsModel>,
  runId: string,
  source: ReturnType<typeof createAssistantMessageEventStream>,
  output?: Parameters<typeof wrapStreamFnTextTransforms>[0]["output"],
) {
  const streamFn = () => source;
  return observeStream(
    output ? wrapStreamFnTextTransforms({ streamFn, output }) : streamFn,
    model,
    runId,
  );
}

function textDeltaReader(stream: AsyncIterable<AssistantMessageEvent>) {
  const iterator = stream[Symbol.asyncIterator](),
    received: string[] = [];
  return {
    received,
    async read(this: void) {
      for (;;) {
        const result = await iterator.next();
        if (result.done) {
          return false;
        }
        if (result.value.type === "text_delta") {
          received.push(result.value.delta);
          return true;
        }
      }
    },
  };
}
async function nextTextDelta(stream: AsyncIterable<AssistantMessageEvent>, missing: string) {
  const next = await stream[Symbol.asyncIterator]().next();
  if (next.done || next.value.type !== "text_delta") {
    throw new Error(missing);
  }
  return next.value;
}

async function collectText(
  stream: AsyncIterable<AssistantMessageEvent>,
  type: "text_delta" | "text_end",
) {
  const text: string[] = [];
  for await (const event of stream) {
    if (event.type === type) {
      text.push(event.type === "text_delta" ? event.delta : event.content);
    }
  }
  return text;
}

const erase = drop("draft");

async function exportedTimings() {
  await waitForDiagnosticEventsDrained();
  await sdk.provider.forceFlush();
  return sdk.exporter
    .getFinishedSpans()
    .filter((span) => span.name === "openclaw.model.call")
    .map(({ attributes }) => ({
      bound: attributes["openclaw.model_call.time_to_first_token_upper_bound_ms"],
      first: attributes["openclaw.model_call.time_to_first_token_ms"],
      generation: attributes["openclaw.model_call.generation_duration_ms"],
    }));
}

function spanSeries() {
  const expected: Timing[] = [];
  return async (timing: Timing, label: string) => {
    expected.push(timing);
    expect(await exportedTimings(), label).toEqual(expected);
  };
}

async function exportedTiming(disabled = false) {
  const timings = await exportedTimings();
  expect(timings).toHaveLength(disabled ? 0 : 1);
  return timings[0];
}

const crossSlotOrders = [
  { seed: "text", live: "reasoning", seedFirst: true, tied: false, timing: boundedTiming(60) },
  { seed: "reasoning", live: "tool", seedFirst: false, tied: false, timing: liveTiming(60, 40) },
  { seed: "tool", live: "text", seedFirst: true, tied: true, timing: boundedTiming(60) },
  { seed: "tool", live: "text", seedFirst: false, tied: true, timing: liveTiming(60, 40) },
] as const;

type TimedResponse = readonly [elapsed: number, frame: unknown];

async function* wireAt(clock: ReturnType<typeof producerClock>, frames: readonly TimedResponse[]) {
  for (const [ms, frame] of structuredClone(frames)) {
    clock.mockReturnValue(start + ms);
    yield frame;
  }
}

async function settledResponses(
  wire: AsyncIterable<unknown>,
  output: NonNullable<Parameters<typeof wrapStreamFnTextTransforms>[0]["output"]>,
  reason: "toolUse" | "stop",
) {
  const source = createAssistantMessageEventStream();
  const model = responsesModel();
  const produce: StreamFn = async (_model, _context, request) => {
    await finishResponses(
      wire,
      {
        source,
        model,
        requestObservation: providerRequestObservation.get(request),
        projectSnapshotText: providerSnapshotText.get(request),
      },
      reason,
    );
    return source;
  };
  return observeStream(
    wrapStreamFnTextTransforms({ streamFn: produce, output }),
    model,
    "slots",
    "model-call",
  );
}

it.each(crossSlotOrders)(
  "independent live $live with $seed seed (seed first=$seedFirst, tied=$tied)",
  async ({ seed, live, seedFirst, tied, timing }) => {
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    function item(kind: typeof seed, id: string, value: string) {
      if (kind === "tool") {
        return {
          type: "function_call",
          id,
          call_id: "call_" + id,
          name: "read",
          arguments: value ? JSON.stringify({ value }) : "",
        };
      }
      return responseSeed(kind, id, value);
    }
    const hidden = item("text", "hidden", "draft");
    const seeded = item(seed, "seed", "seed");
    const streamed = item(live, "live", "ready");
    const seedIndex = seedFirst ? 1 : 2;
    const liveIndex = seedFirst ? 2 : 1;
    const finished = [hidden, ...(seedFirst ? [seeded, streamed] : [streamed, seeded])];
    async function* events() {
      now = start + 20;
      yield responseItem("added", item("text", "hidden", ""));
      now = start + 30;
      yield responseText("delta", "hidden", "draft");
      yield responseItem("done", hidden);
      for (const index of [1, 2]) {
        now = start + (index === 1 || tied ? 60 : 80);
        yield responseItem("added", index === seedIndex ? seeded : item(live, "live", ""), index);
        if (index === liveIndex) {
          yield {
            type:
              live === "text"
                ? "response.output_text.delta"
                : live === "reasoning"
                  ? "response.reasoning_text.delta"
                  : "response.function_call_arguments.delta",
            output_index: index,
            item_id: "live",
            content_index: 0,
            delta: live === "tool" ? JSON.stringify({ value: "ready" }) : "ready",
          };
        }
      }
      now = start + 90;
      yield responseItem("done", seeded, seedIndex);
      yield responseItem("done", streamed, liveIndex);
      now = start + 100;
      yield completedResponse(finished);
    }
    const stream = await settledResponses(
      events(),
      [erase],
      seed === "tool" || live === "tool" ? "toolUse" : "stop",
    );
    for await (const _ of stream) {
    }
    const reply = await stream.result();
    const rendered = (kind: typeof seed, value: string) =>
      kind === "text"
        ? { type: "text", text: value }
        : kind === "reasoning"
          ? { type: "thinking", thinking: value }
          : { type: "toolCall", name: "read", arguments: { value } };
    const kept = rendered(seed, "seed");
    const emitted = rendered(live, "ready");
    expect(reply.content).toMatchObject([
      { type: "text", text: "" },
      ...(seedFirst ? [kept, emitted] : [emitted, kept]),
    ]);
    expect(await exportedTiming()).toEqual(timing);
  },
);

const draftArgs = '{"q":"draft"}';
const spacedArgs = '{"q": "draft"}';
const finalArgs = '{"q":"final"}';
const partialArgs = '{"q":"fi';
const brokenPreview = '{"q":"obsolete';
const sortedArgs = '{"q":"draft","n":1}';
const readyText = responseMessage("live", ["ready"]);

function argDelta(at: number, delta: string): TimedResponse {
  return [
    at,
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: "seed", delta },
  ];
}
function argRevision(at: number, args: string): TimedResponse {
  return [
    at,
    {
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: "seed",
      arguments: args,
    },
  ];
}

type ToolOutcome = readonly [
  args: { q: string; n?: number },
  timing: ReturnType<typeof liveTiming> | ReturnType<typeof boundedTiming>,
];
const draftArguments = { q: "draft" };
const finalArguments = { q: "final" };
const at20 = boundedTiming(20),
  at40 = boundedTiming(40),
  at50 = boundedTiming(50);
const live30 = liveTiming(30, 70),
  live55 = liveTiming(55, 45),
  live60 = liveTiming(60, 40);
const appendDraft = argDelta(30, draftArgs);
const previewDraft = argRevision(40, draftArgs);
const draftFragments = [argDelta(30, '{"q": '), argDelta(35, '"draft"}')];
const resumed = [appendDraft, argRevision(50, " "), argDelta(55, finalArgs)];

type ArgumentHistory = readonly [
  mode: string,
  changes: TimedResponse[],
  settled: unknown,
  item: ToolOutcome | null,
  terminal?: ToolOutcome,
];
function afterArgumentSeed(
  opening: string,
  rows: ArgumentHistory[],
  options?: { text?: false; preview?: string },
) {
  return rows.map(([mode, changes, settled, item, terminal = item]) => ({
    mode,
    opening,
    changes,
    settled,
    item,
    terminal,
    ...options,
  }));
}
const seedDraft: ToolOutcome = [draftArguments, at20],
  previewedDraft: ToolOutcome = [draftArguments, at40],
  liveDraft: ToolOutcome = [draftArguments, live30],
  textWins: ToolOutcome = [finalArguments, live60],
  revisedFinal: ToolOutcome = [finalArguments, at50];
const argumentHistories = [
  ...afterArgumentSeed(spacedArgs, [
    ["retained", [], spacedArgs, seedDraft],
    ["replaced", [], finalArgs, textWins],
    ["revised", [argRevision(40, finalArgs)], finalArgs, [finalArguments, at40]],
    ["structured", [], finalArguments, null, textWins],
    ["structured retained", [], draftArguments, null, seedDraft],
    ["reformatted", [], draftArgs, seedDraft],
  ]),
  ...afterArgumentSeed(partialArgs, [["partial", [], finalArgs, [finalArguments, at20]]]),
  ...afterArgumentSeed(
    spacedArgs,
    [
      [
        "no live",
        [],
        finalArgs,
        [finalArguments, boundedTiming(90)],
        [finalArguments, boundedTiming(100)],
      ],
    ],
    { text: false },
  ),
  ...afterArgumentSeed(sortedArgs, [
    ["reordered", [], '{"n":1,"q":"draft"}', [{ q: "draft", n: 1 }, at20]],
  ]),
  ...afterArgumentSeed(
    "",
    [
      ["preview retained", [previewDraft], draftArgs, previewedDraft],
      ["preview replaced", [previewDraft], finalArgs, previewedDraft, textWins],
    ],
    { preview: draftArgs },
  ),
  ...afterArgumentSeed(
    "",
    [
      [
        "preview replaced only",
        [previewDraft],
        finalArgs,
        previewedDraft,
        [finalArguments, boundedTiming(100)],
      ],
    ],
    { text: false, preview: draftArgs },
  ),
  ...afterArgumentSeed(
    "",
    [
      [
        "preview replaced after whitespace",
        [argDelta(30, " "), argRevision(40, " " + draftArgs)],
        finalArgs,
        previewedDraft,
        textWins,
      ],
      ["preview revised", [previewDraft, argRevision(50, finalArgs)], finalArgs, revisedFinal],
      ["preview after live", [argRevision(80, draftArgs)], draftArgs, [draftArguments, live60]],
    ],
    { preview: draftArgs },
  ),
  ...afterArgumentSeed(
    "",
    [["preview incomplete", [argRevision(40, brokenPreview)], finalArgs, textWins]],
    { preview: brokenPreview },
  ),
  ...afterArgumentSeed("", [
    ["live replaced", [appendDraft, argRevision(50, finalArgs)], finalArgs, revisedFinal],
    ["live retained", [appendDraft, argRevision(50, draftArgs)], draftArgs, liveDraft],
    [
      "live restored",
      [appendDraft, argRevision(50, '{"q":"other"}')],
      draftArgs,
      [{ q: "other" }, at50],
      liveDraft,
    ],
    ["live restored after second group", resumed, draftArgs, [finalArguments, live55], liveDraft],
    ["live reformatted", [appendDraft, argRevision(50, spacedArgs)], draftArgs, liveDraft],
    [
      "live fragmented reformatted",
      [...draftFragments, argRevision(50, draftArgs)],
      draftArgs,
      liveDraft,
    ],
    ["live fragmented completed", draftFragments, draftArgs, liveDraft],
    [
      "live whitespace resumed",
      [argDelta(25, " "), ...resumed],
      finalArgs,
      [finalArguments, live55],
    ],
    ["live resumed", resumed, finalArgs, [finalArguments, live55]],
    ["live completed", [appendDraft], finalArgs, liveDraft, textWins],
    [
      "live extended",
      [argDelta(30, partialArgs), argRevision(50, finalArgs)],
      finalArgs,
      [finalArguments, live30],
    ],
    [
      "live extended with revised suffix",
      [argDelta(30, partialArgs), argRevision(50, '{"q":"first"}')],
      finalArgs,
      [{ q: "first" }, live30],
      [finalArguments, live30],
    ],
    ["live replaced after text", [appendDraft, argRevision(80, finalArgs)], finalArgs, textWins],
  ]),
];

it.each(argumentHistories)("Responses tool arguments: $mode", async (row) => {
  const nextSpan = spanSeries();
  const { opening, changes, settled, text, preview } = row;
  for (const boundary of ["item", "terminal"] as const) {
    const outcome = row[boundary];
    if (!outcome) {
      continue;
    }
    const [args, timing] = outcome;
    const clock = producerClock();
    const tool = { type: "function_call", id: "seed", call_id: "call_seed", name: "read" };
    const done = { ...tool, arguments: settled };
    const frames: TimedResponse[] = [
      [20, responseItem("added", { ...tool, arguments: opening })],
      ...changes,
    ];
    if (text !== false) {
      frames.push(
        [60, responseItem("added", { ...readyText, content: [] }, 1)],
        [60, responseText("delta", "live", "ready", 0, 1)],
        [60, responseItem("done", readyText, 1)],
      );
    }
    if (boundary === "item") {
      frames.push([90, responseItem("done", done)]);
    }
    frames.push([100, completedResponse(text === false ? [done] : [done, readyText])]);
    const stream = await settledResponses(
      wireAt(
        clock,
        frames.toSorted(([a], [b]) => a - b),
      ),
      [],
      "toolUse",
    );
    const previews = [];
    const accepted = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta" && event.buffered) {
        previews.push(event.delta);
      }
      if (event.type === "toolcall_end") {
        accepted.push(event.toolCall.arguments);
      }
    }
    if (preview !== undefined) {
      expect(previews, boundary).toEqual([preview]);
    }
    expect(accepted, boundary).toEqual([args]);
    const reply = await stream.result();
    expect(reply.stopReason).toBe("toolUse");
    expect(reply.content, boundary).toMatchObject([
      { type: "toolCall", name: "read", arguments: args },
      ...(text === false ? [] : [{ type: "text", text: "ready" }]),
    ]);
    await nextSpan(timing, boundary);
  }
});

const renderedItem = { id: "msg", type: "message", role: "assistant" };
const messageParts = (...texts: string[]) => ({ ...renderedItem, content: texts.map(outputText) });
const closedText = (index: number, text: string) => responseText("done", "msg", text, index);
const addedPart = (index: number, text: string) => responsePart("msg", outputText(text), index);
const deltaPart = (index: number, text: string) => responseText("delta", "msg", text, index);
const inferredAnswer = {
  type: "response.output_text.done",
  output_index: 0,
  item_id: "msg",
  text: "answer",
};
const refusalPart = { type: "refusal", refusal: "refused" };
const refusalDone = { ...messageParts("answer"), content: [outputText("answer"), refusalPart] };
const helloWorld = messageParts("Hello ", "world");
const readyThought = {
  type: "reasoning",
  id: "r",
  summary: [{ type: "summary_text", text: "considering" }],
};
const answerDone = messageParts("answer");
type RenderedOutput = {
  mode: string;
  seed: string[];
  updates: TimedResponse[];
  final: ReturnType<typeof messageParts> | typeof refusalDone;
  expected: string;
  timing: Timing;
  endItem?: unknown;
  reasoning?: boolean;
};
const renderCases: RenderedOutput[] = [
  {
    mode: "append",
    seed: ["Hello "],
    updates: [[40, addedPart(0, "world")]],
    final: helloWorld,
    endItem: renderedItem,
    expected: "Hello world",
    timing: boundedTiming(20),
  },
  {
    mode: "append explicit",
    seed: ["Hello "],
    updates: [[40, addedPart(0, "world")]],
    final: helloWorld,
    expected: "Hello world",
    timing: boundedTiming(20),
  },
  {
    mode: "echo discarded part",
    seed: ["discard", "answer"],
    updates: [
      [40, addedPart(1, "")],
      [40, inferredAnswer],
    ],
    final: answerDone,
    expected: "answer",
    timing: boundedTiming(20),
  },
  {
    mode: "empty initial",
    seed: [],
    updates: [
      [40, addedPart(1, "")],
      [40, inferredAnswer],
      [60, closedText(0, "discard")],
    ],
    final: answerDone,
    expected: "answer",
    timing: boundedTiming(40),
  },
  ...[false, true].map((indexed): RenderedOutput => ({
    mode: indexed ? "kind change indexed" : "kind change",
    seed: ["answer"],
    updates: [
      [40, inferredAnswer],
      [
        60,
        {
          type: "response.refusal.delta",
          output_index: 0,
          item_id: "msg",
          delta: "refused",
          ...(indexed ? { content_index: 0 } : {}),
        },
      ],
    ],
    final: refusalDone,
    expected: "answerrefused",
    timing: boundedTiming(20),
  })),
  ...["Hello", "Hel"].map((seed): RenderedOutput => ({
    mode: seed === "Hel" ? "echo growing" : "echo repeated index",
    seed: [seed],
    updates: [
      [40, addedPart(0, "Hello")],
      [60, deltaPart(0, " world")],
    ],
    final: messageParts("Hello world"),
    expected: "Hello world",
    timing: boundedTiming(20),
  })),
  {
    mode: "crossed",
    seed: [],
    updates: [
      [20, addedPart(1, "ready")],
      [40, addedPart(0, "header")],
      [60, addedPart(0, "status ready")],
    ],
    final: messageParts("header", "status ready", "footer"),
    expected: "headerstatus readyfooter",
    timing: boundedTiming(40),
  },
  {
    mode: "revisions",
    seed: [],
    updates: [
      [20, addedPart(1, "go")],
      [40, closedText(1, "go now")],
      [60, closedText(1, "go? go now")],
    ],
    final: messageParts("go now"),
    expected: "go now",
    timing: boundedTiming(20),
  },
  {
    mode: "live copy",
    seed: [""],
    updates: [
      [20, addedPart(1, "ready")],
      [40, deltaPart(1, "Status ready")],
      [60, closedText(1, "Status ready")],
    ],
    final: messageParts("Status ready"),
    expected: "Status ready",
    timing: liveTiming(40, 60),
  },
  ...(["omitted", "null"] as const).flatMap((content) =>
    ["", "Edited"].map((revision): RenderedOutput => ({
      mode: content + (revision ? "" : " cleared"),
      seed: ["Draft"],
      updates: [[40, closedText(0, revision)]],
      endItem: content === "null" ? { ...renderedItem, content: null } : renderedItem,
      final: messageParts("Draft"),
      expected: "Draft",
      timing: boundedTiming(20),
    })),
  ),
  {
    mode: "reasoning cleared",
    seed: ["Draft"],
    updates: [
      [40, closedText(0, "")],
      [60, responseItem("added", readyThought, 1)],
      [70, responseItem("done", readyThought, 1)],
    ],
    endItem: renderedItem,
    final: messageParts("Draft"),
    expected: "Draft",
    timing: boundedTiming(20),
    reasoning: true,
  },
  {
    mode: "repeated",
    seed: ["ready"],
    updates: [],
    final: messageParts("result: ready / ready."),
    expected: "result: ready / ready.",
    timing: boundedTiming(20),
  },
  ...[false, true].flatMap((compacted) =>
    ["", "."].map((ending): RenderedOutput => ({
      mode: "suffix" + (compacted ? " compacted" : "") + (ending ? " punctuation" : ""),
      seed: ["ready"],
      updates: [
        [40, deltaPart(0, "Status: ready")],
        ...(compacted
          ? ([
              [60, addedPart(1, "footer")],
              [60, addedPart(2, "discard")],
            ] as TimedResponse[])
          : []),
      ],
      final: messageParts("Status: ready" + ending, ...(compacted ? ["footer"] : [])),
      expected: "Status: ready" + ending + (compacted ? "footer" : ""),
      timing: liveTiming(40, 60),
    })),
  ),
  ...(
    [
      ["split", ["Hello world"], helloWorld],
      ["split empty", ["Hello world", "", ""], helloWorld],
      ["split leading empty", ["Hello world"], messageParts("", "Hello ", "world")],
    ] satisfies Array<[string, string[], ReturnType<typeof messageParts>]>
  ).map(([mode, seed, final]): RenderedOutput => ({
    mode,
    seed,
    updates: [],
    final,
    expected: "Hello world",
    timing: boundedTiming(20),
  })),
];
it.each(renderCases)(
  "Responses rendered part: $mode",
  async ({ seed, updates, final, endItem = final, expected, timing, reasoning }) => {
    const clock = producerClock();
    const hide = reasoning;
    const response = await observePreview(hide ? "Draft" : undefined);
    const frames: TimedResponse[] = [
      [20, responseItem("added", messageParts(...seed))],
      ...updates,
      [100, responseItem("done", endItem)],
      [100, completedResponse(reasoning ? [final, readyThought] : [final])],
    ];
    await finishResponses(wireAt(clock, frames), response);
    const text = hide ? "" : expected;
    expect(await collectText(response.stream, "text_end")).toEqual([text]);
    expect((await response.stream.result()).content).toMatchObject([
      { type: "text", text },
      ...(reasoning ? [{ type: "thinking", thinking: "considering" }] : []),
    ]);
    if (hide) {
      expect(response.requestObservation?.snapshot?.timestamp).toBe(start + 60);
    }
    expect(await exportedTiming()).toEqual(hide ? boundedTiming(60) : timing);
  },
);

const compactMessage = { id: "text", type: "message", role: "assistant" };
const compactThought = {
  id: "reason",
  type: "reasoning",
  summary: [{ type: "summary_text", text: "live" }],
};
const liveSentence = "A answer, B answer";
function compactPartDone(index: number, text: string) {
  return {
    type: "response.content_part.done",
    output_index: 0,
    item_id: "text",
    content_index: index,
    part: outputText(text),
  };
}
const compactAdd = (index: number, text: string) => responsePart("text", outputText(text), index);
const compactSeed = (...parts: string[]) => responseMessage("text", parts);
type CompactedReply = {
  name: string;
  boundary: "item" | "response";
  seed: unknown;
  frames: TimedResponse[];
  final: string[];
  expected: string;
  timing: Timing;
  projected?: true;
  contains?: string;
  delta?: string;
};
const compactedReplies: CompactedReply[] = [
  {
    name: "terminal drops the earlier part and adds a footer",
    boundary: "response",
    seed: compactSeed(),
    frames: [
      [20, compactAdd(0, "discard")],
      [40, compactPartDone(1, "answer")],
    ],
    final: ["answer", "footer"],
    expected: "answerfooter",
    timing: boundedTiming(40),
  },
  {
    name: "wire arrival wins over reverse content index",
    boundary: "item",
    seed: compactSeed(),
    frames: [
      [20, responseText("done", "text", "answer", 1)],
      [40, compactAdd(0, "discard")],
    ],
    final: ["answer"],
    expected: "answer",
    timing: boundedTiming(20),
  },
  {
    name: "exact compacted part beats a superseded seed and substring before projection",
    boundary: "response",
    seed: compactSeed("Status: ready"),
    frames: [
      [20, compactPartDone(0, "ready")],
      [40, compactPartDone(1, "Status: ready")],
    ],
    final: ["Status: ready"],
    expected: "ready",
    timing: boundedTiming(40),
    projected: true,
  },
  {
    name: "later same-index part supersedes initial seed",
    boundary: "item",
    seed: compactSeed("draft answer"),
    frames: [[40, compactAdd(0, "answer")]],
    final: ["answer"],
    expected: "answer",
    timing: boundedTiming(40),
  },
  {
    name: "live sentence does not overwrite sibling provenance",
    boundary: "response",
    seed: compactSeed(),
    frames: [
      [20, compactAdd(0, "")],
      [40, compactAdd(1, "answer")],
      [55, responseText("delta", "text", liveSentence)],
    ],
    final: [liveSentence, "answer"],
    expected: liveSentence + "answer",
    timing: boundedTiming(40),
    contains: liveSentence,
  },
  {
    name: "unindexed live delta stays live after terminal compaction",
    boundary: "item",
    seed: compactSeed("ready", ""),
    frames: [
      [
        30,
        {
          type: "response.output_text.delta",
          item_id: "text",
          output_index: 0,
          delta: "Status: ready!",
        },
      ],
    ],
    final: ["Status: ready!"],
    expected: "ready!",
    timing: liveTiming(30, 70),
    delta: "ready!",
    projected: true,
  },
];
it.each(compactedReplies)(
  "compacted Responses: $name",
  async ({ boundary, seed, frames, final, expected, timing, projected, contains, delta }) => {
    const clock = producerClock(),
      response = await observePreview(projected ? "Status: " : undefined),
      item = { ...compactMessage, content: final.map(outputText) };
    const wire: TimedResponse[] = [
      [20, responseItem("added", seed)],
      ...frames,
      [60, responseItem("added", { ...compactThought, summary: [] }, 1)],
      [
        60,
        {
          type: "response.reasoning_text.delta",
          output_index: 1,
          item_id: "reason",
          content_index: 0,
          delta: "live",
        },
      ],
    ];
    if (boundary === "item") {
      wire.push([100, responseItem("done", item)]);
    }
    wire.push(
      [100, responseItem("done", compactThought, 1)],
      [100, completedResponse([item, compactThought])],
    );
    await finishResponses(wireAt(clock, wire), response);
    const thoughts = [],
      texts = [];
    for await (const event of response.stream) {
      if (event.type === "thinking_delta") {
        thoughts.push(event.delta);
      }
      if (event.type === "text_delta") {
        texts.push(event.delta);
      }
    }
    expect(thoughts, boundary).toEqual(["live"]);
    if (contains) {
      expect(texts, boundary).toContain(contains);
    }
    if (delta) {
      expect(texts, boundary).toEqual([delta]);
    }
    expect((await response.stream.result()).content, boundary).toMatchObject([
      { type: "text", text: expected },
      { type: "thinking", thinking: "live" },
    ]);
    expect(await exportedTiming()).toEqual(timing);
  },
);

it.each(
  caseProduct({
    type: ["thinking_delta", "toolcall_delta"] as const,
    bufferedFirst: [false, true],
    visibleFirst: [false, true],
    tracing: [false, true],
  }),
)(
  "raw queued $type delivery: bufferedFirst=$bufferedFirst visibleFirst=$visibleFirst tracing=$tracing",
  async ({ type, bufferedFirst, visibleFirst, tracing }) => {
    const clock = producerClock();
    const marker = "<function=read><parameter=path>pending";
    const tool = type === "toolcall_delta";
    const prefix = visibleFirst ? (tool ? "{" : "a") : "  ";
    const suffix = tool ? (visibleFirst ? "}" : "{}") : "b";
    const reason = tool ? "toolUse" : "stop";
    const content =
      type === "thinking_delta"
        ? { type: "thinking" as const, thinking: prefix + suffix }
        : { type: "toolCall" as const, id: "tool", name: "read", arguments: {} };
    const message = makeAssistantMessageFixture({
      stopReason: reason,
      content: [{ type: "text", text: marker }, content],
    });
    const source = createAssistantMessageEventStream();
    source.end(message);
    source[Symbol.asyncIterator] = async function* (): AsyncGenerator<AssistantMessageEvent> {
      yield textDelta(marker);
      for (const [index, delta] of [prefix, suffix].entries()) {
        clock.mockReturnValue(start + (index === 0 ? 20 : 40));
        yield {
          type,
          contentIndex: 1,
          partial: message,
          delta,
          ...(bufferedFirst === (index === 0) ? { buffered: true as const } : {}),
        };
      }
      clock.mockReturnValue(start + 60);
      yield { type: "done", reason, message };
    };
    const wrapped = wrapStreamFnPromoteStandaloneTextToolCalls(() => source, new Set(["read"]));
    const stream = tracing
      ? await observeStream(wrapped, openRouterModel, "raw-queue")
      : await wrapped(
          openRouterModel,
          { messages: [] },
          providerRequestObservation.attach({}, { observeOutputTiming: false }),
        );
    const received = [];
    for await (const event of stream) {
      if (event.type === type) {
        clock.mockReturnValue(start + 100);
        received.push([
          event.delta,
          Boolean(event.buffered),
          Object.prototype.propertyIsEnumerable.call(event, "buffered"),
        ]);
      }
    }
    const buffered = visibleFirst ? bufferedFirst : !bufferedFirst;
    expect(received).toEqual([[prefix + suffix, buffered, false]]);
    expect((await stream.result()).content).toMatchObject([content]);
    if (tracing) {
      expect(await exportedTiming()).toEqual({
        first: buffered ? undefined : 60,
        bound: buffered ? 60 : undefined,
        generation: buffered ? undefined : 40,
      });
    }
  },
);

it.each([
  { reader: "original", chunks: ["check", "ing"], first: 20, last: 60 },
  { reader: "late", chunks: ["  ", "checking"], first: 60, last: 60 },
  { reader: "passive", chunks: ["  ", "check", "ing"], first: 60, last: 90 },
  { reader: "missing prefix", chunks: ["  ", "check", "ing"], gap: 0, first: 60, last: 90 },
  {
    reader: "missing output",
    chunks: ["  ", "check", "ing"],
    gap: 1,
    first: undefined,
    last: undefined,
  },
  { reader: "missing suffix", chunks: ["  ", "check", "ing"], gap: 2, first: 60, last: 60 },
  { reader: "passive outer", chunks: ["  ", "checking"], first: 60, last: 90 },
  { reader: "observed outer", chunks: ["  ", "checking"], first: 60, last: 90 },
  { reader: "empty tail", chunks: ["", "checking", ""], first: 60, last: 90 },
])(
  "retains both producer times for queued reasoning: reader=$reader",
  async ({ reader, chunks, gap, first, last }) => {
    const source = createAssistantMessageEventStream();
    const events = source[Symbol.asyncIterator].bind(source);
    if (gap !== undefined) {
      source[Symbol.asyncIterator] = async function* () {
        let index = 0;
        for await (const event of { [Symbol.asyncIterator]: events }) {
          yield event.type === "thinking_delta" && index++ === gap ? { ...event } : event;
        }
      };
    }
    const wrap = (input: typeof source) =>
      wrapStreamFnPromoteStandaloneTextToolCalls(() => input, new Set(["read"]))(openRouterModel, {
        messages: [],
      });
    let stream = await wrap(source);
    if (reader === "late") {
      setStreamTimingInterest(stream, true);
    }
    const marker = "<function=read><parameter=path>pending";
    const text = chunks.join("");
    const message = makeAssistantMessageFixture({
      stopReason: "stop",
      content: [
        { type: "text", text: marker },
        { type: "thinking", thinking: text },
      ],
    });
    source.push(textDelta(marker), 10);
    for (const [index, delta] of chunks.entries()) {
      source.push(
        { type: "thinking_delta", contentIndex: 1, partial: message, delta },
        [20, 60, 90][index],
      );
    }
    source.push({ type: "done", reason: "stop", message }, 100);
    if (reader.endsWith(" outer")) {
      const outer = createAssistantMessageEventStream();
      if (reader === "observed outer") {
        setStreamTimingInterest(outer, true);
      }
      outer.push(textDelta(marker), 10);
      for await (const event of stream) {
        if (event.type === "thinking_delta") {
          const copy = { ...event, contentIndex: 1, partial: message };
          copyAssistantEventTimes(event, copy);
          outer.push(copy);
        }
      }
      outer.push({ type: "thinking_delta", contentIndex: 1, partial: message, delta: "" }, 90);
      outer.push({ type: "done", reason: "stop", message }, 100);
      stream = await wrap(outer);
    }
    const seen = [];
    const search = vi.spyOn(String.prototype, "search");
    try {
      for await (const event of stream) {
        if (event.type === "thinking_delta") {
          if (gap !== undefined) {
            expect(search.mock.contexts.filter((value) => String(value) === text)).toHaveLength(0);
          }
          const times = getAssistantEventTimes(event);
          seen.push([event.delta, times?.first, times?.last]);
        }
      }
    } finally {
      search.mockRestore();
    }
    expect(seen).toEqual([[text, first, last]]);
    expect((await stream.result()).content).toMatchObject([{ type: "thinking", thinking: text }]);
  },
);

it.each(
  ["sdk", "runner"].flatMap((wrapper) =>
    [false, true].flatMap((timingEnabled) =>
      ([false, true, "late", "unset", "prequeued"] as const).flatMap((reader) =>
        (reader === "unset" && timingEnabled
          ? ["plain", "layered"]
          : reader || timingEnabled
            ? ["plain"]
            : ["plain", "held first", "held last", "live first", "buffered first"]
        ).map((delivery) => ({ wrapper, timingEnabled, reader, delivery })),
      ),
    ),
  ),
)(
  "queued tool timing interest: $wrapper timingEnabled=$timingEnabled reader=$reader $delivery",
  async ({ wrapper, timingEnabled, reader, delivery }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    if (typeof reader === "boolean") {
      setStreamTimingInterest(source, reader);
    }
    const base: StreamFn = () => source;
    const invoke =
      wrapper === "sdk"
        ? createPlainTextToolCallCompatWrapper(base)
        : wrapStreamFnPromoteStandaloneTextToolCalls(base, new Set(["read"]));
    const onEndpoint = vi.fn();
    const options = providerRequestObservation.attach(
      {},
      { observeOutputTiming: timingEnabled, onEndpoint },
    );
    const open = () =>
      invoke(
        openRouterModel,
        {
          messages: [],
          tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
        },
        options,
      );
    const prepared = reader === "prequeued" ? undefined : await open();
    if (prepared && reader === "late") {
      setStreamTimingInterest(prepared, true);
    }
    const marker = "<function=read><parameter=path>pending";
    const tool: ToolCall = {
      type: "toolCall",
      id: "actual",
      name: "read",
      arguments: { path: "here" },
    };
    const message = makeAssistantMessageFixture({
      stopReason: "toolUse",
      content: [{ type: "text", text: marker }, tool],
    });
    source.push(textDelta(marker));
    const observed = timingEnabled || reader === true || reader === "late";
    const independent = observed && !timingEnabled;
    const layered = delivery === "layered";
    const mixed = delivery !== "plain" && !layered;
    const whitespace = independent || reader === "prequeued" || delivery.startsWith("held");
    const bufferedFirst = delivery === "held first" || delivery === "buffered first";
    const fragments = whitespace ? ["  ", '{"path":"here"}'] : ['{"path":', '"here"}'];
    for (const [i, delta] of fragments.entries()) {
      if (layered && !i) {
        const raw = createAssistantMessageEventStream();
        const inner = await wrapStreamFnPromoteStandaloneTextToolCalls(
          () => raw,
          new Set(["read"]),
        )(openRouterModel, { messages: [] });
        raw.push(textDelta(marker), start + 10);
        raw.push(
          { type: "toolcall_delta", contentIndex: 1, partial: message, delta: "  " },
          start + 20,
        );
        raw.push({ type: "toolcall_delta", contentIndex: 1, partial: message, delta }, start + 40);
        raw.push({ type: "done", reason: "toolUse", message }, start + 50);
        for await (const event of inner) {
          if (event.type === "toolcall_delta") {
            const copy = { ...event, contentIndex: 1, partial: message };
            copyAssistantEventTimes(event, copy);
            source.push(copy);
          }
        }
        continue;
      }
      clock.mockReturnValue(start + (i === 0 ? 40 : 70));
      source.push(
        {
          type: "toolcall_delta",
          contentIndex: 1,
          partial: message,
          delta,
          ...(mixed && bufferedFirst === (i === 0) ? { buffered: true as const } : {}),
        },
        { toolAcceptance: { confirmed: true } },
      );
    }
    source.push({ type: "done", reason: "toolUse", message });
    source.end(message);
    const stream = prepared ?? (await open());
    const received = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta") {
        const times = getAssistantEventTimes(event);
        received.push({
          delta: event.delta,
          buffered: Boolean(event.buffered),
          first: times && times.first - start,
          timed: times !== undefined,
          arrivals: times?.toolArrivals?.map((part) => [part.timing.first - start, part.visible]),
        });
      }
    }
    expect((await stream.result()).content).toEqual([tool]);
    expect(received).toEqual([
      {
        delta: whitespace || layered ? '  {"path":"here"}' : '{"path":"here"}',
        buffered: delivery === "held last" || delivery === "buffered first",
        first: observed ? (whitespace ? 70 : 40) : undefined,
        timed: observed,
        arrivals: observed
          ? [
              [40, !whitespace],
              [70, true],
            ]
          : undefined,
      },
    ]);
  },
);

it.each(
  caseProduct({
    seed: ["text", "reasoning", "text part", "reasoning part"],
    ending: [
      "failed",
      "error",
      "eof",
      "return",
      "live",
      "confirmed",
      "sibling",
      "confirmed return",
      "tied seed first",
      "tied live first",
    ],
  }),
)("interrupted Responses snapshot: $seed / $ending", async ({ seed, ending }) => {
  const clock = producerClock();
  const { model, source, stream, requestObservation } = await observePreview();
  const returning = ending.endsWith("return");
  const tied = ending.startsWith("tied");
  const reasoning = seed.startsWith("reasoning");
  const part = seed.endsWith("part");
  const item = (id: string, value: string) =>
    responseSeed(reasoning ? "reasoning" : "text", id, value);
  const delivered: string[] = [];
  const consume = async () => {
    for await (const event of stream) {
      if (event.type === "thinking_delta" || event.type === "text_delta") {
        delivered.push(event.delta);
      } else if (event.type === "thinking_end" || event.type === "text_end") {
        delivered.push(event.content);
      } else if (returning && (event.type === "text_start" || event.type === "thinking_start")) {
        break;
      }
    }
  };
  function* otherLive() {
    yield responseItem("added", item("other", ""), 1);
    yield {
      type: reasoning ? "response.reasoning_text.delta" : "response.output_text.delta",
      output_index: 1,
      item_id: "other",
      content_index: 0,
      delta: "live",
    };
  }
  async function* wire() {
    clock.mockReturnValue(start + 40);
    if (ending === "tied live first") {
      yield* otherLive();
    }
    yield responseItem("added", item("seed", part ? "" : "draft"));
    if (part) {
      yield {
        type: reasoning ? "response.reasoning_text.done" : "response.output_text.done",
        output_index: 0,
        item_id: "seed",
        content_index: 0,
        text: "draft",
      };
    }
    if (ending === "return") {
      await consume();
    }
    if (ending === "tied seed first") {
      yield* otherLive();
    }
    clock.mockReturnValue(start + 60);
    if (ending === "live") {
      yield {
        type: reasoning ? "response.reasoning_text.delta" : "response.output_text.delta",
        output_index: 0,
        item_id: "seed",
        content_index: 0,
        delta: "live",
      };
    } else if (ending.startsWith("confirmed") || tied) {
      yield responseItem("done", item("seed", "draft"));
      if (returning) {
        await consume();
      }
    } else if (ending === "sibling") {
      yield responseItem("added", item("other", "kept"), 1);
      clock.mockReturnValue(start + 80);
      yield responseItem("done", item("other", "kept"), 1);
    }
    clock.mockReturnValue(start + 100);
    if (ending === "error") {
      yield { type: "error", message: "interrupted" };
    } else if (ending !== "eof") {
      yield failedResponse("resp", "interrupted");
    }
  }
  const message = emptyResponse();
  const failure = await processResponsesStream(wire(), message, source, model, {
    requestObservation,
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain(
    ending === "eof" ? "before a terminal response" : "interrupted",
  );
  failTransportStream({ stream: source, output: message, error: failure });
  if (!returning) {
    await consume();
    const result = await stream.result();
    expect(result.stopReason).toBe("error");
    if (!delivered.length) {
      expect(result.content).toMatchObject([
        reasoning ? { type: "thinking", thinking: "" } : { type: "text", text: "" },
      ]);
    }
  }
  expect(delivered).toEqual(
    tied
      ? ["live", "draft"]
      : ending === "live"
        ? ["live"]
        : ending === "confirmed"
          ? ["draft"]
          : ending === "sibling"
            ? ["kept"]
            : [],
  );
  expect(await exportedTiming()).toEqual({
    first: ending === "live" ? 60 : ending === "tied live first" ? 40 : undefined,
    bound:
      ending.startsWith("confirmed") || ending === "tied seed first"
        ? 40
        : ending === "sibling"
          ? 60
          : undefined,
    generation: undefined,
  });
});

it.each(
  caseProduct({
    ending: ["failed", "eof", "abort", "disconnect"],
    projected: [false, true],
    admitted: [false, true],
    live: [false, true],
  }),
)(
  "interrupted deferred Responses tool: $ending projected=$projected admitted=$admitted live=$live",
  async ({ ending, projected, admitted, live }) => {
    const controller = new AbortController();
    const clock = producerClock();
    const { model, source, stream, requestObservation } = await observePreview();
    if (!requestObservation) {
      throw new Error("missing request observer");
    }
    requestObservation.allowsToolTiming = (index) => admitted && index === 2;
    const pending = { type: "reasoning", id: "reasoning", summary: [] };
    const tool = { type: "function_call", id: "tool", name: "read", call_id: "call", async: true };
    async function* wire() {
      clock.mockReturnValue(start + 40);
      yield responseItem("added", pending);
      yield responseItem("added", responseMessage("seed", ["draft"]), 1);
      yield responseItem("added", { ...tool, arguments: "" }, 2);
      clock.mockReturnValue(start + 60);
      yield responseItem("done", { ...tool, status: "completed", arguments: '{"q":"read"}' }, 2);
      clock.mockReturnValue(start + 80);
      yield responseItem("done", pending);
      if (live) {
        yield responseText("delta", "seed", "live", 0, 1);
      }
      clock.mockReturnValue(start + 100);
      if (ending === "abort") {
        controller.abort();
        return;
      }
      if (ending === "eof") {
        return;
      }
      if (ending === "disconnect") {
        throw new Error("interrupted");
      }
      yield failedResponse("resp", "interrupted");
    }
    const message = emptyResponse();
    const failure = await processResponsesStream(wire(), message, source, model, {
      requestObservation,
      signal: controller.signal,
      asyncToolExecution: true,
      projectSnapshotText: projected ? (text) => text : undefined,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toMatch(
      ending === "eof"
        ? /before a terminal response/
        : ending === "abort"
          ? /abort/i
          : /interrupted/,
    );
    failTransportStream({
      stream: source,
      output: message,
      error: failure,
      signal: controller.signal,
    });
    const delivered = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        delivered.push(event.delta);
      }
      if (event.type === "toolcall_end") {
        delivered.push([event.contentIndex, event.toolCall.arguments]);
      }
      if (event.type === "text_end" || event.type === "thinking_end") {
        delivered.push(event.content);
      }
    }
    expect(delivered).toEqual(["", ...(live ? ["live"] : []), [2, { q: "read" }]]);
    expect((await stream.result()).stopReason).toBe(ending === "abort" ? "aborted" : "error");
    expect(await exportedTiming()).toEqual({
      bound: admitted ? 60 : undefined,
      first: live && !admitted ? 80 : undefined,
      generation: undefined,
    });
  },
);

it.each(
  caseProduct({
    producer: ["completed", "failed", "length"],
    reader: ["before", "queued", "drain"],
    tool: ["none", "admitted", "denied"],
    projected: [false, true],
    raw: [false, true],
  }),
)(
  "Responses reader settlement: $producer / $reader / $tool / projected=$projected / raw=$raw",
  async ({ producer, reader, tool, projected, raw }) => {
    const clock = producerClock();
    const { model, source, stream, requestObservation } = await observePreview();
    if (!requestObservation) {
      throw new Error("missing request observer");
    }
    requestObservation.allowsToolTiming = (index, pendingId) =>
      (tool === "admitted" && index === 1) || pendingId === "call|tool";
    const deferred = tool !== "none";
    const pending = { type: "reasoning", id: "thought", summary: [] };
    const call = {
      type: "function_call",
      id: "tool",
      call_id: "call",
      name: "read",
      async: true,
      arguments: '{"q":"read"}',
      status: "completed",
    };
    const text = responseMessage("text", ["visible"]);
    const reasoning = { ...pending, summary: raw ? [{ type: "summary_text", text: "kept" }] : [] };
    const closeAfterStart = async () => {
      const iterator = stream[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toMatchObject({
        type: "thinking_start",
        contentIndex: 0,
      });
      await iterator.return?.();
    };
    async function* wire() {
      clock.mockReturnValue(start + 20);
      yield responseItem("added", pending);
      if (deferred) {
        clock.mockReturnValue(start + 40);
        yield responseItem("added", { ...call, arguments: "", status: "in_progress" }, 1);
        yield responseItem("done", call, 1);
      }
      if (projected) {
        clock.mockReturnValue(start + 50);
        const output_index = deferred ? 2 : 1;
        yield responseItem("added", text, output_index);
        yield responseItem("done", text, output_index);
      }
      clock.mockReturnValue(start + 60);
      if (raw) {
        yield {
          type: "response.reasoning_text.done",
          output_index: 0,
          item_id: "thought",
          text: "kept",
        };
      }
      yield responseItem("done", reasoning);
      if (reader === "before") {
        await closeAfterStart();
      }
      clock.mockReturnValue(start + 100);
      if (producer === "failed") {
        yield failedResponse("resp", "interrupted");
        return;
      }
      const output = [reasoning, ...(deferred ? [call] : []), ...(projected ? [text] : [])];
      yield producer === "length"
        ? {
            type: "response.incomplete",
            response: {
              id: "resp",
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" },
              output,
            },
          }
        : completedResponse(output);
    }
    const message = emptyResponse();
    const parsing = processResponsesStream(wire(), message, source, model, {
      requestObservation,
      asyncToolExecution: true,
      projectSnapshotText: (value) => value,
    });
    if (producer === "failed") {
      const error = await parsing.catch((reason: unknown) => reason);
      expect(String(error)).toContain("interrupted");
      failTransportStream({ stream: source, output: message, error });
    } else {
      const { terminalAt } = await parsing;
      finalizeTransportStream({ stream: source, output: message, terminalAt });
    }
    if (reader === "queued") {
      await closeAfterStart();
    }
    if (reader === "drain") {
      const ends = [];
      for await (const event of stream) {
        if (event.type === "toolcall_end") {
          expect(event.toolCall.id).toBe("call|tool");
          ends.push(event.toolCall.arguments);
        } else if (event.type === "text_end" || event.type === "thinking_end") {
          ends.push(event.content);
        }
      }
      expect(ends).toEqual([
        ...(projected ? ["visible"] : []),
        raw ? "kept" : "",
        ...(deferred ? [{ q: "read" }] : []),
      ]);
      expect((await stream.result()).stopReason).toBe(
        producer === "failed"
          ? "error"
          : producer === "length"
            ? "length"
            : deferred
              ? "toolUse"
              : "stop",
      );
    }
    const bound =
      tool === "admitted" ? 40 : reader === "drain" && projected ? 50 : raw ? 60 : undefined;
    expect(await exportedTiming()).toEqual(boundedTiming(bound));
  },
);

type ArgumentFault = {
  finish: (tool: typeof interruptedTool, preview: string) => unknown[];
  error: string | RegExp;
};
const interruptedTool = {
  type: "function_call",
  id: "seed",
  call_id: "call_seed",
  name: "read",
  arguments: "",
};
const noTerminal: ArgumentFault = { finish: () => [], error: "unresolved tool calls" };
const disconnectedWire: ArgumentFault = {
  finish: () => {
    throw new Error("interrupted");
  },
  error: "interrupted",
};
const failedWire: ArgumentFault = {
  finish: () => [failedResponse("resp", "rejected response")],
  error: "rejected response",
};
const errorWire: ArgumentFault = {
  finish: () => [{ type: "error", message: "interrupted" }],
  error: "interrupted",
};
const providerRejectedWire: ArgumentFault = {
  finish: () => [{ type: "error", code: "server_error", message: "explicit rejection" }],
  error: "explicit rejection",
};
const lengthFrame = {
  type: "response.incomplete",
  response: {
    id: "resp",
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
    output: [],
  },
};
const incompleteWire: ArgumentFault = { finish: () => [lengthFrame], error: /tool call/i };
const rejectedArguments: ArgumentFault = {
  finish: (tool, preview) => [
    responseItem("done", { ...tool, status: "incomplete", arguments: preview }),
    lengthFrame,
  ],
  error: /tool call/i,
};
const failedFirst = (first: number) => ({ first, generation: undefined, bound: undefined });
const noArgTiming = boundedTiming(undefined),
  beforeAbort = boundedTiming(40);
const unconfirmedOrder = [noArgTiming, beforeAbort, beforeAbort, failedFirst(40)];
const rejectedOrder = [noArgTiming, noArgTiming, failedFirst(60), failedFirst(40)];
const projectedOrder = [noArgTiming, beforeAbort, beforeAbort, beforeAbort];
type ArgumentInterruption = readonly [
  ending: string,
  argument: "delta" | "snapshot",
  fault: ArgumentFault,
  timings: typeof unconfirmedOrder,
  options?: { closeReader?: boolean; projected?: boolean; suffix?: string },
];
const appendedTail = '"draft"}';
const argumentInterruptions: ArgumentInterruption[] = [
  ["return", "snapshot", disconnectedWire, unconfirmedOrder, { closeReader: true }],
  ["error", "snapshot", errorWire, rejectedOrder],
  ["live return", "delta", disconnectedWire, unconfirmedOrder, { closeReader: true }],
  ["live eof", "delta", noTerminal, unconfirmedOrder],
  ["live suffix eof", "delta", noTerminal, unconfirmedOrder, { suffix: appendedTail }],
  ["buffered eof", "snapshot", noTerminal, unconfirmedOrder],
  ["live failed", "delta", failedWire, rejectedOrder],
  ["live provider error", "delta", providerRejectedWire, rejectedOrder],
  ["buffered provider error", "snapshot", providerRejectedWire, rejectedOrder],
  ["live connection loss", "delta", disconnectedWire, unconfirmedOrder],
  ["buffered connection loss", "snapshot", disconnectedWire, unconfirmedOrder],
  ["live incomplete", "delta", incompleteWire, rejectedOrder],
  ["live rejected", "delta", rejectedArguments, rejectedOrder],
  [
    "live suffix return",
    "delta",
    disconnectedWire,
    unconfirmedOrder,
    { closeReader: true, suffix: appendedTail },
  ],
  ["live suffix incomplete", "delta", incompleteWire, rejectedOrder, { suffix: appendedTail }],
  ["buffered incomplete", "snapshot", incompleteWire, rejectedOrder],
  [
    "projected return",
    "snapshot",
    disconnectedWire,
    projectedOrder,
    { closeReader: true, projected: true },
  ],
];
it.each(
  argumentInterruptions.flatMap(([ending, argument, fault, timings, options]) => {
    const preview = argument === "delta" ? '{"q":' : '{"q":"draft"}';
    const orders: [string, string[]][] = [
      ["before preview", []],
      ["preview only", [preview]],
      ["preview then live", [preview, "ready"]],
      ["live then preview", ["ready", preview]],
    ];
    return orders.map(([order, inputs], index) => ({
      ending,
      argument,
      fault,
      preview,
      order,
      inputs,
      timing: timings[index],
      options,
    }));
  }),
)(
  "interrupted argument delivery: $ending / $order",
  async ({ argument, fault, preview, inputs, timing, options }) => {
    const { closeReader, projected, suffix } = options ?? {};
    const clock = producerClock();
    const { model, source, stream, requestObservation } = await observePreview();
    const tool = { ...interruptedTool };
    const expected = inputs.flatMap((part) =>
      part === preview && suffix ? [part, suffix] : [part],
    );
    const delivered: string[] = [];
    const read = async () => {
      for await (const event of stream) {
        if (projected && event.type === "text_end") {
          delivered.push(event.content);
        } else if (event.type === "toolcall_delta" || event.type === "text_delta") {
          if (event.type === "toolcall_delta") {
            expect(Boolean(event.buffered)).toBe(argument === "snapshot" || event.delta === suffix);
          }
          delivered.push(event.delta);
        }
        if (closeReader && delivered.length === expected.length) {
          break;
        }
      }
    };
    async function* wire() {
      const frames: TimedResponse[] = [[20, responseItem("added", tool)]];
      for (const [index, value] of inputs.entries()) {
        const at = 40 + index * 20;
        if (value === preview) {
          frames.push((argument === "delta" ? argDelta : argRevision)(at, preview));
          if (suffix) {
            frames.push(argRevision(at + 10, preview + suffix));
          }
        } else {
          frames.push(
            [at, responseItem("added", { ...readyText, content: [] }, 1)],
            [
              at,
              projected
                ? responseItem("done", readyText, 1)
                : responseText("delta", "live", "ready", 0, 1),
            ],
          );
        }
      }
      yield* wireAt(clock, frames);
      if (closeReader) {
        await read();
      }
      clock.mockReturnValue(start + 100);
      yield* fault.finish(tool, preview);
    }
    await expect(
      processResponsesStream(wire(), emptyResponse(), source, model, {
        requestObservation,
        projectSnapshotText: projected ? (text) => text : undefined,
      }),
    ).rejects.toThrow(fault.error);
    const error = makeAssistantMessageFixture({ stopReason: "error", errorMessage: "interrupted" });
    source.push({ type: "error", reason: "error", error });
    source.end(error);
    if (!closeReader) {
      await read();
    }
    expect(delivered).toEqual(expected);
    expect(await exportedTiming()).toEqual(timing);
  },
);

it.each([
  { order: "before", first: 40 },
  { order: "same", first: 60 },
  { order: "after", first: 80 },
  { order: "retained", finish: "stop", bound: 60 },
  { order: "length", stop: "length" },
  { order: "native", first: 60 },
  { order: "native promoted", finish: "stop", first: 60 },
  { order: "native truncated", stop: "length" },
  { order: "native replay", buffered: true, bound: 60 },
  { order: "native replay truncated", buffered: true, stop: "length" },
  { order: "native invalid set", finish: "tool_calls", stop: "error" },
  { order: "native invalid replay", finish: "tool_calls", stop: "error", buffered: true },
  { order: "native null at finish", finish: "tool_calls", stop: "error" },
  { order: "native null at EOF", stop: "error" },
  { order: "native interrupted", stop: "error", bound: 60 },
  { order: "native provider error", stop: "error" },
  { order: "native direct provider error", stop: "error" },
  { order: "native provider error replay", stop: "error", buffered: true },
  { order: "native provider error after text", stop: "error", first: 40 },
  { order: "recovered provider error", stop: "error" },
  { order: "native SDK connection", stop: "error", bound: 60 },
  { order: "native SDK abort", stop: "error", bound: 60 },
  { order: "native length interrupted", finish: "length", stop: "error" },
  { order: "recovered length interrupted", finish: "length", stop: "error" },
  { order: "native rejection interrupted", finish: "content_filter", stop: "error" },
  { order: "recovered before name only", finish: "tool_calls", stop: "error" },
  { order: "recovered before null", finish: "tool_calls", stop: "error" },
  { order: "recovered interrupted", stop: "error", bound: 60 },
  { order: "native after text", stop: "length", first: 40 },
  { order: "native before text", stop: "stop", bound: 100 },
  { order: "native with text", first: 60 },
] as const)(
  "settles Completions argument timing against the accepted reply: $order",
  async (row) => {
    const { order, stop = "toolUse", finish = stop === "toolUse" ? "tool_calls" : stop } = row;
    const nativeOnly = order.startsWith("native");
    const interrupted = order.endsWith("interrupted");
    const failure = order.includes("provider error")
      ? new APIError(undefined, { message: "provider rejected" }, undefined, new Headers())
      : order.endsWith("SDK connection")
        ? new APIConnectionError({})
        : order.endsWith("SDK abort")
          ? new APIUserAbortError()
          : undefined;
    const malformed = order.includes("null");
    const text = { content: "Answer" };
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const content =
      '<|DSML|tool_calls><|DSML|invoke name="read">{"path":"recovered.md"}</|DSML|invoke></|DSML|tool_calls>';
    const native = makeCompletionsToolDelta("call_native", "read", '{"path":"native.md"}');
    async function* wire() {
      if (order === "before" || order.endsWith("after text")) {
        now = start + 40;
        yield makeCompletionsChunk(order === "before" ? native : text);
      }
      now = start + 60;
      yield makeCompletionsChunk(
        nativeOnly ? native : order === "same" ? { content, ...native } : { content },
      );
      if (order === "after" || order === "native before text" || order === "native with text") {
        now = start + 80;
        yield makeCompletionsChunk(order === "after" ? native : text);
      }
      if (stop === "error") {
        now = start + 80;
        if (failure) {
          throw failure;
        }
        if (interrupted) {
          if (finish === "length" || finish === "content_filter") {
            yield makeCompletionsChunk({}, finish);
          }
          throw new Error("wire interrupted");
        }
        const invalid = malformed
          ? { name: "read", arguments: null }
          : order.endsWith("name only")
            ? { name: "read" }
            : { name: "", arguments: "{}" };
        yield makeCompletionsChunk({
          tool_calls: [{ index: 1, id: "second", type: "function", function: invalid }],
        });
      }
      now = start + 100;
      if (!order.endsWith("EOF")) {
        yield makeCompletionsChunk({}, finish);
      }
    }
    const source = createAssistantMessageEventStream();

    const stream = await observeStream(
      async () => {
        const message = createAssistantOutput(openRouterModel);
        try {
          const terminalAt = await processCompletionsStream(
            wire(),
            message,
            openRouterModel,
            source,
            {
              ...(order === "native direct provider error"
                ? { mode: "direct" as const, beforeContentBlock: () => {} }
                : { mode: "managed" as const }),
              bufferedChunkCount: "buffered" in row ? 1 : 0,
            },
          );
          finalizeTransportStream({ stream: source, output: message, terminalAt });
        } catch (error) {
          failTransportStream({
            stream: source,
            output: message,
            error,
            cleanup: () =>
              finalizeOpenAICompletionsToolCalls(message, { allowSilentToolCallPromotion: false }),
          });
        }
        return source;
      },
      openRouterModel,
      "recovery",
      "model-call",
    );
    const accepted = [];
    const previews = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta" && event.buffered) {
        previews.push(event.delta);
      }
      if (event.type === "toolcall_end") {
        accepted.push(event.toolCall);
      }
    }
    const result = await stream.result();
    const expected =
      stop !== "toolUse"
        ? []
        : [
            {
              type: "toolCall",
              name: "read",
              arguments: { path: order === "retained" ? "recovered.md" : "native.md" },
            },
          ];
    expect(accepted).toMatchObject(expected);
    expect(result.content).toMatchObject([
      ...expected,
      ...(order.endsWith(" text") ? [{ type: "text", text: text.content }] : []),
    ]);
    expect(result.stopReason).toBe(stop);
    if (stop === "error") {
      expect(result.errorMessage).toContain(
        failure
          ? failure.message
          : interrupted
            ? "wire interrupted"
            : malformed
              ? "malformed JSON arguments"
              : "incomplete or malformed tool call",
      );
    }
    if (nativeOnly) {
      expect(previews).toEqual("buffered" in row ? ['{"path":"native.md"}'] : []);
    }
    if (order === "after" || order === "retained" || order.startsWith("recovered ")) {
      expect(previews).toEqual(['{"path":"recovered.md"}']);
    }
    const first = "first" in row ? row.first : undefined;
    expect(await exportedTiming()).toEqual({
      bound: "bound" in row ? row.bound : undefined,
      first,
      generation: first === undefined || stop === "error" ? undefined : 100 - first,
    });
  },
);

type SseToolProvider = "anthropic" | "anthropic-sdk" | "google";
async function openSseTool(
  provider: SseToolProvider,
  wire: ReturnType<typeof toolSseWire>,
  syntheticEof = false,
) {
  const google = provider === "google" ? googleModel() : undefined;
  const anthropic = {
    ...anthropicModel,
    reasoning: false,
    ...(syntheticEof ? { provider: "synthetic", baseUrl: "https://example.test" } : {}),
  };
  const model = google ?? anthropic;
  const source: StreamFn = google
    ? () => streamGoogleInteractions(google, testConversation, { apiKey: "synthetic" })
    : provider === "anthropic-sdk"
      ? () => streamAnthropic(anthropic, testConversation, { apiKey: "synthetic" })
      : createAnthropicMessagesTransportStreamFn();
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    source,
    callContext(model, "eligibility", "model-call"),
  )(model, testConversation, { apiKey: "synthetic", signal: new AbortController().signal });
  if (!google) {
    wire.write({ type: "message_start", message: { id: "msg", usage: { input_tokens: 1 } } });
  }
  return stream;
}
function initialToolFrame(google: boolean, input: Record<string, string>) {
  return google
    ? toolStep("call", input)
    : {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "call", name: "read", input },
      };
}
function argumentFrame(google: boolean, delta: string) {
  return google
    ? argumentsStep(delta)
    : {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: delta },
      };
}

type NativePreview = readonly [
  scenario: string,
  provider: "anthropic" | "google",
  seed: Record<string, string>,
  delta: string | null,
  exit: "stop" | "error" | "eof" | "open EOF" | "return",
  accepted: Record<string, string> | null,
  timing: Timing | "off",
];
const seedQuery = { q: "draft" },
  nextQuery = { q: "ready" },
  nextJson = '{"q":"ready"}',
  brokenJson = '{"q":"unfinished';
const nativePreviews: NativePreview[] = [
  ["seed without append", "anthropic", seedQuery, null, "stop", seedQuery, boundedTiming(30)],
  ["live replacement", "anthropic", seedQuery, nextJson, "stop", nextQuery, liveTiming(60, 40)],
  [
    "malformed replacement",
    "anthropic",
    seedQuery,
    brokenJson,
    "stop",
    null,
    boundedTiming(undefined),
  ],
  ["interrupted seed", "anthropic", seedQuery, nextJson, "error", null, boundedTiming(30)],
  ["EOF with a sealed seed", "anthropic", seedQuery, nextJson, "eof", null, boundedTiming(30)],
  ["EOF without a block stop", "anthropic", {}, nextJson, "open EOF", null, boundedTiming(60)],
  ["interrupted seed", "google", seedQuery, nextJson, "error", null, boundedTiming(40)],
  [
    "malformed seed replacement",
    "google",
    seedQuery,
    brokenJson,
    "stop",
    null,
    boundedTiming(undefined),
  ],
  ["EOF with incomplete input", "google", {}, brokenJson, "eof", null, boundedTiming(60)],
  ["EOF with a seed", "google", seedQuery, brokenJson, "eof", null, boundedTiming(40)],
  [
    "reader returns before validation",
    "google",
    {},
    nextJson,
    "return",
    nextQuery,
    boundedTiming(60),
  ],
  ["unobserved live", "google", {}, nextJson, "stop", nextQuery, "off"],
  ["unobserved seed", "google", nextQuery, null, "stop", nextQuery, "off"],
  ["unobserved live", "anthropic", {}, nextJson, "stop", nextQuery, "off"],
  ["unobserved replacement", "anthropic", seedQuery, nextJson, "stop", nextQuery, "off"],
];
it.each(nativePreviews)(
  "%s on native %s",
  async (_name, provider, seed, delta, exit, accepted, timing) => {
    if (timing === "off") {
      setDiagnosticsEnabledForProcess(false);
    }
    const clock = producerClock(),
      wire = toolSseWire(),
      google = provider === "google";
    const eof = exit === "eof" || exit === "open EOF";
    const finish = () => {
      clock.mockReturnValue(start + 100);
      if (exit === "error") {
        wire.fail("wire interrupted");
        return;
      }
      if (!google && exit !== "open EOF") {
        wire.write(blockStop(0));
      }
      if (!eof) {
        for (const frame of google
          ? [stepStop, requiresAction]
          : [messageDelta("tool_use"), messageStop]) {
          wire.write(frame);
        }
      }
      wire.close();
    };
    try {
      const stream = await openSseTool(provider, wire, eof);
      const seen = [],
        calls = [];
      for await (const ev of stream) {
        if (
          timing === "off" &&
          (ev.type === "toolcall_start" ||
            ev.type === "toolcall_delta" ||
            (google && ev.type === "toolcall_end"))
        ) {
          expect(getAssistantEventTimes(ev)).toBeUndefined();
          if (!google && ev.type !== "toolcall_end") {
            expect(Boolean(ev.buffered)).toBe(
              ev.type === "toolcall_start" && Object.keys(seed).length > 0,
            );
          }
        }
        if (ev.type === "start") {
          clock.mockReturnValue(start + (google ? 40 : 30));
          wire.write(initialToolFrame(google, seed));
        } else if (ev.type === "toolcall_start") {
          if (delta === null) {
            finish();
          } else {
            clock.mockReturnValue(start + 60);
            wire.write(argumentFrame(google, delta));
          }
        } else if (ev.type === "toolcall_delta") {
          seen.push(ev.delta);
          if (exit === "return") {
            break;
          }
          finish();
        } else if (ev.type === "toolcall_end") {
          calls.push(ev.toolCall.arguments);
        }
      }
      if (exit === "return") {
        finish();
      }
      const reply = await stream.result();
      expect(seen).toEqual(delta === null ? [] : [delta]);
      expect(calls).toEqual(accepted && exit !== "return" ? [accepted] : []);
      expect(reply.stopReason, reply.errorMessage).toBe(accepted ? "toolUse" : "error");
      if (accepted || !google) {
        expect(reply.content).toMatchObject(
          accepted ? [{ type: "toolCall", arguments: accepted }] : [],
        );
      } else if (eof) {
        expect(reply.errorMessage).toMatch(/malformed JSON arguments|before a terminal event/);
      } else if (exit === "error") {
        expect(reply.errorMessage).toContain("wire interrupted");
      } else {
        expect(reply.errorCode).toBe("malformed_tool_call_arguments");
      }
      expect(await exportedTiming(timing === "off")).toEqual(timing === "off" ? undefined : timing);
    } finally {
      wire.restore();
    }
  },
);

it.each([
  { finish: "tool_calls", stop: "toolUse", disabled: true },
  { finish: "tool_calls", stop: "toolUse", disabled: true, buffered: true },
  { finish: "model_length", stop: "length" },
  { finish: "length", stop: "length", buffered: true },
  { finish: "stop", stop: "stop" },
  { finish: "tool_calls", stop: "toolUse", first: 60 },
  { finish: "tool_calls", stop: "toolUse", buffered: true, bound: 60 },
  { finish: "tool_calls", stop: "error", invalid: true },
  { finish: "model_length", stop: "length", text: true, first: 80 },
  { finish: "tool_calls", stop: "toolUse", text: true, first: 60 },
  { finish: "tool_calls", stop: "toolUse", early: true, bound: 60 },
  { finish: "tool_calls", stop: "toolUse", early: true, buffered: true, bound: 60 },
] as const)("Mistral settles arguments: $finish $stop $buffered $text $disabled", async (row) => {
  if (row.disabled) {
    setDiagnosticsEnabledForProcess(false);
  }
  let now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const model = makeProviderModelFixture<"mistral-conversations">({
    api: "mistral-conversations",
    provider: "mistral",
    id: "mistral-large-latest",
    baseUrl: "https://example.test",
  });
  const encoder = new TextEncoder();
  const response = new TransformStream<Uint8Array, Uint8Array>();
  const writer = response.writable.getWriter();
  const host = getAiTransportHost();
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async () =>
      new Response(response.readable, { headers: { "content-type": "text/event-stream" } }),
  });
  const send = (delta: unknown, finish_reason: string | null = null) =>
    writer.write(
      encoder.encode(
        "data: " +
          JSON.stringify({
            id: "mistral",
            object: "chat.completion.chunk",
            created: 1,
            model: model.id,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n",
      ),
    );
  try {
    const stream = await observeStream(
      () => streamMistral(model, { messages: [] }, { apiKey: "synthetic" }),
      model,
      "mistral",
      "model-call",
    );
    const args = { path: "example.md" };
    const wireArgs = row.invalid ? "[]" : row.buffered ? args : JSON.stringify(args);
    const delivered = [];
    const accepted = [];
    const finish = async () => {
      now = start + 100;
      await send(row.early ? { content: "terminal" } : {}, row.finish);
      if (row.early) {
        return;
      }
      await writer.write(encoder.encode("data: [DONE]\n\n"));
      await writer.close();
    };
    for await (const event of stream) {
      if (event.type === "start") {
        now = start + 60;
        await send({
          tool_calls: [
            {
              id: "call00001",
              type: "function",
              index: 0,
              function: { name: "read", arguments: wireArgs },
            },
          ],
        });
      } else if (event.type === "toolcall_delta") {
        delivered.push(event.delta);
        if (row.disabled) {
          expect.soft(getAssistantEventTimes(event)).toBeUndefined();
          expect.soft(Boolean(event.buffered)).toBe(Boolean(row.buffered));
        }
        if (row.text) {
          now = start + 80;
          await send({ content: "ready" });
        } else {
          await finish();
        }
      } else if (event.type === "text_delta") {
        delivered.push(event.delta);
        if (row.early) {
          break;
        }
        await finish();
      } else if (event.type === "toolcall_end") {
        accepted.push(event.toolCall.arguments);
      }
    }
    if (row.early) {
      expect(delivered).toEqual([JSON.stringify(args), "terminal"]);
      const timing = await exportedTiming();
      await writer.write(encoder.encode("data: [DONE]\n\n"));
      await writer.close();
      expect((await stream.result()).stopReason).toBe("toolUse");
      expect(timing).toEqual(boundedTiming(60));
      return;
    }
    const result = await stream.result();
    expect(result.stopReason, result.errorMessage).toBe(row.stop);
    expect(delivered).toEqual([
      row.invalid ? "[]" : JSON.stringify(args),
      ...(row.text ? ["ready"] : []),
    ]);
    expect(accepted).toEqual(row.stop === "toolUse" ? [args] : []);
    expect(result.content).toMatchObject([
      ...(row.stop === "toolUse" ? [{ type: "toolCall", arguments: args }] : []),
      ...(row.text ? [{ type: "text", text: "ready" }] : []),
    ]);
    if (row.disabled) {
      await exportedTiming(true);
      return;
    }
    expect(await exportedTiming()).toEqual({
      first: row.first,
      bound: row.bound,
      generation: row.first === undefined ? undefined : 100 - row.first,
    });
  } finally {
    configureAiTransportHost(host);
  }
});

it.each(
  ["immediate", "queued"].flatMap((schedule) => [
    { schedule, buffered: 0, keep: false },
    { schedule, buffered: 1, keep: false },
    { schedule, buffered: 1, keep: true },
    { schedule, buffered: 2, keep: true },
    { schedule, buffered: 2, keep: false },
    { schedule, buffered: 2, keep: false, partial: true },
    { schedule, buffered: 1, keep: false, copied: true },
  ]),
)(
  "managed Completions retains the first surviving append: $schedule / buffered=$buffered / keep=$keep",
  async (row) => {
    const { schedule, buffered, keep } = row;
    const partial = "partial" in row && row.partial;
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const source = createAssistantMessageEventStream();

    const stream = await observeStream(
      wrapStreamFnTextTransforms({
        streamFn: () => source,
        output: [{ from: keep ? "absent" : /DRAFT/g, to: "" }],
      }),
      openRouterModel,
      "append",
      "model-call",
    );
    const { read: readDelta, received: delivered } = textDeltaReader(stream);
    async function* wire() {
      for (const [at, content] of [
        ...(buffered === 2
          ? ([
              [55, "DRAFT"],
              [60, partial ? "Keep" : "DRAFT"],
            ] as const)
          : ([[60, "DRAFT"]] as const)),
        [70, "Ready"],
        [80, "!"],
      ] as const) {
        now = start + at;
        yield makeCompletionsChunk({ content });
        if (schedule === "immediate") {
          expect(await readDelta()).toBe(true);
        }
      }
      now = start + 100;
      yield makeCompletionsChunk({}, "stop");
    }
    const message = createAssistantOutput(openRouterModel);
    const sink: Parameters<typeof processCompletionsStream>[3] =
      "copied" in row
        ? {
            push(event) {
              if (event.type === "text_delta" && event.buffered) {
                const copy = { ...event };
                copyAssistantEventTimes(event, copy, true);
                source.push(copy);
              } else {
                source.push(event);
              }
            },
          }
        : source;
    const terminalAt = await processCompletionsStream(wire(), message, openRouterModel, sink, {
      mode: "managed",
      bufferedChunkCount: buffered,
    });
    finalizeTransportStream({ stream: source, output: message, terminalAt });
    while (await readDelta()) {}
    const drafts = partial
      ? ["", "Keep"]
      : Array.from({ length: buffered === 2 ? 2 : 1 }, () => (keep ? "DRAFT" : ""));
    const text = drafts.join("") + "Ready!";
    expect(delivered).toEqual(schedule === "queued" ? [text] : [...drafts, "Ready", "!"]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text }]);
    expect(await exportedTiming()).toEqual(
      keep || partial ? boundedTiming(buffered === 2 && !partial ? 55 : 60) : liveTiming(70, 30),
    );
  },
);

const sdkTool = (q = "draft"): ToolCall => ({
  type: "toolCall",
  name: "read",
  id: "call",
  arguments: { q },
  async: true,
});

it.each([
  ["retained after explicit admission", true, "match", "length", liveTiming(40, 60)],
  ["producer veto despite admission", false, "match", "length", boundedTiming(undefined)],
  ["producer veto despite error admission", false, "match", "error", boundedTiming(undefined)],
  ["different admitted id", true, "other", "length", boundedTiming(undefined)],
  ["shared acceptance with missing seed name", true, "unnamed", "length", boundedTiming(60)],
  ["shared acceptance after identity mutation", true, "mutate", "length", boundedTiming(60)],
] as const)(
  "explicit SDK preview authority: %s",
  async (_name, confirmed, identity, reason, timing) => {
    const clock = producerClock(),
      tool = sdkTool(),
      partial = makeAssistantMessageFixture({ stopReason: "toolUse", content: [tool] });
    const result = makeAssistantMessageFixture({ stopReason: reason, content: [] });
    const stream = await observeStream(
      (_m, _ctx, options) => {
        const observation = providerRequestObservation.get(options);
        if (!observation) {
          throw new Error("missing request observer");
        }
        observation.allowsToolTiming = () => true;
        observation.admittedToolAt = () => (identity === "other" ? { ...tool, id: "other" } : tool);
        const source = createAssistantMessageEventStream(),
          stamp = { toolAcceptance: { confirmed } };
        clock.mockReturnValue(start + 40);
        if (identity === "unnamed") {
          source.push(
            {
              type: "toolcall_start",
              contentIndex: 0,
              buffered: true,
              partial: makeAssistantMessageFixture({ content: [{ ...tool, name: "" }] }),
            },
            stamp,
          );
        } else {
          if (identity === "mutate") {
            partial.content[0] = { ...tool, id: "before" };
          }
          source.push(
            { type: "toolcall_delta", contentIndex: 0, partial, delta: '{"q":"draft"}' },
            stamp,
          );
          partial.content[0] = tool;
        }
        clock.mockReturnValue(start + 60);
        source.push({ type: "toolcall_end", contentIndex: 0, partial, toolCall: tool }, stamp);
        clock.mockReturnValue(start + 100);
        if (reason === "error") {
          source.push({ type: "error", reason, error: result });
        } else {
          source.push({ type: "done", reason: "toolUse", message: partial });
        }
        source.end(result);
        return {
          result: async () => result,
          [Symbol.asyncIterator]: () => source[Symbol.asyncIterator](),
        };
      },
      openRouterModel,
      "sdk-authority",
    );
    const ends = [];
    for await (const event of stream) {
      if (event.type === "toolcall_end") {
        ends.push(event.toolCall);
      }
    }
    expect(ends).toEqual([tool]);
    expect(await stream.result()).toBe(result);
    expect(await exportedTiming()).toEqual(timing);
  },
);

it.each([
  "abandoned",
  "abandoned mixed",
  "result overrides done",
  "mismatched admission",
  "admitted error",
] as const)("SDK reply, not its tool end, owns implicit preview: %s", async (mode) => {
  const clock = producerClock(),
    tool = sdkTool(),
    partial = makeAssistantMessageFixture({ stopReason: "toolUse", content: [tool] });
  const abandoned = mode.startsWith("abandoned"),
    error = mode.endsWith("admission") || mode.endsWith("error");
  const result = makeAssistantMessageFixture({ stopReason: error ? "error" : "stop", content: [] });
  const readResult = vi.fn(async () => result);
  const stream = await observeStream(
    (_m, _ctx, options) => {
      const observation = providerRequestObservation.get(options);
      if (observation && error) {
        observation.allowsToolTiming = () => true;
        observation.admittedToolAt = () => (mode === "admitted error" ? tool : sdkTool("other"));
      }
      const source = createAssistantMessageEventStream();
      clock.mockReturnValue(start + 40);
      if (mode === "abandoned mixed") {
        source.push(
          { type: "toolcall_start", contentIndex: 0, partial, buffered: true },
          { toolAcceptance: { confirmed: true } },
        );
      } else {
        source.push({ type: "toolcall_delta", contentIndex: 0, partial, delta: '{"q":"draft"}' });
      }
      clock.mockReturnValue(start + 60);
      source.push({ type: "toolcall_end", contentIndex: 0, partial, toolCall: tool });
      clock.mockReturnValue(start + 100);
      if (error) {
        source.push({ type: "error", reason: "error", error: result });
      } else {
        source.push({ type: "done", reason: "toolUse", message: partial });
      }
      source.end(result);
      return { result: readResult, [Symbol.asyncIterator]: () => source[Symbol.asyncIterator]() };
    },
    openRouterModel,
    "implicit-authority",
  );
  const ends = [];
  for await (const event of stream) {
    if (event.type === "toolcall_end") {
      ends.push(event.toolCall);
    }
    if (abandoned && event.type === "done") {
      break;
    }
  }
  expect(ends).toEqual([tool]);
  if (abandoned) {
    expect(readResult).not.toHaveBeenCalled();
  }
  expect(await stream.result()).toBe(result);
  expect(await exportedTiming()).toEqual(
    boundedTiming(abandoned || mode === "admitted error" ? 40 : undefined),
  );
});

it.each(["eager", "prebuilt", "delayed", "bound"] as const)(
  "SDK captures mutable arguments before delivery: %s",
  async (binding) => {
    const clock = producerClock(),
      tool = sdkTool(),
      final = sdkTool("final");
    const partial = makeAssistantMessageFixture({ content: [tool] });
    const result = makeAssistantMessageFixture({
      stopReason: "toolUse",
      content: [final, { type: "text", text: "live" }],
    });
    const before = createAssistantMessageEventStream();
    function emit(source: typeof before) {
      clock.mockReturnValue(start + 40);
      source.push(
        { type: "toolcall_start", contentIndex: 0, partial, buffered: true },
        { snapshotAt: start + 40 },
      );
      tool.arguments.q = "final";
      clock.mockReturnValue(start + 80);
      source.push({ type: "text_delta", contentIndex: 1, delta: "live" });
      clock.mockReturnValue(start + 100);
      source.push({ type: "done", reason: "toolUse", message: result });
      source.end(result);
    }
    const stream = await observeStream(
      async () => {
        if (binding === "delayed") {
          await Promise.resolve();
        }
        const source =
          binding === "bound" || binding === "prebuilt"
            ? before
            : createAssistantMessageEventStream();
        if (binding !== "bound") {
          emit(source);
        }
        return source;
      },
      openRouterModel,
      "mutable-tool",
    );
    if (binding === "bound") {
      emit(before);
    }
    expect(await collectText(stream, "text_delta")).toEqual(["live"]);
    expect(await stream.result()).toBe(result);
    expect(await exportedTiming()).toEqual(liveTiming(80, 20));
  },
);

it("SDK restart forgets previews from the previous attempt", async () => {
  const clock = producerClock(),
    source = createAssistantMessageEventStream(),
    tool = sdkTool();
  const earlier = makeAssistantMessageFixture({ content: [tool] });
  const result = makeAssistantMessageFixture({
    stopReason: "toolUse",
    content: [sdkTool("final"), { type: "text", text: "live" }],
  });
  const stream = await observeStream(() => source, openRouterModel, "restart");
  clock.mockReturnValue(start + 40);
  source.push({
    type: "toolcall_delta",
    contentIndex: 0,
    partial: earlier,
    delta: '{"q":"draft"}',
  });
  clock.mockReturnValue(start + 50);
  source.push({ type: "start", partial: result });
  clock.mockReturnValue(start + 60);
  source.push({ type: "toolcall_delta", contentIndex: 0, partial: result, delta: '{"q":"final"}' });
  clock.mockReturnValue(start + 80);
  source.push({ type: "text_delta", contentIndex: 1, delta: "live" });
  clock.mockReturnValue(start + 100);
  source.push({ type: "done", reason: "toolUse", message: result });
  source.end(result);
  expect(await collectText(stream, "text_delta")).toEqual(["live"]);
  expect(await stream.result()).toBe(result);
  expect(await exportedTiming()).toEqual(liveTiming(60, 40));
});

it.each([
  ["live", "accepted", liveTiming(60, 40)],
  ["seed", "accepted", boundedTiming(60)],
  ["end", "accepted", boundedTiming(60)],
  ["live", "result", { first: 60, bound: undefined, generation: undefined }],
  ["live", "revised result", { first: 80, bound: undefined, generation: undefined }],
  ["live", "error", boundedTiming(undefined)],
  ["live", "return", boundedTiming(60)],
] as const)("frozen SDK iterator: %s / %s", async (kind, exit, timing) => {
  const clock = producerClock();
  const tool: ToolCall = { type: "toolCall", id: "call", name: "read", arguments: { q: "draft" } };
  const partial = makeAssistantMessageFixture({ content: [tool] });
  const retained = exit === "revised result" ? { ...tool, arguments: { q: "final" } } : tool;
  const failed = exit === "error",
    resultOnly = exit.endsWith("result");
  const message = makeAssistantMessageFixture({
    stopReason: failed ? "error" : "toolUse",
    content: failed ? [] : [retained, { type: "text", text: "live" }],
  });
  const readResult = vi.fn(async () => message);
  const event: AssistantMessageEvent =
    kind === "seed"
      ? { type: "toolcall_start", contentIndex: 0, partial, buffered: true }
      : kind === "end"
        ? { type: "toolcall_end", contentIndex: 0, partial, toolCall: tool }
        : { type: "toolcall_delta", contentIndex: 0, partial, delta: '{"q":"draft"}' };
  const stream = await observeStream(
    () =>
      Object.freeze({
        result: readResult,
        async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
          clock.mockReturnValue(start + 60);
          yield Object.freeze(event);
          if (!failed) {
            clock.mockReturnValue(start + 80);
            yield { type: "text_delta", contentIndex: 1, delta: "live" };
          }
          clock.mockReturnValue(start + 100);
          if (failed) {
            yield { type: "error", reason: "error", error: message };
          } else if (!resultOnly) {
            yield { type: "done", reason: "toolUse", message };
          }
        },
      }),
    openRouterModel,
    "readonly",
  );
  const seen = [];
  for await (const item of stream) {
    seen.push(item);
    if (exit === "return") {
      break;
    }
  }
  expect(seen[0]).toEqual(event);
  expect(seen.slice(1).map((item) => item.type)).toEqual(
    exit === "return"
      ? []
      : failed
        ? ["error"]
        : resultOnly
          ? ["text_delta"]
          : ["text_delta", "done"],
  );
  if (exit === "return") {
    expect(readResult).not.toHaveBeenCalled();
  } else {
    expect(await stream.result()).toBe(message);
  }
  expect(await exportedTiming()).toEqual(timing);
});

it("unmarked SDK argument bytes alone do not time a rejected result", async () => {
  const clock = producerClock(),
    source = createAssistantMessageEventStream();
  const stream = await observeStream(() => source, openRouterModel, "rejected-result");
  const delta = '{"q":"draft"}';
  const partial = makeAssistantMessageFixture({ content: [{ ...sdkTool(), partialJson: delta }] });
  clock.mockReturnValue(start + 60);
  source.push({ type: "toolcall_start", contentIndex: 0, partial });
  source.push({ type: "toolcall_delta", contentIndex: 0, partial, delta });
  clock.mockReturnValue(start + 100);
  const result = makeAssistantMessageFixture({
    stopReason: "error",
    content: [],
    errorMessage: "invalid arguments",
  });
  source.end(result);
  const seen = [];
  for await (const event of stream) {
    seen.push(event.type === "toolcall_delta" ? event.delta : event.type);
  }
  expect(seen).toEqual(["toolcall_start", delta]);
  expect(await stream.result()).toBe(result);
  expect(await exportedTiming()).toEqual(boundedTiming(undefined));
});

it.each(["name", "id"])("SDK retained preview: replaced %s before error", async (field) => {
  const source = createAssistantMessageEventStream();
  const stream = await observeStream(() => source, openRouterModel, "replaced", "sdk");
  const tool = { type: "toolCall" as const, id: "call", name: "read", arguments: {} };
  const parts = ['{"q":"', 'old"}', '{"q":'];
  for (const [index, delta] of parts.entries()) {
    const partial = makeAssistantMessageFixture({
      content: [index === 2 ? { ...tool, [field]: "changed" } : tool],
    });
    source.push({ type: "toolcall_delta", contentIndex: 0, partial, delta });
  }
  const error = makeAssistantMessageFixture({
    stopReason: "error",
    content: [],
    errorMessage: "rejected",
  });
  source.push({ type: "error", reason: "error", error });
  source.end(error);
  const seen = [];
  for await (const ev of stream) {
    if (ev.type === "toolcall_delta") {
      seen.push(ev.delta);
    }
  }
  expect(seen).toEqual(parts);
  expect((await stream.result()).content).toEqual([]);
  expect(await exportedTiming()).toEqual({
    bound: undefined,
    first: undefined,
    generation: undefined,
  });
});

async function sdkArgumentStream(deltaPartial?: Pick<ToolCall, "partialJson">) {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const stream = await observeStream(() => source, openRouterModel, "sdk", "model-call");
  const tool: ToolCall = { type: "toolCall", id: "call", name: "read", arguments: { q: "ready" } };
  const partial = makeAssistantMessageFixture({
    content: [deltaPartial ? { ...tool, ...deltaPartial } : tool],
  });
  return {
    tool,
    seed(patch: Partial<ToolCall>, buffered = false) {
      clock.mockReturnValue(start + 40);
      source.push({
        type: "toolcall_start",
        contentIndex: 0,
        partial: makeAssistantMessageFixture({ content: [{ ...tool, ...patch }] }),
        ...(buffered ? { buffered: true as const } : {}),
      });
    },
    append(at: number, delta: string, stamp?: { snapshotAt: number; provisional?: true }) {
      clock.mockReturnValue(start + at);
      source.push({ type: "toolcall_delta", partial, contentIndex: 0, delta }, stamp);
    },
    end(at: number, stamp?: { snapshotAt: number; provisional?: true }, toolCall = tool) {
      clock.mockReturnValue(start + at);
      source.push({ type: "toolcall_end", partial, contentIndex: 0, toolCall }, stamp);
    },
    text(buffered = false) {
      clock.mockReturnValue(start + 80);
      source.push({
        type: "text_delta",
        contentIndex: 1,
        delta: "ready",
        ...(buffered ? { buffered: true as const } : {}),
      });
    },
    async finish(
      accepted: ToolCall | null,
      expectedDeltas: string[],
      timing: Timing,
      options?: {
        reason?: "toolUse" | "stop" | "length";
        resultOnly?: boolean;
      },
    ) {
      const reason = options?.reason ?? "length";
      const content = [...(accepted ? [accepted] : []), { type: "text" as const, text: "ready" }];
      const expectedContent = structuredClone(content);
      const message = makeAssistantMessageFixture({ stopReason: reason, content });
      clock.mockReturnValue(start + 100);
      if (!options?.resultOnly) {
        source.push({ type: "done", reason, message });
      }
      source.end(message);
      const args = [],
        text = [];
      for await (const event of stream) {
        if (event.type === "toolcall_delta") {
          args.push(event.delta);
        }
        if (event.type === "text_delta") {
          text.push(event.delta);
        }
      }
      expect(args).toEqual(expectedDeltas);
      expect(text).toEqual(["ready"]);
      expect((await stream.result()).content).toEqual(expectedContent);
      expect(await exportedTiming()).toEqual(timing);
    },
  };
}

type ArgumentFragmentProof = readonly [
  name: string,
  prefix: string,
  parts: readonly string[],
  retained: Partial<ToolCall>,
  timing: Timing,
  snapshotPart?: number,
];
const revisedArgs = { arguments: { q: "final" } };
const sharedArgs = { arguments: { q: "read later" } };
const signedArgs = { argumentsSignature: { value: '{"q":"ready"}', raw: '{"q": "ready"}' } };
const argumentFragments: ArgumentFragmentProof[] = [
  ["equivalent formatted JSON", "", ['{ "q":', '"ready" }'], {}, liveTiming(60, 40)],
  [
    "nested value under retained key",
    '{"filters":',
    ['{"status":'],
    { arguments: { filters: { status: "open" } } },
    liveTiming(60, 40),
  ],
  [
    "nested value moved to top level",
    '{"filters":',
    ['{"status":'],
    { arguments: { status: "open" } },
    liveTiming(80, 20),
  ],
  ["verified raw signature", "", ['{"q": "rea'], signedArgs, liveTiming(60, 40)],
  [
    "stale raw signature",
    "",
    ['{"q": "rea'],
    { ...signedArgs, ...revisedArgs },
    liveTiming(80, 20),
  ],
  [
    "key syntax alone is not a retained value",
    '{"page":1',
    [',"q":"', "rea", 'dy"}'],
    { arguments: { page: 1, q: "new" } },
    liveTiming(80, 20),
  ],
  [
    "first retained value after seeded syntax",
    '{"page":1',
    [',"q":"', "rea", 'dy"}'],
    { arguments: { page: 1, q: "read later" } },
    liveTiming(70, 30),
  ],
  [
    "timed object key is not a retained value",
    "",
    ['{"a":1,"b":2', ',"c":', '"old"}'],
    { arguments: { a: 1, b: 2, c: "new" } },
    liveTiming(60, 40),
    1,
  ],
  [
    "timed retained value",
    "",
    ['{"a":1,"b":2', ',"c":"n', 'ow"}'],
    { arguments: { a: 1, b: 2, c: "new" } },
    boundedTiming(40),
    1,
  ],
  [
    "timed middle retained on revision",
    "",
    ['{"q":"r', "ea", "dy", '"}'],
    sharedArgs,
    boundedTiming(40),
    1,
  ],
  [
    "timed tail replaced on revision",
    "",
    ['{"q":"r', "ea", "dy", '"}'],
    sharedArgs,
    liveTiming(60, 40),
    2,
  ],
];
it("SDK retains argument bytes: same raw seed and delta", async () => {
  const raw = '{"q":"ready"}';
  const call = await sdkArgumentStream({ partialJson: raw });
  call.seed({ partialJson: raw });
  call.append(60, raw);
  call.text();
  await call.finish({ ...call.tool, async: true }, [raw], liveTiming(60, 40));
});

it.each(argumentFragments.map((history) => ({ name: history[0], history })))(
  "SDK retains argument bytes: $name",
  async ({ history: [, prefix, parts, retained, timing, snapshotPart] }) => {
    const call = await sdkArgumentStream();
    if (prefix) {
      call.seed({ partialJson: prefix });
    }
    for (const [index, part] of parts.entries()) {
      call.append(
        index ? 70 : 60,
        part,
        index === snapshotPart ? { snapshotAt: start + 40 } : undefined,
      );
    }
    call.text();
    await call.finish({ ...call.tool, async: true, ...retained }, [...parts], timing);
  },
);

it.each([
  ["ordinary call at toolUse", "toolUse", false, {}, liveTiming(60, 40)],
  ["ordinary call at stop", "stop", false, {}, liveTiming(80, 20)],
  ["async call at length", "length", false, { async: true }, liveTiming(60, 40)],
  ["retained result without done", "stop", true, { async: true }, liveTiming(60, 40)],
  ["dropped result without done", "stop", true, null, liveTiming(80, 20)],
  ["changed id", "toolUse", false, { id: "other" }, liveTiming(80, 20)],
  ["changed name", "toolUse", false, { name: "other" }, liveTiming(80, 20)],
  [
    "revised arguments despite tool end",
    "length",
    false,
    { async: true, ...revisedArgs },
    liveTiming(80, 20),
  ],
] as const)(
  "SDK settles unmarked arguments against the final reply: %s",
  async (_name, reason, resultOnly, retained, timing) => {
    const call = await sdkArgumentStream(),
      delta = '{"q":"ready"}';
    call.append(60, delta);
    if (!resultOnly) {
      call.end(70);
    }
    call.text();
    await call.finish(retained ? { ...call.tool, ...retained } : null, [delta], timing, {
      reason,
      resultOnly,
    });
  },
);

it.each([
  ["buffered seed", true, false, false, false, boundedTiming(40)],
  ["revised seed", true, false, true, false, liveTiming(80, 20)],
  ["confirmed end predates live delta", false, false, false, false, boundedTiming(40)],
  ["provisional end does not preempt live delta", false, true, false, false, liveTiming(60, 40)],
  ["revised snapshot loses to buffered text", false, false, true, true, boundedTiming(80)],
] as const)(
  "SDK orders retained snapshots: %s",
  async (_name, seed, provisional, revised, bufferedText, timing) => {
    const call = await sdkArgumentStream(),
      delta = '{"q":"ready"}';
    if (seed) {
      call.seed({}, true);
    } else {
      call.append(60, delta);
      call.end(70, {
        snapshotAt: start + 40,
        ...(provisional ? { provisional: true as const } : {}),
      });
    }
    call.text(bufferedText);
    await call.finish(
      { ...call.tool, async: true, ...(revised ? revisedArgs : {}) },
      seed ? [] : [delta],
      timing,
    );
  },
);

it("SDK orders a backdated async tool end after buffered text", async () => {
  const call = await sdkArgumentStream();
  const retained = { ...call.tool, async: true as const };
  call.text(true);
  call.end(90, { snapshotAt: start + 40 }, retained);
  await call.finish(retained, [], boundedTiming(40));
});

it("SDK retained argument delta stays exact despite provisional snapshot times", async () => {
  const call = await sdkArgumentStream();
  const retained = { ...call.tool, async: true as const };
  const delta = '{"q":"ready"}';
  call.append(60, delta, { snapshotAt: start + 55, provisional: true });
  call.end(70, { snapshotAt: start + 70, provisional: true }, retained);
  call.text();
  await call.finish(retained, [delta], liveTiming(60, 40));
});

it.each(
  caseProduct({
    profile: ["sdk", "managed"] as const,
    ending: [
      "STOP",
      "MAX_TOKENS",
      "CONTINUATION",
      "SAFETY",
      "blocked",
      "eof",
      "disconnect",
      "MAX_TOKENS disconnect",
      "SAFETY disconnect",
    ],
    text: [false, true],
  }),
)(
  "GenerateContent tool decision: $profile / $ending / text=$text",
  async ({ profile, ending, text }) => {
    const clock = producerClock();
    const model = makeProviderModelFixture({
      api: "google-generative-ai",
      provider: "google",
      id: "fixture",
      baseUrl: "https://example.test",
    });
    const args = { q: "ready" };
    const interrupted = ending === "eof" || ending === "disconnect";
    const accepted = ending === "STOP";
    const length = ending === "MAX_TOKENS" || ending === "CONTINUATION";
    async function* chunks() {
      clock.mockReturnValue(start + 60);
      yield {
        candidates: [
          { content: { parts: [{ functionCall: { name: "read", id: "call", args } }] } },
        ],
      };
      if (text) {
        clock.mockReturnValue(start + 80);
        yield { candidates: [{ content: { parts: [{ text: "visible" }] } }] };
      }
      clock.mockReturnValue(start + 100);
      if (ending === "blocked") {
        yield { promptFeedback: { blockReason: "SAFETY" } };
      } else if (!interrupted) {
        yield { candidates: [{ finishReason: ending.split(" ")[0] }] };
      }
      if (ending.endsWith("disconnect")) {
        throw new Error("wire interrupted");
      }
    }
    const source = createAssistantMessageEventStream();
    const output = emptyResponse();

    const stream = await observeStream(() => source, model, "generate", "model-call");
    await consumeGoogleGenerateContentStream({
      chunks: chunks(),
      stream: source,
      output,
      model,
      profile,
      nextToolCallId: () => "generated",
    }).catch((error: unknown) => failTransportStream({ stream: source, output, error }));
    const delivered = [];
    for await (const event of stream) {
      if (event.type === "toolcall_end") {
        delivered.push(event.toolCall.arguments);
      }
      if (event.type === "text_delta") {
        delivered.push(event.delta);
      }
    }
    const reply = await stream.result();
    expect(delivered).toEqual(text ? [args, "visible"] : [args]);
    expect(reply.stopReason, reply.errorMessage).toBe(
      accepted ? "toolUse" : length ? "length" : "error",
    );
    expect(reply.content.filter((item) => item.type === "text").map((item) => item.text)).toEqual(
      text ? ["visible"] : [],
    );
    const first = text && !accepted && !interrupted ? 80 : undefined;
    expect(await exportedTiming()).toEqual({
      first,
      bound: accepted || interrupted ? 60 : undefined,
      generation: length && text ? 20 : undefined,
    });
  },
);

it.each(
  [
    { api: "mistral", outcome: "ambiguous", error: "continuation is ambiguous" },
    { api: "mistral", outcome: "conflict", error: "identities conflict" },
    { api: "mistral", outcome: "rename", error: "changed function name" },
    { api: "mistral", outcome: "disconnect", error: "socket lost" },
    { api: "completions", outcome: "text cap", error: "post-tool-call delta buffer limit" },
    { api: "completions", outcome: "recovery cap", error: "DSML recovery buffer limit" },
    { api: "completions", outcome: "nested recovery", error: "Nested DeepSeek DSML" },
    { api: "completions", outcome: "argument cap", error: "tool-call argument buffer limit" },
    { api: "completions", outcome: "disconnect", error: "socket lost" },
  ].flatMap(({ api, outcome, error }) =>
    [false, true].map((text) => ({ api, outcome, error, text })),
  ),
)(
  "local rejection: $api / $outcome / surviving text=$text",
  async ({ api, outcome, error, text }) => {
    const clock = producerClock();
    const host = getAiTransportHost();
    const mistral = makeProviderModelFixture<"mistral-conversations">({
      api: "mistral-conversations",
      provider: "mistral",
      id: "mistral-large-latest",
      baseUrl: "https://example.test",
    });
    const model =
      api === "mistral"
        ? mistral
        : {
            ...openRouterModel,
            baseUrl: "https://example.test/v1",
            compat: { ...openRouterModel.compat, emitsDsmlToolCalls: true },
          };
    const response = new TransformStream<Uint8Array, Uint8Array>();
    const writer = response.writable.getWriter();
    configureAiTransportHost({
      ...host,
      buildModelFetch: () => async () =>
        new Response(response.readable, { headers: { "content-type": "text/event-stream" } }),
    });
    const send = (delta: unknown) =>
      writer.write(
        new TextEncoder().encode(
          "data: " +
            JSON.stringify(makeCompletionsChunk(delta, null, { model: model.id })) +
            "\n\n",
        ),
      );
    const call = (name: string, args: string, id?: string) => ({
      type: "function",
      ...(id ? { id } : {}),
      function: { name, arguments: args },
    });
    const prefix = '{"query":';
    const pair = outcome === "ambiguous" || outcome === "conflict";
    const initial =
      api === "mistral"
        ? {
            tool_calls: [
              call("lookup", prefix, "example01"),
              ...(pair
                ? [call(outcome === "conflict" ? "other" : "lookup", prefix, "example02")]
                : []),
            ],
          }
        : makeCompletionsToolDelta("example01", "lookup", prefix);
    try {
      const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
        api === "mistral"
          ? () => streamMistral(mistral, { messages: [] }, { apiKey: "synthetic" })
          : createOpenAICompletionsTransportStreamFn(),
        callContext(model, "local-rejection", "rejected"),
      );
      const stream = await invoke(
        model,
        { messages: [{ role: "user", content: "test", timestamp: 1 }] },
        { apiKey: "synthetic" },
      );
      const previews: string[] = [];
      const visible: string[] = [];
      const accepted = [];
      for await (const event of stream) {
        if (event.type === "start" && text) {
          clock.mockReturnValue(start + 40);
          await send({ content: "ready" });
        }
        if (event.type === "text_delta") {
          visible.push(event.delta);
        }
        if ((event.type === "start" && !text) || event.type === "text_delta") {
          clock.mockReturnValue(start + 60);
          await send(initial);
        }
        if (event.type === "toolcall_end") {
          accepted.push(event.toolCall);
        }
        if (event.type !== "toolcall_delta") {
          continue;
        }
        previews.push(event.delta);
        if (previews.length !== (pair ? 2 : 1)) {
          continue;
        }
        clock.mockReturnValue(start + 90);
        if (outcome === "disconnect") {
          await writer.abort(new Error("socket lost"));
          continue;
        }
        if (api === "mistral") {
          await send({
            tool_calls: [
              call(
                outcome === "ambiguous" ? "lookup" : "other",
                '"end"}',
                outcome === "ambiguous" ? undefined : "example01",
              ),
            ],
          });
        } else {
          const overflow = "x".repeat(300_000);
          const opening = "<|DSML|tool_calls>";
          await send(
            outcome === "argument cap"
              ? makeCompletionsToolDelta("example01", "lookup", overflow)
              : {
                  content:
                    outcome === "recovery cap"
                      ? opening + overflow
                      : outcome === "nested recovery"
                        ? opening + opening
                        : overflow,
                },
          );
        }
        await writer.close().catch(() => undefined);
      }
      const reply = await stream.result();
      expect(reply.stopReason, reply.errorMessage).toBe("error");
      expect(reply.errorMessage).toContain(error);
      expect(previews).toEqual(pair ? [prefix, prefix] : [prefix]);
      expect(accepted).toEqual([]);
      expect(visible).toEqual(text ? ["ready"] : []);
      expect(reply.content).toMatchObject(text ? [{ type: "text", text: "ready" }] : []);
      expect(await exportedTiming()).toEqual({
        first: text ? 40 : undefined,
        bound: !text && outcome === "disconnect" ? 60 : undefined,
        generation: undefined,
      });
    } finally {
      configureAiTransportHost(host);
    }
  },
);

type ParserAppend = readonly [ms: number, text: string, read?: boolean];
type ParserRelease = readonly [
  mode: string,
  rules: TextRules,
  finalArguments: string,
  immediateTiming: Timing,
  options?: {
    inner?: TextRules;
    input?: TextRules;
    before?: ParserAppend[];
    after?: ParserAppend[];
    buffered?: number;
    immediate?: string[];
    queuedTiming?: Timing;
  },
];
function parserReleases(prefix: string, suffix: string, proveProjection: boolean): ParserRelease[] {
  const raw = prefix + suffix,
    tag = prefix + "tag>";
  const retained = [drop(prefix)],
    rewritten = [replace(suffix, "tag>")];
  const depended = replace(/^<[^>]+>(?=!)/u, "X");
  const live70 = liveTiming(70, 30),
    live90 = liveTiming(90, 10),
    held70 = boundedTiming(70),
    held90 = boundedTiming(90);
  const changed = suffix.slice(0, 1) + "changed>";
  const lookahead = new RegExp(suffix + "(?=!)", "u");
  const releaseControls: ParserRelease[] = [
    ["keep", [drop("absent")], raw, held70],
    ["delete", retained, suffix, live70],
    ["delete both", [...retained, drop(suffix)], "", live90],
    ["replay", retained, suffix, held70, { buffered: 2 }],
  ];
  if (!proveProjection) {
    return releaseControls;
  }
  return [
    ...releaseControls,
    [
      "previous",
      [...retained, drop("DRAFT")],
      suffix,
      live70,
      { before: [[20, "DRAFT", true]], immediate: ["", suffix] },
    ],
    [
      "two splits",
      [...retained, drop("<"), drop("draft>")],
      suffix,
      live70,
      {
        before: [
          [20, "<"],
          [30, "draft>", true],
        ],
        immediate: ["", suffix],
      },
    ],
    ["replace", [replace(raw, "X")], "X", held70],
    ["regex replace", [replace(/^<[^>]+>/u, "X")], "X", held70],
    ["dependent", [depended], "X", held70, { immediate: [raw], queuedTiming: held90 }],
    ["erase release", [drop(/^<[^>]+>$/u)], raw, live90, { immediate: [""], queuedTiming: held90 }],
    ["stacked replace", [replace(tag, "X")], "X", held70, { inner: rewritten }],
    [
      "stacked input replace",
      [replace(tag, "X")],
      "X",
      held70,
      { inner: rewritten, input: [replace("before", "after")] },
    ],
    ["stacked empty", [replace(/^$/u, "empty")], "", live90, { inner: [drop(raw)] }],
    ["stacked delete", retained, "tag>", live70, { inner: rewritten }],
    ["stacked delete both", [...retained, drop("tag>")], "", live90, { inner: rewritten }],
    [
      "stacked longer queue",
      [...retained, drop("tag>")],
      "ok",
      liveTiming(80, 20),
      { inner: rewritten, after: [[80, "ok", true]], immediate: ["", "ok"] },
    ],
    [
      "stacked dependent",
      [depended],
      "X",
      held70,
      { inner: rewritten, immediate: [tag], queuedTiming: held90 },
    ],
    [
      "stacked inner lookahead",
      retained,
      "Z>",
      live70,
      { inner: [replace(lookahead, "Z>")], immediate: [suffix], queuedTiming: held90 },
    ],
    [
      "stacked inner retained",
      retained,
      changed,
      live70,
      { inner: [replace(lookahead, changed)], immediate: [suffix] },
    ],
  ];
}
it.each(
  [
    { parser: "reasoning", prefix: "<", suffix: "this>", model: makeCompletionsModel() },
    { parser: "reasoning long", prefix: "<thi", suffix: "s>", model: makeCompletionsModel() },
    {
      parser: "gemma",
      prefix: "<|tool_",
      suffix: "box>",
      model: makeCompletionsModel({ id: "gemma-4" }),
    },
    {
      parser: "deepseek",
      prefix: "<|DS",
      suffix: "MLsentence>",
      model: createDeepSeekCompletionsModel(),
    },
  ].flatMap(({ parser, prefix, suffix, model }) =>
    ["immediate", "queued"].flatMap((schedule) =>
      parserReleases(prefix, suffix, parser === "reasoning").map(
        ([mode, rules, final, timing, options]) => ({
          parser,
          prefix,
          suffix,
          model,
          schedule,
          mode,
          rules,
          final,
          timing,
          options,
        }),
      ),
    ),
  ),
)(
  "parser-held prefix: $parser / $schedule / $mode",
  async ({ model, prefix, suffix, schedule, rules, final, timing, options }) => {
    const {
      inner,
      input,
      before = [],
      after = [],
      buffered = 0,
      immediate = [final],
      queuedTiming = timing,
    } = options ?? {};

    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const produce: StreamFn = () => source;
    const pipeline = inner
      ? wrapStreamFnTextTransforms({
          streamFn: produce,
          ...(input ? { input } : {}),
          output: inner,
        })
      : produce;
    const stream = await observeStream(
      wrapStreamFnTextTransforms({ streamFn: pipeline, output: rules }),
      model,
      "held",
    );
    const { read, received } = textDeltaReader(stream);
    const appends: ParserAppend[] = [
      ...before,
      [40, prefix],
      [70, suffix, true],
      ...after,
      [90, "!"],
    ];
    async function* wire() {
      for (const [ms, content, step] of appends) {
        clock.mockReturnValue(start + ms);
        yield makeCompletionsChunk({ content });
        if (step && schedule === "immediate") {
          expect(await read()).toBe(true);
        }
      }
      clock.mockReturnValue(start + 100);
      yield makeCompletionsChunk({}, "stop");
    }
    const output = createAssistantOutput(model);
    const terminalAt = await processCompletionsStream(wire(), output, model, source, {
      mode: "managed",
      bufferedChunkCount: buffered,
    });
    finalizeTransportStream({ stream: source, output, terminalAt });
    while (await read()) {}
    expect(received).toEqual(schedule === "queued" ? [final + "!"] : [...immediate, "!"]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: final + "!" }]);
    expect(await exportedTiming()).toEqual(schedule === "queued" ? queuedTiming : timing);
  },
);

it("keeps managed Completions delivery independent of interleaved timing interest", async () => {
  const model = makeCompletionsModel();
  const clock = producerClock();
  async function* feed(traced: boolean) {
    for (const [ms, content] of [
      [20, "header"],
      [60, "answer"],
      [100, ""],
    ] as const) {
      if (traced) {
        clock.mockReturnValue(start + ms);
      }
      yield content ? makeCompletionsChunk({ content }) : makeCompletionsChunk({}, "stop");
    }
  }
  const run = async (traced: boolean, mixed: boolean) => {
    setDiagnosticsEnabledForProcess(traced);
    const base: StreamFn = async (_model, _context, options) => {
      const source = createAssistantMessageEventStream();
      const output = createAssistantOutput(model);
      const terminalAt = await processCompletionsStream(feed(traced), output, model, source, {
        mode: "managed",
        bufferedChunkCount: mixed ? 1 : 0,
        trackTextAppends: providerRequestObservation.tracksTextAppends(options),
      });
      finalizeTransportStream({ stream: source, output, terminalAt });
      return source;
    };
    return observeStream(
      mixed
        ? wrapStreamFnTextTransforms({ streamFn: base, output: [{ from: "header", to: "" }] })
        : base,
      model,
      traced ? "timed" : mixed ? "mixed" : "off",
    );
  };
  const streams = await Promise.all([run(false, false), run(false, true), run(true, false)]);
  for (const [i, stream] of streams.entries()) {
    const expected = i === 1 ? "answer" : "headeranswer";
    const received = [];
    for await (const event of stream) {
      if (event.type === "text_delta") {
        received.push([event.delta, Boolean(event.buffered)]);
        if (i !== 1) {
          expect(getAssistantEventTimes(event)?.first).toBe(i === 2 ? start + 20 : undefined);
        }
      }
    }
    expect(received).toEqual([[expected, false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
  }
  const off = { first: undefined, generation: undefined, bound: undefined };
  expect(await exportedTimings()).toStrictEqual([off, off, liveTiming(20, 80)]);
});

it.each(
  [
    "direct",
    "omitted",
    "disabled",
    "endpoint",
    "traced",
    "traced omitted",
    "traced stable omitted",
    "delivery only",
  ].flatMap((mode) =>
    (mode === "traced stable omitted" ? [true] : [false, true]).map((stacked) => ({
      mode,
      stacked,
    })),
  ),
)("queued Completions transformation work: $mode / stacked=$stacked", async ({ mode, stacked }) => {
  const clock = producerClock();
  const model = makeCompletionsModel();
  const source = createAssistantMessageEventStream();
  const output = createAssistantOutput(model);
  if (mode === "disabled" || mode === "endpoint") {
    setDiagnosticsEnabledForProcess(false);
  }
  async function* wire() {
    clock.mockReturnValue(start + 40);
    yield makeCompletionsChunk({ content: "queued-prefix:" });
    clock.mockReturnValue(start + 70);
    yield makeCompletionsChunk({ content: "answer" });
    if (mode.startsWith("traced ")) {
      clock.mockReturnValue(start + 90);
      yield makeCompletionsChunk({ content: "!" });
    }
    clock.mockReturnValue(start + 100);
    yield makeCompletionsChunk({}, "stop");
  }
  const produce: StreamFn = async (_model, _context, options) => {
    if (mode === "endpoint") {
      expect(providerRequestObservation.get(options)?.onEndpoint).toBeTypeOf("function");
    }
    const terminalAt = await processCompletionsStream(wire(), output, model, source, {
      mode: "managed",
      bufferedChunkCount: mode === "delivery only" ? 1 : 0,
      ...(mode.endsWith("omitted")
        ? {}
        : { trackTextAppends: providerRequestObservation.tracksTextAppends(options) }),
    });
    finalizeTransportStream({ stream: source, output, terminalAt });
    return source;
  };
  const from = /^queued-prefix:/u;
  const transform = wrapStreamFnTextTransforms({ streamFn: produce, output: [{ from, to: "" }] });
  const wrapped = stacked
    ? wrapStreamFnTextTransforms({
        streamFn: transform,
        output: [
          { from: mode === "traced stable omitted" ? /^answer/u : /^answer$/u, to: "ready" },
        ],
      })
    : transform;
  const invoke =
    mode === "direct" || mode === "omitted" || mode === "delivery only"
      ? wrapped
      : wrapStreamFnWithDiagnosticModelCallEvents(wrapped, {
          runId: "rewrite",
          config:
            mode === "endpoint"
              ? {
                  diagnostics: {
                    enabled: true,
                    otel: { enabled: true, captureModelServerAddress: true },
                  },
                }
              : undefined,
          provider: model.provider,
          model: model.id,
          api: model.api,
          trace: createDiagnosticTraceContext(),
          nextCallId: () => "rewrite",
        });
  const stream = await invoke(model, { messages: [] });
  const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
  const received = [];
  let count = 0;
  try {
    for await (const event of stream) {
      if (event.type === "text_delta") {
        received.push(event.delta);
      }
    }
    count = scans.mock.contexts.filter(
      (pattern) => pattern instanceof RegExp && pattern.source === from.source,
    ).length;
  } finally {
    scans.mockRestore();
  }
  const expected =
    mode === "traced stable omitted"
      ? "ready!"
      : mode === "traced omitted"
        ? "answer!"
        : stacked
          ? "ready"
          : "answer";
  expect(received).toEqual([expected]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
  if (mode.startsWith("traced")) {
    expect(await exportedTiming()).toEqual(
      mode === "traced omitted" && stacked ? boundedTiming(90) : liveTiming(70, 30),
    );
    expect(count).toBeGreaterThan(0);
  } else {
    await exportedTiming(true);
    expect(count).toBe(mode === "delivery only" ? 1 : 0);
  }
});

it.each(
  caseProduct({
    tracked: [false, true],
    suffix: [false, true],
    header: ["none", "pending", "removed"],
  }),
)(
  "forwarded rewrite keeps delivery independent of timing: tracked=$tracked suffix=$suffix header=$header",
  async ({ tracked, suffix, header }) => {
    const { clock, model, source, queue } = transferQueues();
    const downstream = await observeStream(
      header === "removed"
        ? wrapStreamFnTextTransforms({
            streamFn: () => queue,
            output: [{ from: "header", to: "" }],
          })
        : () => queue,
      model,
      "forward",
    );
    if (header !== "none") {
      clock.mockReturnValue(start + 10);
      const prefix = textDelta("header");
      if (header === "pending") {
        recordAssistantEventSnapshot(prefix, undefined, true, "text", 0);
      }
      queue.push(prefix);
    }
    const unobserved = await wrapStreamFnTextTransforms({
      streamFn: () => source,
      output: [suffix ? { from: /fix$/u, to: "view" } : { from: /^pre(?!fix)/u, to: "" }],
    })(model, { messages: [] });
    for (const [ms, delta] of [
      [20, "pre"],
      [40, "fix"],
    ] as const) {
      clock.mockReturnValue(start + ms);
      source.push(textDelta(delta), tracked ? { trackTextAppends: true } : undefined);
    }
    const event = await nextTextDelta(unobserved, "missing queued rewrite");
    const expected = suffix ? "preview" : "prefix";
    expect(event.delta).toBe(expected);
    if (!tracked || suffix) {
      expect(event).not.toHaveProperty("buffered");
    }
    queue.push(event);
    clock.mockReturnValue(start + 100);
    finishText(queue, model, (header === "none" ? "" : "header") + expected);
    const received = [];
    for await (const chunk of downstream) {
      if (chunk.type === "text_delta") {
        received.push(chunk.delta);
        if (header === "removed" && (!tracked || suffix)) {
          expect(chunk).not.toHaveProperty("buffered");
        }
      }
    }
    const visible = header === "pending" ? "header" + expected : expected;
    expect(received).toEqual([visible]);
    expect((await downstream.result()).content).toMatchObject([{ type: "text", text: visible }]);
    expect(await exportedTiming()).toEqual(suffix ? liveTiming(20, 80) : boundedTiming(40));
  },
);

function finishText(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  model: Parameters<typeof createAssistantOutput>[0],
  text: string,
  elapsed = 100,
) {
  const output = createAssistantOutput(model);
  output.content = [{ type: "text", text }];
  finalizeTransportStream({ stream, output, terminalAt: start + elapsed });
}

async function collectTextDelivery(stream: AsyncIterable<AssistantMessageEvent>) {
  const delivered: [string, boolean][] = [];
  for await (const event of stream) {
    if (event.type === "text_delta") {
      delivered.push([event.delta, Boolean(event.buffered)]);
    }
  }
  return delivered;
}

type TextFrame = readonly [
  elapsed: number,
  delta: string,
  buffered?: boolean,
  timing?: Parameters<ReturnType<typeof createAssistantMessageEventStream>["push"]>[1],
];

type TextRules = NonNullable<Parameters<typeof wrapStreamFnTextTransforms>[0]["output"]>;
type TextQueue = ReturnType<typeof createAssistantMessageEventStream>;
function transferQueues() {
  return {
    clock: producerClock(),
    model: makeCompletionsModel(),
    source: createAssistantMessageEventStream(),
    queue: createAssistantMessageEventStream(),
  };
}
type ProducerClock = ReturnType<typeof producerClock>;
type Timing = ReturnType<typeof liveTiming> | ReturnType<typeof boundedTiming>;

const trackedText = { trackTextAppends: true } as const;
function appendFrames(queue: TextQueue, clock: ProducerClock, frames: readonly TextFrame[]) {
  for (const [ms, delta, held, stamp] of frames) {
    clock.mockReturnValue(start + ms);
    queue.push({ ...textDelta(delta), ...(held ? { buffered: true } : {}) }, stamp);
  }
}

function textPipeline(queue: TextQueue, layers: readonly TextRules[]): StreamFn {
  return layers.reduce<StreamFn>(
    (streamFn, output) => wrapStreamFnTextTransforms({ streamFn, output }),
    () => queue,
  );
}

async function forwardText(
  source: TextQueue,
  queue: TextQueue,
  model: ReturnType<typeof makeCompletionsModel>,
  rules?: TextRules,
  replay = false,
) {
  const stream = rules ? await textPipeline(source, [rules])(model, { messages: [] }) : source;
  const next = await nextTextDelta(stream, "missing source text");
  queue.push(replay ? copyTextDelta(next, true) : next);
  return next;
}

type TextOutcome = {
  expected: string;
  buffered?: boolean;
  timing: Timing;
  final?: string | null;
  stopReason?: "stop" | "error";
};
async function checkTextOutcome(
  stream: Awaited<ReturnType<StreamFn>>,
  { expected, buffered, final = expected, timing, stopReason }: TextOutcome,
  traced = true,
) {
  const delivered = await collectTextDelivery(stream);
  if (buffered === undefined) {
    expect(delivered.map(([delta]) => delta)).toEqual([expected]);
  } else {
    expect(delivered).toEqual([[expected, buffered]]);
  }
  const result = await stream.result();
  if (stopReason) {
    expect(result.stopReason).toBe(stopReason);
  }
  if (final === null) {
    expect(result.content).toEqual([]);
  } else {
    expect(result.content).toMatchObject([{ type: "text", text: final }]);
  }
  if (traced) {
    expect(await exportedTiming()).toEqual(timing);
  } else {
    await exportedTiming(true);
  }
}

type TextRun = TextOutcome & {
  raw: string | null;
  layers?: readonly TextRules[];
  end?: number;
  traced?: boolean;
};
async function runTextQueue(
  { raw, layers = [], end = 100, traced = true, ...outcome }: TextRun,
  produce: (
    queue: TextQueue,
    clock: ProducerClock,
    model: ReturnType<typeof makeCompletionsModel>,
  ) => void | Promise<void>,
) {
  const clock = producerClock();
  const model = makeCompletionsModel();
  const queue = createAssistantMessageEventStream();
  const pipeline = textPipeline(queue, layers);
  const stream = traced
    ? await observeStream(pipeline, model, "queued-text")
    : await pipeline(model, { messages: [] });
  await produce(queue, clock, model);
  clock.mockReturnValue(start + end);
  const output = createAssistantOutput(model);
  output.content = raw === null ? [] : [{ type: "text", text: raw }];
  finalizeTransportStream({ stream: queue, output, terminalAt: start + end });
  await checkTextOutcome(stream, outcome, traced);
}

function checkQueuedText({
  frames,
  raw = frames.map(([, delta]) => delta).join(""),
  ...run
}: Omit<TextRun, "raw"> & { raw?: string | null; frames: readonly TextFrame[] }) {
  return runTextQueue({ ...run, raw }, (queue, clock) => appendFrames(queue, clock, frames));
}

it.each(caseProduct({ buffered: [true, false], traced: [true, false], count: [1, 3] }))(
  "mixed delivery after prefix removal: buffered=$buffered traced=$traced count=$count",
  async ({ buffered, traced, count }) => {
    await checkQueuedText({
      layers: [[drop(/^pre/u)]],
      frames: [
        [20, "pre", !buffered],
        ...Array.from({ length: count }, (_, i): TextFrame => [40 + i * 10, "answer", buffered]),
      ],
      expected: "answer".repeat(count),
      buffered,
      traced,
      timing: buffered ? boundedTiming(40) : liveTiming(40, 60),
    });
  },
);

it.each(
  caseProduct({
    tracked: [false, true],
    rewrite: ["lookahead", "discarded snapshot", "retained snapshot", "capture", "named capture"],
  }),
)("surviving queued origin: $rewrite tracked=$tracked", async ({ tracked, rewrite }) => {
  const capture = rewrite.endsWith("capture");
  const lookahead = rewrite === "lookahead";
  const retained = rewrite === "retained snapshot";
  const chunks = lookahead
    ? ["pre", "fix"]
    : capture
      ? ["<meta></meta>", "answer", "!"]
      : ["header", "answer"];
  await checkQueuedText({
    layers: [
      [
        lookahead
          ? drop(/^pre(?!fix)/u)
          : capture
            ? rewrite === "named capture"
              ? replace(/<meta>(?<body>.*?)<[/]meta>/u, "$<body>")
              : replace(/<meta>(.*?)<[/]meta>/u, "$1")
            : drop(/^header/u),
      ],
    ],
    frames: chunks.map((delta, index): TextFrame => {
      const stamp =
        retained && index === 1
          ? start + 35
          : rewrite === "discarded snapshot" && index === 0
            ? start + 20
            : undefined;
      return [
        20 + index * 20,
        delta,
        !lookahead && (capture ? index === 2 : index === 0),
        tracked
          ? { trackTextAppends: true, snapshotAt: stamp }
          : stamp
            ? { snapshotAt: stamp }
            : undefined,
      ];
    }),
    expected: lookahead ? "prefix" : capture ? "answer!" : "answer",
    buffered: false,
    timing: lookahead || retained ? boundedTiming(retained ? 35 : 40) : liveTiming(40, 60),
  });
});

it.each([
  "blank end",
  "blank only",
  "pending exact",
  "pending trimmed",
  "unstamped live",
  "unstamped replay",
])("first settled output after non-output ranges: %s", async (mode) => {
  const clock = producerClock();
  const model = makeCompletionsModel();
  const queue = createAssistantMessageEventStream();
  const blank = mode.startsWith("blank");
  const pending = mode.startsWith("pending");
  const buffered = mode === "unstamped replay";
  const answer = mode === "blank only" ? "" : "answer";
  const text = (blank || pending ? "  " : " \n") + answer;
  const stream = await observeStream(
    blank ? textPipeline(queue, [[replace("header", "  ")]]) : () => queue,
    model,
    "settled",
  );

  clock.mockReturnValue(start + 20);
  if (blank) {
    queue.push(
      {
        type: "text_end",
        contentIndex: 0,
        content: "header",
        partial: createAssistantOutput(model),
      },
      { snapshotAt: start + 10 },
    );
    clock.mockReturnValue(start + 60);
    if (answer) {
      queue.push({ ...textDelta(answer), contentIndex: 1 });
    }
  } else if (pending) {
    const draft = textDelta("draft");
    recordAssistantEventSnapshot(draft, undefined, true, "text", 0);
    queue.push(draft);
    appendFrames(queue, clock, [
      [
        60,
        text,
        true,
        {
          trackTextAppends: {
            held: 2,
            length: text.length,
            trimmedSuffix: mode === "pending trimmed",
          },
        },
      ],
    ]);
  } else {
    const source = createAssistantMessageEventStream();
    setStreamTimingInterest(source, false);
    const append = (value: string, held: boolean) =>
      source.push({ ...textDelta(value), ...(held ? { buffered: true as const } : {}) });
    clock.mockReturnValue(start + 10);
    append(" ", !buffered);
    clock.mockReturnValue(start + 20);
    append("\n", buffered);
    clock.mockReturnValue(start + 60);
    append(answer, buffered);
    const first = await nextTextDelta(source, "missing merged answer");
    expect(Boolean(first.buffered)).toBe(buffered);
    queue.push(first);
  }
  clock.mockReturnValue(start + 100);
  finishText(queue, model, blank ? "header" + answer : text);
  const delivered = [];
  for await (const event of stream) {
    if (event.type === "text_delta") {
      delivered.push(event.delta);
    }
    if (event.type === "text_end") {
      delivered.push(event.content);
    }
  }
  expect(delivered.join("")).toBe((pending ? "draft" : "") + text);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text }]);
  const live = mode === "pending exact" || mode === "blank end";
  expect(await exportedTiming()).toEqual({
    first: live ? 60 : undefined,
    bound: !live && answer ? 60 : undefined,
    generation: live ? 40 : undefined,
  });
});

it.each([false, true])(
  "passive whitespace becomes visible across appends: split=%s",
  async (split) => {
    await runTextQueue(
      {
        raw: "<br>",
        expected: "<br>",
        buffered: false,
        timing: split ? boundedTiming(40) : liveTiming(10, 90),
      },
      async (queue, clock, model) => {
        const source = createAssistantMessageEventStream();
        const inner = await textPipeline(source, [[replace("\n\n", "<br>")]])(model, {
          messages: [],
        });
        appendFrames(
          source,
          clock,
          split
            ? [
                [10, "\n"],
                [40, "\n"],
              ]
            : [[10, "\n\n"]],
        );
        queue.push(await nextTextDelta(inner, "missing replacement"));
      },
    );
  },
);

it.each([
  "blank snapshot",
  "visible snapshot",
  "removed suffix",
  "retained suffix",
  "split suffix",
  "snapshot rewrite",
  "compact rewrite",
  "passive rewrite",
  "empty prefix",
])("visible ranges after queue transfer: %s", async (mode) => {
  const { clock, model, source, queue } = transferQueues();
  const replay = mode.endsWith("snapshot");
  const trimmed = mode.endsWith("suffix");
  const split = mode === "split suffix";
  const projected = mode === "snapshot rewrite";
  const retained = mode === "retained suffix" || split;
  const disabled = trimmed && !split;

  const inner = replay
    ? source
    : await textPipeline(source, [
        split
          ? [replace(/OK/u, "Okay")]
          : trimmed
            ? [drop(retained ? "unused" : "MARK")]
            : [replace("header", "  ")],
      ])(
        model,
        { messages: [] },
        mode === "passive rewrite"
          ? undefined
          : providerRequestObservation.attach({}, { observeOutputTiming: !disabled }),
      );
  if (disabled) {
    setStreamTimingInterest(source, false);
  }
  const stream = await observeText(model, "ranges", queue);
  clock.mockReturnValue(start + 20);
  if (replay) {
    queue.push(textDelta("  "));
    source.push(textDelta("answer"), { trackTextAppends: true });
    appendFrames(source, clock, [
      [
        60,
        mode === "visible snapshot" ? "!" : " ",
        false,
        {
          trackTextAppends: true,
          snapshotAt: start + 10,
        },
      ],
    ]);
  } else if (trimmed) {
    const release = split ? "   OK" : "  MARK";
    source.push(
      { ...textDelta(release), buffered: true },
      {
        trackTextAppends: {
          held: 2,
          length: release.length,
          trimmedSuffix: true,
          deliveryOnly: disabled,
        },
      },
    );
    appendFrames(source, clock, [[60, "answer"]]);
  } else {
    if (mode === "empty prefix") {
      source.push(textDelta(""));
    }
    source.push(textDelta("header"), projected ? { snapshotAt: start + 10 } : undefined);
    source.push(textDelta(projected ? "\n" : ""));
  }
  const next = await nextTextDelta(inner, "missing inner text");
  if (trimmed) {
    expect.soft(Boolean(next.buffered)).toBe(retained);
  }
  queue.push(copyTextDelta(next, replay));
  if (!replay && !trimmed) {
    appendFrames(queue, clock, [[60, "answer"]]);
  }
  const text =
    "  " +
    (split ? " Okay" : retained ? "MARK" : projected ? "\n" : "") +
    "answer" +
    (replay ? (mode === "visible snapshot" ? "!" : " ") : "");
  clock.mockReturnValue(start + 100);
  finishText(queue, model, text);
  expect.soft(await collectTextDelivery(stream)).toEqual([[text, replay || retained]]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text }]);
  if (!disabled) {
    expect(await exportedTiming()).toEqual(
      replay || split
        ? boundedTiming(split ? 20 : mode === "visible snapshot" ? 10 : 60)
        : liveTiming(60, 40),
    );
  }
});

it.each([false, true])(
  "held spaces released with an exact live suffix: pending read=%s",
  async (waiting) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const stream = await observeText(model, "release", source);
    const delivered = waiting ? collectTextDelivery(stream) : undefined;
    if (waiting) {
      await nextTurn();
    }
    appendFrames(source, clock, [
      [60, "  answer", true, { trackTextAppends: { held: 2, length: 8 }, snapshotAt: start + 20 }],
    ]);
    clock.mockReturnValue(start + 100);
    finishText(source, model, "  answer");
    expect.soft(await (delivered ?? collectTextDelivery(stream))).toEqual([["  answer", false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "  answer" }]);
    expect(await exportedTiming()).toEqual(liveTiming(60, 40));
  },
);

it.each(
  caseProduct({
    schedule: ["queued", "immediate", "rewritten", "snapshot", "empty first"],
    prefix: [false, true],
    answer: [false, true],
  }),
)(
  "visible text after whitespace: $schedule / replay prefix=$prefix answer=$answer",
  async ({ schedule, prefix, answer }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const rewritten = schedule === "rewritten";

    const stream = await observeStream(
      rewritten ? textPipeline(source, [[replace("header", "  ")]]) : () => source,
      model,
      "visible",
    );
    const iterator = stream[Symbol.asyncIterator]();
    const immediate = schedule === "immediate";
    if (schedule === "empty first") {
      source.push(textDelta(""));
    }
    const head = rewritten ? "header" : "  ";
    for (const [ms, delta, held] of [
      [20, head, prefix],
      [60, "answer", answer],
    ] as const) {
      clock.mockReturnValue(start + ms);
      source.push(
        { type: "text_delta", contentIndex: 0, delta, ...(held ? { buffered: true } : {}) },
        schedule === "snapshot" && ms === 20 ? { snapshotAt: start + 10 } : undefined,
      );
      if (schedule === "snapshot" && ms === 20) {
        appendFrames(source, clock, [[40, "\t"]]);
      }
      if (immediate && ms === 20) {
        expect((await iterator.next()).value).toMatchObject({ delta: head });
      }
    }
    const suffix = schedule === "snapshot" ? "\tanswer" : "answer";
    clock.mockReturnValue(start + 100);
    finishText(source, model, head + suffix);
    const next = await iterator.next();
    if (next.done || next.value.type !== "text_delta") {
      throw new Error("missing answer");
    }
    expect(next.value.delta).toBe(immediate ? "answer" : "  " + suffix);
    expect.soft(Boolean(next.value.buffered)).toBe(answer);
    while (!(await iterator.next()).done) {}
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "  " + suffix }]);
    expect(await exportedTiming()).toEqual(answer ? boundedTiming(60) : liveTiming(60, 40));
  },
);

const confirmedAt = (ms: number) => ({ snapshotAt: start + ms });
const pendingAt = (ms: number) => ({ snapshotAt: start + ms, provisional: true as const });
const oneRelease = { trackTextAppends: { held: 6, length: 12 }, ...confirmedAt(10) };
type VisibleOrigin = {
  name: string;
  frames: TextFrame[];
  remove: string;
  expected: string;
  buffered?: boolean;
  timing: Timing;
  later?: true;
};
const origins: VisibleOrigin[] = [
  {
    name: "confirmed head on live delivery",
    frames: [
      [20, "header", false, confirmedAt(10)],
      [60, "answer", false, pendingAt(50)],
    ],
    remove: "absent",
    expected: "headeranswer",
    buffered: false,
    timing: boundedTiming(10),
  },
  {
    name: "unconfirmed held head",
    frames: [
      [20, "header", true, pendingAt(10)],
      [60, "answer", false, confirmedAt(50)],
    ],
    remove: "absent",
    expected: "headeranswer",
    buffered: true,
    timing: boundedTiming(20),
  },
  {
    name: "unconfirmed live head",
    frames: [
      [20, "header", false, pendingAt(10)],
      [60, "answer", true, confirmedAt(50)],
    ],
    remove: "absent",
    expected: "headeranswer",
    buffered: false,
    timing: liveTiming(20, 80),
  },
  {
    name: "confirmed held suffix",
    frames: [
      [20, "header", false, pendingAt(10)],
      [60, "answer", true, confirmedAt(50)],
    ],
    remove: "header",
    expected: "answer",
    buffered: true,
    timing: boundedTiming(50),
  },
  {
    name: "confirmed live suffix",
    frames: [
      [20, "header", true, pendingAt(10)],
      [60, "answer", false, confirmedAt(50)],
    ],
    remove: "header",
    expected: "answer",
    buffered: false,
    timing: boundedTiming(50),
  },
  {
    name: "removed confirmed head",
    frames: [
      [20, "header", true, confirmedAt(10)],
      [60, "answer", false, pendingAt(50)],
    ],
    remove: "header",
    expected: "answer",
    buffered: false,
    timing: liveTiming(60, 40),
  },
  {
    name: "removed head leaves held provisional suffix",
    frames: [
      [20, "header", true, confirmedAt(10)],
      [60, "answer", true, pendingAt(50)],
    ],
    remove: "header",
    expected: "answer",
    buffered: true,
    timing: boundedTiming(60),
  },
  {
    name: "single release retains earlier snapshot",
    frames: [[60, "headeranswer", true, oneRelease]],
    remove: "absent",
    expected: "headeranswer",
    buffered: true,
    timing: boundedTiming(10),
  },
  {
    name: "single release with unconfirmed snapshot",
    frames: [[60, "headeranswer", true, { ...oneRelease, provisional: true }]],
    remove: "absent",
    expected: "headeranswer",
    buffered: true,
    timing: boundedTiming(60),
  },
  {
    name: "single release drops held origin",
    frames: [[60, "headeranswer", true, oneRelease]],
    remove: "header",
    expected: "answer",
    buffered: false,
    timing: liveTiming(60, 40),
  },
  {
    name: "all evidence removed",
    frames: [
      [20, "header", true, confirmedAt(10)],
      [60, "answer", false, pendingAt(50)],
    ],
    remove: "headeranswer",
    expected: "",
    timing: boundedTiming(undefined),
  },
  {
    name: "later read after all evidence removed",
    frames: [
      [20, "header", true, confirmedAt(10)],
      [60, "answer", false, pendingAt(50)],
    ],
    remove: "headeranswer",
    expected: "",
    later: true,
    timing: liveTiming(80, 20),
  },
];
it.each(origins.flatMap((row) => [true, false].map((tracked) => ({ row, tracked }))))(
  "queued origin selection: $row.name / additional tracking=$tracked",
  async ({ row, tracked }) => {
    const { clock, model, source } = transferQueues();
    const stream = await observeText(model, "origin", source, [drop(row.remove)]);
    for (const [ms, delta, buffered, stamp] of row.frames) {
      const timing =
        tracked && typeof stamp === "object" && !("trackTextAppends" in stamp)
          ? { ...stamp, trackTextAppends: true as const }
          : stamp;
      appendFrames(source, clock, [[ms, delta, buffered, timing]]);
    }
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toMatchObject({ type: "text_delta", delta: row.expected });
    if (first.done || first.value.type !== "text_delta") {
      throw new Error("missing projected text");
    }
    if (row.buffered !== undefined) {
      expect(Boolean(first.value.buffered)).toBe(row.buffered);
    }
    if (row.later) {
      appendFrames(source, clock, [[80, "later"]]);
      expect((await iterator.next()).value).toMatchObject({ type: "text_delta", delta: "later" });
    }
    clock.mockReturnValue(start + 100);
    finishText(source, model, row.later ? "headeranswerlater" : "headeranswer");
    while (!(await iterator.next()).done) {}
    expect((await stream.result()).content).toMatchObject([
      { type: "text", text: row.expected + (row.later ? "later" : "") },
    ]);
    expect(await exportedTiming()).toEqual(row.timing);
  },
);

it("retained queue evidence after transfer: pending", async () => {
  await runTextQueue(
    {
      layers: [[drop("header")]],
      raw: null,
      expected: "answer",
      buffered: false,
      final: null,
      timing: boundedTiming(undefined),
    },
    (source, clock) => {
      for (const [ms, delta] of [
        [20, "header"],
        [40, "answer"],
      ] as const) {
        clock.mockReturnValue(start + ms);
        const event = textDelta(delta);
        recordAssistantEventSnapshot(event, undefined, true, "text", 0);
        source.push(event);
      }
    },
  );
});
it("retained queue evidence after transfer: mixed forward", async () => {
  await runTextQueue(
    { raw: "prefix", expected: "prefix", buffered: false, timing: boundedTiming(40) },
    async (queue, clock, model) => {
      const source = createAssistantMessageEventStream();
      appendFrames(source, clock, [
        [20, "pre"],
        [40, "fix", true],
      ]);
      const transformed = await textPipeline(source, [[drop(/^pre$/u)]])(model, { messages: [] });
      queue.push(copyTextDelta(await nextTextDelta(transformed, "missing prefix"), false));
    },
  );
});
it.each([
  [
    "replay tracked",
    [
      [20, "header", false, { trackTextAppends: true }],
      [40, "answer", false, { trackTextAppends: true, snapshotAt: start + 35 }],
    ],
    35,
  ],
  [
    "replay mixed",
    [
      [20, "header", true],
      [40, "answer", false, { snapshotAt: start + 35 }],
    ],
    35,
  ],
  [
    "replay pending",
    [
      [20, "header", false, { trackTextAppends: true, provisional: true }],
      [40, "answer", false, { trackTextAppends: true, snapshotAt: start + 35, provisional: true }],
    ],
    40,
  ],
  [
    "replay confirmed",
    [
      [20, "header", false, { trackTextAppends: true, snapshotAt: start + 15, provisional: true }],
      [40, "answer", false, { trackTextAppends: true, snapshotAt: start + 35 }],
    ],
    35,
  ],
] satisfies Array<[string, TextFrame[], number]>)(
  "retained queue evidence after transfer: %s",
  async (_name, frames, bound) => {
    await runTextQueue(
      {
        raw: "headeranswer",
        expected: "headeranswer",
        buffered: true,
        timing: boundedTiming(bound),
      },
      async (queue, clock, model) => {
        const source = createAssistantMessageEventStream();
        appendFrames(source, clock, frames);
        await forwardText(source, queue, model, undefined, true);
      },
    );
  },
);
it.each([
  ["replay pending prefix", undefined, "headeranswer", 15],
  ["replay removed prefix", [drop("header")], "answer", 40],
] satisfies Array<[string, TextRules | undefined, string, number]>)(
  "retained queue evidence after transfer: %s",
  async (_name, rules, expected, bound) => {
    const { source, queue, model, clock } = transferQueues();
    const stream = await observeText(model, "transfer", queue, rules);
    clock.mockReturnValue(start + 20);
    const header = textDelta("header");
    recordAssistantEventSnapshot(header, start + 15, false, "text", 0, true);
    source.push(header, trackedText);
    appendFrames(source, clock, [[40, "answer", false, trackedText]]);
    await forwardText(source, queue, model, undefined, true);
    clock.mockReturnValue(start + 100);
    const result = createAssistantOutput(model);
    result.content = [{ type: "text", text: "headeranswer" }];
    failTransportStream({ stream: queue, output: result, error: new Error("interrupted") });
    await checkTextOutcome(stream, { expected, buffered: true, timing: boundedTiming(bound) });
  },
);

type ReplayRoute = {
  route: string;
  chunks: readonly string[];
  before?: TextRules;
  after?: TextRules;
  expected: string;
  bounds: readonly [number, number, number];
  append?: string;
};
const headerParts = ["header", "tag", "answer"];
const prefixParts = ["pre", "f", "ix"];
const stripHeader = [drop(/^headertag/u)];
const checkPrefix = [drop(/^pre$/u)];
const routes: ReplayRoute[] = [
  { route: "intact", chunks: headerParts, expected: "headertaganswer", bounds: [15, 35, 55] },
  {
    route: "remove before copy",
    chunks: headerParts,
    before: stripHeader,
    expected: "answer",
    bounds: [60, 60, 55],
  },
  {
    route: "remove after copy",
    chunks: headerParts,
    after: stripHeader,
    expected: "answer",
    bounds: [60, 60, 55],
  },
  {
    route: "unobserved prefix proof",
    chunks: prefixParts,
    before: [drop(/^pref?$/u)],
    expected: "prefix",
    bounds: [60, 60, 55],
  },
  {
    route: "replayed prefix proof",
    chunks: prefixParts,
    after: checkPrefix,
    expected: "prefix",
    bounds: [60, 35, 55],
  },
  {
    route: "fresh arrival after copy",
    chunks: prefixParts,
    after: checkPrefix,
    append: "!",
    expected: "prefix!",
    bounds: [60, 35, 55],
  },
];
it.each(caseProduct({ path: routes, tracked: [false, true], stampIndex: [0, 1, 2] as const }))(
  "replay owns only retained snapshots: $path.route / stamp=$stampIndex / tracked=$tracked",
  async ({ path, tracked, stampIndex }) => {
    await runTextQueue(
      {
        layers: path.after && [path.after],
        raw: path.expected,
        stopReason: "stop",
        expected: path.expected,
        buffered: true,
        timing: boundedTiming(path.bounds[stampIndex]),
      },
      async (queue, clock, model) => {
        const source = createAssistantMessageEventStream();
        for (const [i, delta] of path.chunks.entries()) {
          const ms = 20 * (i + 1);
          clock.mockReturnValue(start + ms);
          const event = textDelta(delta);
          recordAssistantEventSnapshot(
            event,
            i === stampIndex ? start + ms - 5 : undefined,
            false,
            undefined,
            undefined,
            tracked,
          );
          source.push(event);
        }
        await forwardText(source, queue, model, path.before, true);
        if (path.append) {
          appendFrames(queue, clock, [[80, path.append]]);
        }
      },
    );
  },
);

it.each(
  [
    { rule: drop(/^headertag/u), expected: "answer", bound: 60 },
    { rule: replace(/answer$/u, "shown"), expected: "headertagshown", bound: 20 },
  ].flatMap((row) => [false, true].map((tracked) => ({ row, tracked }))),
)(
  "unconfirmed forwarded text on interrupted stream: $row.expected / tracked=$tracked",
  async ({ row: { rule, expected, bound }, tracked }) => {
    const { source, queue, model, clock } = transferQueues();
    const stream = await observeText(model, "pending", queue);
    for (const [i, delta] of headerParts.entries()) {
      clock.mockReturnValue(start + 20 * (i + 1));
      const event = textDelta(delta);
      recordAssistantEventSnapshot(event, undefined, true, "text", undefined, tracked);
      source.push(event);
    }
    const inner = await textPipeline(source, [[rule]])(model, { messages: [] });
    queue.push(copyTextDelta(await nextTextDelta(inner, "missing pending rewrite"), false));
    clock.mockReturnValue(start + 100);
    const output = createAssistantOutput(model);
    output.content = [{ type: "text", text: expected }];
    failTransportStream({ stream: queue, output, error: new Error("interrupted") });
    await checkTextOutcome(stream, { expected, buffered: false, timing: boundedTiming(bound) });
    expect((await stream.result()).stopReason).toBe("error");
  },
);

it.each(
  caseProduct({
    pending: [true, false],
    replay: [true, false],
    fresh: [true, false],
    rewrite: ["keep", "remove head", "remove answer", "remove both"],
  }),
)(
  "queue transfer ownership: pending=$pending replay=$replay fresh=$fresh $rewrite",
  async ({ pending, replay, fresh, rewrite }) => {
    const { clock, model, source, queue } = transferQueues();
    const removeHead = rewrite === "remove head" || rewrite === "remove both";
    const removeAnswer = rewrite === "remove answer" || rewrite === "remove both";
    const transform = (input: typeof source) =>
      wrapStreamFnTextTransforms({
        streamFn: () => input,
        output: [drop(removeHead ? "header" : "unused"), drop(removeAnswer ? "answer" : "absent")],
      });
    const stream = await observeStream(replay ? transform(queue) : () => queue, model, "transfer");

    clock.mockReturnValue(start + 20);
    const head = textDelta("header");
    if (pending) {
      recordAssistantEventSnapshot(head, undefined, true, "text", 0);
    }
    source.push(head);
    appendFrames(source, clock, [
      [
        40,
        "answer",
        false,
        replay ? { trackTextAppends: true, snapshotAt: start + 35 } : undefined,
      ],
    ]);
    const inner = replay ? source : await transform(source)(model, { messages: [] });
    const chunk = await nextTextDelta(inner, "missing source");
    queue.push(copyTextDelta(chunk, replay));
    if (fresh) {
      appendFrames(queue, clock, [[80, "!"]]);
    }
    const expected =
      (removeHead ? "" : "header") + (removeAnswer ? "" : "answer") + (fresh ? "!" : "");
    const message = createAssistantOutput(model);
    const settled =
      (!pending && !removeHead ? "header" : "") +
      (removeAnswer ? "" : "answer") +
      (fresh ? "!" : "");
    message.content = settled ? [{ type: "text", text: settled }] : [];
    clock.mockReturnValue(start + 100);
    finalizeTransportStream({ stream: queue, output: message, terminalAt: start + 100 });
    const delivered = await collectText(stream, "text_delta");
    expect(delivered).toEqual([expected]);
    expect((await stream.result()).content).toMatchObject(message.content);
    const liveHead = !removeHead && !pending;
    const bound = replay ? (!removeAnswer ? 35 : liveHead ? 40 : undefined) : undefined;
    const first =
      !replay && liveHead
        ? 20
        : !replay && !removeAnswer
          ? 40
          : bound === undefined && fresh
            ? 80
            : undefined;
    expect(await exportedTiming()).toEqual({
      bound,
      first,
      generation: first === undefined ? undefined : 100 - first,
    });
  },
);

it.each(
  caseProduct({
    delivery: ["plain", "replay", "replay success"],
    held: [false, true],
    rewrite: ["keep", "drop first", "drop last", "erase", "placeholder"],
  }),
)("pending queue ownership: $delivery held=$held $rewrite", async ({ delivery, held, rewrite }) => {
  const replay = delivery !== "plain";
  const failed = delivery === "replay";
  const { clock, model, source, queue } = transferQueues();
  const stream = await observeText(model, "pending", queue, [
    drop(
      rewrite === "keep"
        ? "absent"
        : rewrite === "drop first"
          ? "header"
          : rewrite === "drop last"
            ? "answer"
            : "headeranswer",
    ),
    ...(rewrite === "placeholder" ? [replace(/^$/u, "placeholder")] : []),
  ]);
  for (const [delta, ms, buffered] of [
    ["header", 20, !held],
    ["answer", 60, held],
  ] as const) {
    clock.mockReturnValue(start + ms);
    const event = {
      type: "text_delta" as const,
      contentIndex: 0,
      delta,
      ...(buffered ? { buffered: true as const } : {}),
    };
    recordAssistantEventSnapshot(
      event,
      replay && ms === 60 ? start + 45 : delivery === "replay success" ? start + 15 : undefined,
      delivery === "replay success" && ms === 20,
      "text",
      0,
    );
    source.push(event);
  }
  const combined = await nextTextDelta(source, "missing pending text");
  queue.push(copyTextDelta(combined, replay));
  clock.mockReturnValue(start + 100);
  const output = createAssistantOutput(model);
  output.content = [];
  if (failed) {
    failTransportStream({ stream: queue, output, error: new Error("interrupted") });
  } else {
    finalizeTransportStream({ stream: queue, output, terminalAt: start + 100 });
  }
  const seen = [];
  for await (const event of stream) {
    if (event.type === "text_delta" && event.delta) {
      seen.push([event.delta, Boolean(event.buffered)]);
    }
  }
  const expected =
    rewrite === "placeholder"
      ? "placeholder"
      : rewrite === "drop first"
        ? "answer"
        : rewrite === "drop last"
          ? "header"
          : "headeranswer";
  expect(seen).toEqual(
    rewrite === "erase" ? [] : [[expected, replay || (rewrite === "drop first" ? held : !held)]],
  );
  expect((await stream.result()).content).toEqual([]);
  expect(await exportedTiming()).toEqual(
    boundedTiming(
      !failed || rewrite === "erase"
        ? undefined
        : rewrite === "drop last" || rewrite === "placeholder"
          ? 60
          : 45,
    ),
  );
});

it.each(
  caseProduct({
    mode: ["single replay", "pending", "mixed"],
    tracked: [true, false],
    remove: [true, false],
  }),
)(
  "independent arrival records: $mode tracked=$tracked remove=$remove",
  async ({ mode, tracked, remove }) => {
    const { clock, model, source, queue } = transferQueues();
    const replay = mode === "single replay";
    const transform = textPipeline(source, [
      [replace(/^(H)/u, "$1:"), ...(remove ? [drop("H:")] : [])],
    ]);
    const stream = await observeStream(replay ? () => queue : transform, model, "transfer");
    clock.mockReturnValue(start + 20);
    const header = {
      type: "text_delta" as const,
      contentIndex: 0,
      delta: "H",
      ...(mode === "mixed" ? { buffered: true as const } : {}),
    };
    recordAssistantEventSnapshot(
      header,
      replay ? start + 15 : undefined,
      false,
      mode === "pending" ? "text" : undefined,
      undefined,
      tracked,
    );
    source.push(copyTextDelta(header, replay));
    appendFrames(source, clock, [[40, "answer"]]);
    if (!replay) {
      appendFrames(source, clock, [[60, "!"]]);
    }
    if (replay) {
      const inner = await transform(model, { messages: [] });
      const event = await nextTextDelta(inner, "missing forwarded text");
      queue.push(event);
    }
    const expected = (remove ? "" : "H:") + "answer" + (replay ? "" : "!");
    const output = createAssistantOutput(model);
    output.content = [{ type: "text", text: replay ? expected : "Hanswer!" }];
    clock.mockReturnValue(start + 100);
    finalizeTransportStream({ stream: replay ? queue : source, output, terminalAt: start + 100 });
    const received = await collectTextDelivery(stream);
    expect(received).toEqual([[expected, mode !== "pending" && !remove]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    const bound = remove || mode === "pending" ? undefined : replay ? 15 : 20;
    expect(await exportedTiming()).toEqual({
      first: bound === undefined ? 40 : undefined,
      generation: bound === undefined ? 60 : undefined,
      bound,
    });
  },
);

function replace<F extends string | RegExp, T extends string>(from: F, to: T) {
  return { from, to };
}
function drop<F extends string | RegExp>(from: F) {
  return { from, to: "" };
}
type Alignment = readonly [
  name: string,
  rules: TextRules,
  expected: string,
  exact: boolean | "tracked",
];
function alignments(chunks: string[], variants: Alignment[]) {
  return variants.flatMap(([name, rules, expected, origin]) =>
    ["mixed", "all", "last"].map((tracking) => ({
      name,
      rules,
      expected,
      chunks,
      tracking,
      exact: origin === "tracked" ? tracking !== "mixed" : origin,
    })),
  );
}
it.each([
  ...alignments(
    ["H", "answer", "!"],
    [
      ["capture with leading literal", [replace(/^(H)/u, ":$1"), drop(":H")], "answer!", true],
      ["capture between literals", [replace(/^(H)/u, ":$1:"), drop(":H:")], "answer!", true],
      [
        "named capture with trailing literal",
        [replace(/^(?<head>H)/u, "$<head>:"), drop("H:")],
        "answer!",
        true,
      ],
      [
        "numbered reference to named group",
        [replace(/^(?<head>H)/u, "$1:"), drop("H:")],
        "answer!",
        true,
      ],
      ["escaped dollar before capture", [replace(/^(H)/u, "$$$1:"), drop("$H:")], "answer!", true],
      ["literal final dollar", [replace(/^(H)/u, "$1$"), drop("H$")], "answer!", true],
      [
        "capture needs terminal suffix",
        [replace(/^(H)(?=answer!)/u, "$1:"), drop("H:")],
        "answer!",
        false,
      ],
    ],
  ),
  ...alignments(
    ["#", "answer", "!"],
    [
      ["stable next-character lookahead", [replace(/^#( *)(?=[^ ])/u, "$1")], "answer!", true],
      ["terminal lookahead", [replace(/^#( *)(?=answer!)/u, "$1")], "answer!", false],
    ],
  ),
  ...alignments(
    ["#", "#tag", "!"],
    [
      [
        "literal depends on visible suffix",
        [drop(/^#(?=#tag!)/u), replace(/#tag$/u, "?")],
        "#tag!",
        false,
      ],
    ],
  ),
  ...alignments(
    ["H", "AA", "!"],
    [
      [
        "different renamed source offset X",
        [
          replace(/^H(?=A(A)!)/u, "$1"),
          drop(/AA(?=!)/u),
          replace(/^H(A)A$/u, "$1"),
          replace(/A/gu, "X"),
        ],
        "X!",
        false,
      ],
      [
        "different renamed source offset word",
        [
          replace(/^H(?=A(A)!)/u, "$1"),
          drop(/AA(?=!)/u),
          replace(/^H(A)A$/u, "$1"),
          replace(/A/gu, "word"),
        ],
        "word!",
        false,
      ],
      [
        "same renamed source offset X",
        [
          replace(/^H(?=A(A)!)/u, "$1"),
          drop(/AA(?=!)/u),
          replace(/^HA(A)$/u, "$1"),
          replace(/A/gu, "X"),
        ],
        "X!",
        true,
      ],
      [
        "same renamed source offset word",
        [
          replace(/^H(?=A(A)!)/u, "$1"),
          drop(/AA(?=!)/u),
          replace(/^HA(A)$/u, "$1"),
          replace(/A/gu, "word"),
        ],
        "word!",
        true,
      ],
      [
        "different offsets in one arrival",
        [replace(/^H(?=A(A)!)/u, "$1"), drop(/AA(?=!)/u), replace(/^H(A)A$/u, "$1")],
        "A!",
        false,
      ],
      [
        "same offset in one arrival",
        [replace(/^H(?=A(A)!)/u, "$1"), drop(/AA(?=!)/u), replace(/^HA(A)$/u, "$1")],
        "A!",
        true,
      ],
    ],
  ),
  ...alignments(
    ["#", "ab", "!"],
    [
      [
        "generated literal and copied byte",
        [replace(/^#(?=a(b)!)/u, "$1"), replace("a", "xb"), drop(/xbb(?=!)|^#x|b$/gu)],
        "b!",
        false,
      ],
    ],
  ),
  ...alignments(
    ["b", "abc", "!"],
    [
      [
        "interior source fragment",
        [replace(/^b(?=(a)b(c)!)/u, "$1$&$2"), drop(/abc(?=!)/u), drop(/^b/u), replace("abc", "X")],
        "X!",
        false,
      ],
    ],
  ),
  ...alignments(
    ["HA", "B", "!"],
    [["pre-match prefix copied", [replace(/AB/u, "$&$`"), drop(/^HAB?/u)], "H!", true]],
  ),
  ...alignments(
    ["A", "A", "!"],
    [
      [
        "same width but different source",
        [replace(/^A(?=A!)/u, "#"), drop("#"), replace(/A$/u, "?")],
        "A!",
        false,
      ],
      ["prefix copied into candidate slot", [replace(/A$/u, "$`"), drop(/^A/u)], "A!", false],
      [
        "capture copied into candidate slot",
        [replace(/(?<=(A))A$/u, "$1"), drop(/^A/u)],
        "A!",
        false,
      ],
    ],
  ),
  ...alignments(
    ["#", "answer", "!"],
    [
      [
        "later replacement covers both prefixes",
        [drop(/^#(?=answer!)/u), replace(/^#?answer/u, "ready")],
        "ready!",
        true,
      ],
      ["both prefixes removed", [drop(/^#(?=answer!)/u), drop(/^#/u)], "answer!", true],
    ],
  ),
  ...alignments(
    ["tag", "tag", "!"],
    [
      [
        "repeated word at distinct offsets",
        [replace(/^tag(?=tag!)/u, "XYZ"), drop("XYZ"), replace(/tag$/u, "other")],
        "tag!",
        false,
      ],
    ],
  ),
  ...alignments(
    ["A", "x", "!"],
    [
      ["renamed prefix copy", [replace("x", ".$`"), replace(/A/gu, "Q"), drop("Q.")], "Q!", false],
      [
        "expanded prefix copy",
        [replace("x", ".$`"), replace(/A/gu, "word"), drop("word.")],
        "word!",
        false,
      ],
    ],
  ),
  ...alignments(
    ["A", "AxB", "!"],
    [
      [
        "second copy of earlier input",
        [replace(/A(?=xB$)/u, "$`"), replace("B", "$`"), drop("AAxA")],
        "Ax!",
        false,
      ],
    ],
  ),
  ...alignments(
    ["H", "A", "!"],
    [
      ["disjoint prefix copies removed", [replace(/A$/u, "$`$&$`"), drop(/H/gu)], "A!", true],
      [
        "nonadjacent captured copies removed",
        [replace(/(?<=(H))(A)$/u, "$1$2$1"), drop(/H/gu)],
        "A!",
        true,
      ],
    ],
  ),
  ...alignments(
    ["src", "/src", ".ts"],
    [["same text from retained path", [drop(/^.*\//u)], "src.ts", "tracked"]],
  ),
  ...alignments(
    ["H", "answer", "!"],
    [["erased decorated header", [replace(/^(H)/u, "$<$1>"), drop("$<H>")], "answer!", "tracked"]],
  ),
])(
  "queued source alignment: $name tracking=$tracking",
  async ({ chunks, rules, expected, exact, tracking }) => {
    await checkQueuedText({
      layers: [rules],
      frames: chunks.map((delta, index): TextFrame => [
        20 * (index + 1),
        delta,
        tracking === "mixed" && index === 2,
        tracking === "all" || (tracking === "last" && index === 2) ? trackedText : undefined,
      ]),
      expected,
      buffered: false,
      timing: exact ? liveTiming(40, 60) : boundedTiming(60),
    });
  },
);

it.each(
  [true, false].flatMap((held) =>
    [true, false].flatMap((traced) =>
      [
        replace(/^H(answer)/u, "$1!"),
        { from: /^(H)(answer)/u, to: "$2$1", strip: "answer" },
        { from: /^(H)(answer)/u, to: "$2$1", strip: "answer", stacked: true },
        { from: /^(H)(answer)/u, to: "$2$1$2", strip: "answer" },
        replace(/^H(?<body>answer)/u, "$<body>!"),
        replace(/^H(ans)(wer)/u, "$1$2!"),
      ].map((rule) => ({
        from: rule.from,
        to: rule.to,
        held,
        traced,
        strip: "strip" in rule ? rule.strip : undefined,
        stacked: "stacked" in rule && rule.stacked,
      })),
    ),
  ),
)(
  "captured delivery: $to held=$held traced=$traced stacked=$stacked",
  async ({ from, to, held, traced, strip, stacked }) => {
    const remove = strip ? [drop(strip)] : [];
    await checkQueuedText({
      layers: stacked ? [[replace(from, to)], remove] : [[replace(from, to), ...remove]],
      frames: [
        [20, "H", !held],
        [40, "answer", held],
      ],
      expected: strip ? (to === "$2$1$2" ? "Hanswer" : "H") : "answer!",
      buffered: strip ? !held : held,
      traced,
      timing: held || strip ? boundedTiming(40) : liveTiming(40, 60),
    });
  },
);

it.each(
  caseProduct({
    provisional: [false, true],
    rewrite: ["absent", "remove answer", "remove header"],
  }),
)(
  "forwarded unobserved replay: $rewrite provisional=$provisional",
  async ({ provisional, rewrite }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const replay = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const stream = await observeText(model, "forwarded", queue);
    appendFrames(source, clock, [
      [20, "header"],
      [
        40,
        "answer",
        false,
        {
          snapshotAt: start + 35,
          ...(provisional ? { provisional: true } : {}),
        },
      ],
    ]);
    const chunk = await nextTextDelta(source, "missing replay");
    replay.push(copyTextDelta(chunk, true));
    const from =
      rewrite === "absent" ? /^unused/u : rewrite === "remove header" ? /^header/u : /answer$/u;
    const inner = await textPipeline(replay, [[drop(from)]])(model, { messages: [] });
    const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
    const result = await inner[Symbol.asyncIterator]().next();
    const count = scans.mock.contexts.filter(
      (pattern) => pattern instanceof RegExp && pattern.source === from.source,
    ).length;
    scans.mockRestore();
    if (result.done || result.value.type !== "text_delta") {
      throw new Error("missing forwarded text");
    }
    expect(count).toBe(0);
    queue.push(result.value);
    clock.mockReturnValue(start + 100);
    const expected =
      rewrite === "absent" ? "headeranswer" : rewrite === "remove header" ? "answer" : "header";
    finishText(queue, model, expected);
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([[expected, true]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(
      boundedTiming(!provisional && rewrite !== "remove answer" ? 35 : 40),
    );
  },
);

it.each(
  caseProduct({
    capture: [replace(/^<(\w+)>/u, "$&$1"), replace(/^<(?<word>\w+)>/u, "$&$<word>")],
    delivery: ["live", "buffered", "head held", "tail held", "replay"],
  }),
)(
  "completed capture survives a second rule: $capture.to / $delivery",
  async ({ capture, delivery }) => {
    const removeOriginal = drop("<name>");
    const buffered = delivery === "buffered" || delivery === "head held" || delivery === "replay";
    const clock = producerClock(),
      model = makeCompletionsModel(),
      nextSpan = spanSeries();
    async function readChain(id: string, layers: TextRules[]) {
      clock.mockReturnValue(start);
      const queue = createAssistantMessageEventStream();
      const stream = await observeStream(textPipeline(queue, layers), model, id);
      const source = delivery === "replay" ? createAssistantMessageEventStream() : queue;
      appendFrames(source, clock, [
        [20, "<name", delivery === "head held" || delivery === "buffered", trackedText],
        [40, ">", delivery === "tail held" || delivery === "buffered", trackedText],
      ]);
      if (source !== queue) {
        await forwardText(source, queue, model, undefined, true);
      }
      appendFrames(queue, clock, [[60, "!", delivery === "buffered", trackedText]]);
      clock.mockReturnValue(start + 100);
      finishText(queue, model, "<name>!");
      const seen = await collectTextDelivery(stream);
      expect(seen).toEqual([["name!", buffered]]);
      expect((await stream.result()).content).toMatchObject([textBlock("name!")]);
      await nextSpan(delivery === "live" ? liveTiming(40, 60) : boundedTiming(40), delivery);
    }
    await readChain("single", [[capture, removeOriginal]]);
    await readChain("stacked", [[capture], [removeOriginal]]);
  },
);

it.each(caseProduct({ replay: [false, true], late: [false, true], split: [false, true] }))(
  "verified forwarded prefix: replay=$replay late=$late split=$split",
  async ({ replay, late, split }) => {
    const clock = producerClock();
    const original = createAssistantMessageEventStream();
    const source = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const head = replay ? "tag" : "XH";
    const select = replay ? [drop(/^tag;?/u)] : [replace(/^X(H):/u, "$1"), drop(/^XH;?$/u)];
    const inner = textPipeline(source, [[replace(late ? /;(?=!)/u : /;/u, ":")]]);
    const outer = wrapStreamFnTextTransforms({
      streamFn: split ? () => queue : inner,
      output: select,
    });
    const stream = await observeStream(outer, model, "verified");
    for (const [ms, delta] of [
      [20, head],
      [40, ";"],
    ] as const) {
      clock.mockReturnValue(start + ms);
      (replay ? original : source).push(textDelta(delta), { trackTextAppends: true });
    }
    if (replay) {
      const chunk = await nextTextDelta(original, "missing source");
      source.push(copyTextDelta(chunk, true));
    }
    const fresh = replay ? 80 : 60;
    appendFrames(source, clock, [[fresh, "!", false, trackedText]]);
    if (split) {
      const transformed = await inner(model, { messages: [] });
      const part = await nextTextDelta(transformed, "missing transformed prefix");
      expect(part.delta).toBe(head + ":!");
      queue.push(part);
    }
    clock.mockReturnValue(start + 100);
    finishText(split ? queue : source, model, head + (split ? ":!" : ";!"));
    const seen = await collectTextDelivery(stream);
    const expected = replay ? ":!" : "H!";
    expect(seen).toEqual([[expected, replay]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(
      late || replay ? boundedTiming(late ? fresh : 40) : liveTiming(40, 60),
    );
  },
);

it.each(caseProduct({ tracked: [true, false], keep: ["none", "first", "second"] }))(
  "prefix-limited replay: tracked=$tracked keep=$keep",
  async ({ tracked, keep }) => {
    const { clock, model, source, queue } = transferQueues();
    const select = keep === "none" ? /^debug:/u : keep === "first" ? /^#/u : /^#A/u;
    const stream = await observeText(model, "partial", queue, [drop(select)]);
    const chunks =
      keep === "none"
        ? ([
            [20, "header"],
            [40, "answer"],
          ] as const)
        : ([
            [10, "#"],
            [20, "A"],
            [40, "!"],
          ] as const);
    for (const [ms, delta] of chunks) {
      clock.mockReturnValue(start + ms);
      const part = textDelta(delta);
      recordAssistantEventSnapshot(
        part,
        ms === 20 ? start + 15 : ms === 10 ? start + 5 : undefined,
        ms === 10,
        undefined,
        undefined,
        tracked,
      );
      source.push(part);
    }
    const inner = await textPipeline(source, [
      [keep === "none" ? drop(/^debug:/u) : replace(/(A)!/u, "$1$1")],
    ])(model, { messages: [] });
    const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
    const chunk = await inner[Symbol.asyncIterator]().next();
    if (!tracked) {
      expect(
        scans.mock.contexts.filter(
          (pattern) => pattern instanceof RegExp && ["^debug:", "(A)!"].includes(pattern.source),
        ),
      ).toHaveLength(0);
    }
    scans.mockRestore();
    if (chunk.done || chunk.value.type !== "text_delta") {
      throw new Error("missing source");
    }
    const text = keep === "none" ? "headeranswer" : "#AA";
    expect(chunk.value.delta).toBe(text);
    queue.push(copyTextDelta(chunk.value, true));
    clock.mockReturnValue(start + 100);
    finishText(queue, model, text);
    const seen = await collectTextDelivery(stream);
    const expected = keep === "none" ? text : keep === "first" ? "AA" : "A";
    expect(seen).toEqual([[expected, true]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(boundedTiming(keep === "second" ? 40 : 15));
  },
);

it.each(
  caseProduct({
    route: ["direct", "forwarded", "prefixed"],
    capture: ["bounded", "end", "lookbehind"],
    decorate: [false, true],
  }),
)(
  "forwarded copied completion: $route $capture decorate=$decorate",
  async ({ route, capture, decorate }) => {
    const split = route !== "direct";
    const prefix = route === "prefixed" ? "x" : "";
    const atEnd = capture === "end";
    const lookbehind = capture === "lookbehind";
    const { clock, model, source, queue } = transferQueues();
    const separator = atEnd ? "B" : ":";
    const copy = replace(lookbehind ? /(?<=(H))A:/u : atEnd ? /^H(AB)/u : /^H(A):/u, "$&$1");
    const remove = drop(prefix + "HA" + separator);
    const last = decorate ? [replace(/^[AH]B?!/u, "$&?")] : [];
    const stream = await observeText(
      model,
      "complete",
      split ? queue : source,
      split ? [remove, ...last] : [copy, remove, ...last],
    );
    for (const [ms, delta] of [
      [20, "HA"],
      [40, separator],
      [60, "!"],
    ] as const) {
      appendFrames(source, clock, [[ms, delta, false, trackedText]]);
    }
    const copied = lookbehind ? "H!" : atEnd ? "AB!" : "A!";
    const expected = copied + (decorate ? "?" : "");
    if (split) {
      const inner = await textPipeline(source, [[copy]])(model, { messages: [] });
      const chunk = await nextTextDelta(inner, "missing source");
      expect(chunk.delta).toBe("HA" + separator + copied);
      if (prefix) {
        appendFrames(queue, clock, [[70, prefix]]);
      }
      queue.push(chunk);
    }
    clock.mockReturnValue(start + 100);
    finishText(split ? queue : source, model, prefix + "HA" + separator + (split ? copied : "!"));
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([[expected, false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(liveTiming(40, 60));
  },
);

it.each(["disabled", "endpoint"])(
  "passive snapshot activity avoids regex work: %s",
  async (mode) => {
    setDiagnosticsEnabledForProcess(false);
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const from = /^debug:/u;
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(textPipeline(source, [[drop(from)]]), {
      runId: "passive",
      provider: model.provider,
      model: model.id,
      api: model.api,
      trace: createDiagnosticTraceContext(),
      nextCallId: () => "passive",
      config:
        mode === "endpoint"
          ? {
              diagnostics: {
                enabled: true,
                otel: { enabled: true, captureModelServerAddress: true },
              },
            }
          : undefined,
    });
    const stream = await invoke(model, { messages: [] });
    source.push(textDelta("header"), { snapshotAt: Date.now() });
    source.push(textDelta("answer"));
    const message = createAssistantOutput(model);
    message.content = [{ type: "text", text: "headeranswer" }];
    finalizeTransportStream({ stream: source, output: message, terminalAt: Date.now() });
    const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
    const seen = await collectText(stream, "text_delta");
    const work = scans.mock.contexts.filter(
      (pattern) => pattern instanceof RegExp && pattern.source === from.source,
    ).length;
    scans.mockRestore();
    expect(seen).toEqual(["headeranswer"]);
    expect((await stream.result()).content).toMatchObject(message.content);
    expect(work).toBe(0);
  },
);

it.each(["late middle", "ordered", "replayed", "retained"])(
  "capture dependency chronology: %s",
  async (mode) => {
    const clock = producerClock();
    const original = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    const model = makeCompletionsModel();
    const replay = mode === "replayed" || mode === "retained";
    const stream = await observeText(
      model,
      "dependency",
      queue,
      replay
        ? [drop(mode === "retained" ? /^unused/u : /^H(?!A:).*$/u), replace(/(A):/u, "$1")]
        : [replace(/^H(A)B:/u, "$1")],
    );

    if (replay) {
      for (const [ms, value] of [
        [20, "H"],
        [40, "A"],
        [60, ":"],
      ] as const) {
        appendFrames(original, clock, [
          [
            ms,
            value,
            false,
            {
              trackTextAppends: true,
              ...(ms !== 60 ? { snapshotAt: start + ms - 5 } : {}),
              ...(ms === 20 ? { provisional: true as const } : {}),
            },
          ],
        ]);
      }
      const part = await nextTextDelta(original, "missing replay");
      queue.push(copyTextDelta(part, true));
    } else {
      appendFrames(queue, clock, [[20, "HA", false, trackedText]]);
      const delimiter = textDelta(":");
      clock.mockReturnValue(start + 40);
      recordAssistantEventSnapshot(delimiter, undefined, false, undefined, undefined, true);
      appendFrames(queue, clock, [[mode === "ordered" ? 30 : 80, "B", false, trackedText]]);
      queue.push(delimiter);
      appendFrames(queue, clock, [[100, "!", false, trackedText]]);
    }
    clock.mockReturnValue(start + 120);
    finishText(queue, model, replay ? "HA:" : "HAB:!", 120);
    const seen = await collectTextDelivery(stream);
    const expected = replay ? "HA" : "A!";
    expect(seen).toEqual([[expected, replay]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(
      mode === "ordered"
        ? liveTiming(40, 80)
        : boundedTiming(mode === "retained" ? 35 : replay ? 60 : 100),
    );
  },
);

it.each(["unstamped", "provisional", "confirmed"])(
  "whole-capture projection work stays constant across queue lengths: %s",
  async (stamp) => {
    const model = makeCompletionsModel();
    const count = async (size: number) => {
      const source = createAssistantMessageEventStream();
      const from = /^([\s\S]*)$/u;
      const stream = await textPipeline(source, [[replace(from, "[$1]")]])(model, { messages: [] });
      for (let i = 0; i < size; i++) {
        source.push(textDelta("a"), {
          trackTextAppends: true,
          ...(stamp === "unstamped" ? {} : { snapshotAt: 1_800_000_000_000 + i }),
          ...(stamp === "provisional" ? { provisional: true as const } : {}),
        });
      }
      const message = createAssistantOutput(model);
      message.content = [{ type: "text", text: "a".repeat(size) }];
      finalizeTransportStream({ stream: source, output: message, terminalAt: Date.now() });
      const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
      const chunk = await nextTextDelta(stream, "missing transformed queue");
      const replay = { ...chunk };
      copyAssistantEventTimes(chunk, replay, true);
      expect(replay.buffered).toBe(true);
      const timing = getAssistantEventTimes(replay);
      expect(timing?.snapshotAt).toBe(stamp === "unstamped" ? undefined : 1_800_000_000_000);
      const runs = scans.mock.contexts.filter(
        (pattern) => pattern instanceof RegExp && pattern.source === from.source,
      ).length;
      scans.mockRestore();
      const expected = "[" + "a".repeat(size) + "]";
      expect(chunk).toMatchObject({ type: "text_delta", delta: expected });
      expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
      return runs;
    };
    const small = await count(4);
    expect(await count(128)).toBe(small);
  },
);

it.each(["remove first", "mixed", "replay confirmed", "replay invalid"])(
  "retained evidence on demand: %s",
  async (mode) => {
    const { clock, model, source, queue } = transferQueues();
    const replay = mode.startsWith("replay");
    const remove = mode === "remove first";
    const outer = textPipeline(queue, [
      [
        replay
          ? replace(mode === "replay confirmed" ? /^A(?=[BX])/u : /^A(?=X)/u, "shown")
          : drop(/^header/u),
      ],
    ]);
    const stream = await observeStream(mode === "mixed" ? () => queue : outer, model, "demand");
    for (const [ms, delta] of [
      [20, replay ? "AB" : "header"],
      [40, replay ? "!" : "answer"],
    ] as const) {
      clock.mockReturnValue(start + ms);
      const event = {
        type: "text_delta" as const,
        contentIndex: 0,
        delta,
        ...(mode === "mixed" && ms === 20 ? { buffered: true as const } : {}),
      };
      recordAssistantEventSnapshot(
        event,
        (remove ? 40 : 20) === ms ? start + ms - 5 : undefined,
        false,
        undefined,
        undefined,
        replay,
      );
      source.push(event);
    }
    const inner = await textPipeline(source, [
      [replay ? replace(/^(A)B(?=!)/u, "$1X") : drop(/^unused/u)],
    ])(model, { messages: [] });
    const chunk = await nextTextDelta(inner, "missing source");
    const text = replay ? "AX!" : "headeranswer";
    expect(chunk.delta).toBe(text);
    queue.push(copyTextDelta(chunk, replay));
    clock.mockReturnValue(start + 100);
    finishText(queue, model, text);
    const seen = await collectTextDelivery(stream);
    const expected = replay ? "shownX!" : remove ? "answer" : text;
    expect(seen).toEqual([[expected, !remove]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(
      boundedTiming(remove ? 35 : mode === "replay invalid" ? 40 : 15),
    );
  },
);

it.each(caseProduct({ forward: [false, true], extra: [false, true] }))(
  "managed queue before observation: forward=$forward extra=$extra",
  async ({ forward, extra }) => {
    const { clock, model, source, queue } = transferQueues();
    async function* wire() {
      for (const [ms, content] of [
        [20, "header"],
        [40, "answer"],
        [60, "!"],
      ] as const) {
        clock.mockReturnValue(start + ms);
        yield makeCompletionsChunk({ content });
      }
      yield makeCompletionsChunk({}, "stop");
    }
    const output = createAssistantOutput(model);
    const terminalAt = await processCompletionsStream(wire(), output, model, source, {
      mode: "managed",
    });
    finalizeTransportStream({ stream: source, output, terminalAt });
    const pattern = /^header/u;
    const inner = await textPipeline(source, [[drop(pattern)]])(model, { messages: [] });
    const scans = vi.spyOn(RegExp.prototype, Symbol.matchAll);
    const parts = [];
    for await (const event of inner) {
      if (event.type === "text_delta") {
        parts.push(event.delta);
        queue.push(event);
      }
    }
    expect(parts).toEqual(["answer!"]);
    expect((await inner.result()).content).toMatchObject([{ type: "text", text: "answer!" }]);
    if (extra) {
      appendFrames(queue, clock, [[80, "?"]]);
    }
    const work = scans.mock.contexts.filter(
      (item) => item instanceof RegExp && item.source === pattern.source,
    ).length;
    scans.mockRestore();
    expect(work).toBe(0);
    const read = () => queue;
    clock.mockReturnValue(start);
    const stream = forward
      ? await wrapStreamFnWithDiagnosticModelCallEvents(read, callContext(model, "later"))(model, {
          messages: [],
        })
      : read();
    clock.mockReturnValue(start + 100);
    const expected = extra ? "answer!?" : "answer!";
    const message = createAssistantOutput(model);
    message.content = [{ type: "text", text: expected }];
    finalizeTransportStream({ stream: queue, output: message, terminalAt: start + 100 });
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([[expected, false]]);
    expect((await stream.result()).content).toMatchObject(message.content);
    if (forward) {
      expect(await exportedTiming()).toEqual(liveTiming(40, 60));
    }
  },
);

it.each(
  (
    [
      ["consumed", [replace(/^H(A):/u, "$1")], ":", "A!"],
      ["direct", [replace(/^H(A)/u, "$1:"), drop(/^[HA]$/u)], "", "A:!"],
      ["lookahead", [replace(/^H(?=(A))/u, "$1"), drop(/^A$/u)], "", "AA!"],
      ["generated", [replace(/^(H)A/u, "$1X"), drop("H")], "", "X!"],
      ["inherited", [replace(/^H(A)/u, "$1$1"), replace(/^AA(B)/u, "$1:")], "B", "B:!"],
      ["behind", [replace(/(?<=(H))(A):/u, "$1$2X"), drop(/H|A(?!X):?/gu)], ":", "AX!"],
    ] satisfies [string, TextRules, string, string][]
  ).flatMap(([kind, rules, middle, expected]) =>
    [true, false].map((late) => ({ kind, rules, middle, expected, late })),
  ),
)(
  "capture requires earlier prefix: late=$late kind=$kind",
  async ({ rules, middle, expected, late }) => {
    await checkQueuedText({
      layers: [rules],
      frames: [
        [late ? 80 : 10, "H", false, trackedText],
        [20, "A", false, trackedText],
        ...(middle ? [[40, middle, false, trackedText] as const] : []),
        [100, "!", false, trackedText],
      ],
      end: 120,
      expected,
      buffered: false,
      timing: late ? boundedTiming(100) : middle ? liveTiming(40, 80) : liveTiming(20, 100),
    });
  },
);

it.each([false, true])("shared sticky output rules: stacked=%s", async (stacked) => {
  const pattern = /./uy;
  const x = replace(pattern, "X");
  const y = replace(pattern, "Y");
  await checkQueuedText({
    layers: stacked ? [[x], [y]] : [[x, y]],
    frames: [
      [20, "a", false, { trackTextAppends: true }],
      [40, "b", false, { trackTextAppends: true }],
    ],
    raw: null,
    final: null,
    expected: "XY",
    buffered: false,
    timing: liveTiming(20, 80),
  });
});

it.each([
  [
    "pending",
    "preview",
    "answer",
    [[replace(/(preview)(answer)/u, "$1$2")]],
    true,
    "answer",
    "previewanswer",
    "answer",
    liveTiming(40, 60),
  ],
  [
    "identity",
    "preview",
    "answer",
    [[replace(/(preview)(answer)/u, "$&")]],
    true,
    "answer",
    "previewanswer",
    "answer",
    liveTiming(40, 60),
  ],
  [
    "empty",
    "A",
    "B",
    [[drop(/^A$/u)], [replace(/^$/u, "A")]],
    false,
    "AB",
    "AB",
    "AB",
    boundedTiming(40),
  ],
  [
    "erased",
    "A",
    "B",
    [[drop(/^A$/u)], [replace(/^$/u, "none")]],
    false,
    "AB",
    "AB",
    "AB",
    boundedTiming(40),
  ],
  [
    "same leading character",
    "name=",
    "new",
    [[replace(/^name=(.+)$/u, "$1")]],
    false,
    "name=new",
    "new",
    "new",
    liveTiming(40, 60),
  ],
  [
    "different character",
    "name=",
    "other",
    [[replace(/^name=(.+)$/u, "$1")]],
    false,
    "name=other",
    "other",
    "other",
    liveTiming(40, 60),
  ],
] satisfies [string, string, string, TextRules[], boolean, string, string, string, Timing][])(
  "projected eligibility: %s",
  async (_name, head, body, layers, pending, raw, expected, final, timing) => {
    await runTextQueue(
      { layers, raw, expected, final, buffered: false, timing },
      (queue, clock) => {
        for (const [ms, delta] of [
          [20, head],
          [40, body],
        ] as const) {
          clock.mockReturnValue(start + ms);
          const event = textDelta(delta);
          recordAssistantEventSnapshot(
            event,
            undefined,
            false,
            pending && ms === 20 ? "text" : undefined,
            undefined,
            true,
          );
          queue.push(event);
        }
      },
    );
  },
);

it.each([false, true])(
  "pending text before a projected live range: lookahead=%s",
  async (lookahead) => {
    await runTextQueue(
      {
        layers: [[replace(lookahead ? /Label(?=:)/u : /Label/u, "Reply")]],
        raw: " Label:",
        expected: "draft Reply:",
        final: " Reply:",
        buffered: false,
        timing: lookahead ? boundedTiming(60) : liveTiming(40, 60),
      },
      (queue, clock) => {
        for (const [ms, delta] of [
          [10, "draft"],
          [20, " "],
          [40, "Label"],
          [60, ":"],
        ] as const) {
          clock.mockReturnValue(start + ms);
          const event = textDelta(delta);
          recordAssistantEventSnapshot(
            event,
            undefined,
            false,
            ms === 10 ? "text" : undefined,
            undefined,
            true,
          );
          queue.push(event);
        }
      },
    );
  },
);

it("pending whole-capture checks scale with input length", async () => {
  const model = makeCompletionsModel();
  const measure = async (count: number) => {
    const original = createAssistantMessageEventStream();
    const queue = createAssistantMessageEventStream();
    for (let i = 0; i < count; i++) {
      const event = textDelta("x");
      recordAssistantEventSnapshot(event, undefined, false, "text", undefined, true);
      original.push(event);
    }
    const chunk = await nextTextDelta(original, "missing pending input");
    let reads = 0;
    for (let part = getAssistantEventTimes(chunk)?.textAppends; part; part = part.previous) {
      const pending = part.pendingOutput;
      Object.defineProperty(part, "pendingOutput", {
        configurable: true,
        get() {
          reads++;
          return pending;
        },
      });
    }
    queue.push(chunk);
    const stream = await wrapStreamFnTextTransforms({
      streamFn: () => queue,
      output: [{ from: /^(.+)$/u, to: "[$1]" }],
    })(model, { messages: [] });
    const out = await stream[Symbol.asyncIterator]().next();
    expect(out.value).toMatchObject({ type: "text_delta", delta: "[" + "x".repeat(count) + "]" });
    return reads;
  };
  const small = await measure(16);
  expect(small).toBeGreaterThan(0);
  expect(await measure(128)).toBeLessThanOrEqual(small * 8);
});

it.each(["lookbehind", "repeat", "replay"])("forwarded source requirements: %s", async (mode) => {
  const { clock, model, source, queue } = transferQueues();
  const repeated = mode === "repeat";
  const replay = mode === "replay";
  const rules = repeated
    ? [replace(/^tag(tag)/u, "$1")]
    : replay
      ? [drop(/^header/u)]
      : [replace(/(?<=H)(A)/u, "$1:"), drop(/^H|^A$/gu)];
  const stream = await observeText(model, "origin", queue, rules);
  const chunks = repeated
    ? ([
        [20, "tag"],
        [40, "tag"],
      ] as const)
    : replay
      ? ([
          [20, "head"],
          [40, "er"],
        ] as const)
      : ([
          [80, "H"],
          [20, "A"],
          [100, "!"],
        ] as const);
  for (const [ms, delta] of chunks) {
    clock.mockReturnValue(start + ms);
    const part = {
      type: "text_delta" as const,
      contentIndex: 0,
      delta,
      ...(ms === 100 ? { buffered: true as const } : {}),
    };
    recordAssistantEventSnapshot(
      part,
      replay && ms === 20 ? start + 15 : undefined,
      replay && ms === 20,
      undefined,
      undefined,
      repeated,
    );
    (replay ? source : queue).push(part);
  }
  if (replay) {
    const chunk = await nextTextDelta(source, "missing replay");
    queue.push(copyTextDelta(chunk, true));
    appendFrames(queue, clock, [[80, "answer"]]);
  }
  clock.mockReturnValue(start + 120);
  finishText(queue, model, repeated ? "tagtag" : replay ? "headeranswer" : "HA!", 120);
  const seen = await collectTextDelivery(stream);
  const expected = repeated ? "tag" : replay ? "answer" : "A:!";
  expect(seen).toEqual([[expected, false]]);
  expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
  expect(await exportedTiming()).toEqual(
    repeated || replay
      ? { first: replay ? 80 : 40, bound: undefined, generation: replay ? 40 : 80 }
      : boundedTiming(100),
  );
});

it.each([false, true])("complete replay of copied owner: needs fresh=%s", async (fresh) => {
  await runTextQueue(
    {
      layers: [[drop(fresh ? /^A(?=AB)/u : /^A/u)]],
      raw: "AAB",
      expected: "AB",
      buffered: true,
      timing: boundedTiming(fresh ? 80 : 40),
    },
    async (queue, clock, model) => {
      const source = createAssistantMessageEventStream();
      appendFrames(source, clock, [
        [20, "A", false, trackedText],
        [40, "!", false, trackedText],
      ]);
      const chunk = await forwardText(source, queue, model, [replace(/^(A)!/u, "$1$1")], true);
      expect(chunk.delta).toBe("AA");
      appendFrames(queue, clock, [[80, "B"]]);
    },
  );
});

type LiteralSlice = readonly [
  name: string,
  first: TextRules[number],
  next: TextRules[number],
  expected: string,
  tail: boolean,
];
function literalSlices([head, body]: [string, string], variants: LiteralSlice[]) {
  return variants.flatMap(([name, first, next, expected, tail]) =>
    [true, false].flatMap((held) =>
      [true, false].map((stacked) => ({
        head,
        body,
        name,
        first,
        next,
        expected,
        tail,
        held,
        stacked,
      })),
    ),
  );
}
it.each([
  ...literalSlices(
    ["\\", "/file"],
    [
      ["growing normalized suffix", replace(/^[\\/]+/u, "/"), drop("missing"), "/file", false],
      ["required normalized suffix", replace(/^[\\/]{2}/u, "/"), drop("missing"), "/file", true],
    ],
  ),
  ...literalSlices(
    ["-", "-item"],
    [["growing literal", replace(/^-+/u, "• "), drop("missing"), "• item", false]],
  ),
  ...literalSlices(
    ["A", "B"],
    [
      ["insert from left", replace(/(?<=A)/u, ":"), drop("A"), ":B", false],
      ["insert from right", replace(/(?=B)/u, ":"), drop("A"), ":B", true],
      ["extend matched head", replace("A", "A:"), drop("A"), ":B", false],
      ["extend captured head", replace(/(A)/u, "$1:"), drop("A"), ":B", false],
      ["identity then select tail", replace(/ab/iu, "AB"), replace(/^A(B)/u, "$1"), "B", true],
      ["retained head then identity", replace("AB", "AC"), replace(/C/u, "$&"), "AC", false],
      ["retained tail then capture", replace("AB", "CB"), replace(/^C(B)/u, "$1"), "B", true],
      ["remove retained head", replace("AB", "AC"), replace(/^A(C)/u, "$1"), "C", true],
    ],
  ),
  ...literalSlices(
    ["Hello ", "world"],
    [
      [
        "retain literal after capture",
        replace(/^(Hello) world$/iu, "$1 world"),
        drop("Hello "),
        "world",
        true,
      ],
      [
        "retain literal before capture",
        replace(/^Hello (world)$/iu, "Hello $1"),
        drop("Hello "),
        "world",
        true,
      ],
    ],
  ),
  ...literalSlices(
    ["Hello ", "world!"],
    [
      [
        "retain literal between captures",
        replace(/^(Hello) world(!)$/iu, "$1 world$2"),
        drop("Hello "),
        "world!",
        true,
      ],
    ],
  ),
])(
  "projected literal slices: $name held=$held stacked=$stacked",
  async ({ first, next, expected, tail, held, stacked, head, body }) => {
    const buffered = tail ? held : !held;
    const at = tail ? 40 : 20;
    await checkQueuedText({
      layers: stacked ? [[first], [next]] : [[first, next]],
      frames: [
        [20, head, !held],
        [40, body, held],
      ],
      expected,
      buffered,
      timing: buffered ? boundedTiming(at) : liveTiming(at, 100 - at),
    });
  },
);

it.each([
  [false, false, /^H(answer);/u, "answer!", 40],
  [false, true, /^H(answer);(?=!)/u, "answer!", 80],
  [true, false, /^H(answer)(?=;)/u, "answer;!", 40],
  [true, true, /^H(answer)(?=;!)/u, "answer;!", 80],
] as const)(
  "replay input boundary: lookahead=%s needs fresh=%s",
  async (_lookahead, _fresh, from, expected, bound) => {
    await runTextQueue(
      {
        layers: [[replace(from, "$1")]],
        raw: "Hanswer;!",
        expected,
        buffered: true,
        timing: boundedTiming(bound),
      },
      async (queue, clock, model) => {
        const source = createAssistantMessageEventStream();
        appendFrames(source, clock, [
          [20, "Hanswer", false, trackedText],
          [40, ";", false, trackedText],
        ]);
        await forwardText(source, queue, model, undefined, true);
        appendFrames(queue, clock, [[80, "!"]]);
      },
    );
  },
);

it.each([false, true])(
  "independently forwarded duplicate basename: pending=%s",
  async (pending) => {
    await runTextQueue(
      {
        layers: [[drop(/^.*\//u)]],
        raw: "dir/src/src.ts",
        expected: "src.ts",
        buffered: false,
        timing: liveTiming(40, 60),
      },
      async (queue, clock, model) => {
        const directory = textDelta("dir/");
        recordAssistantEventSnapshot(
          directory,
          undefined,
          pending,
          pending ? "text" : undefined,
          0,
          !pending,
        );
        queue.push(directory);
        const source = createAssistantMessageEventStream();
        appendFrames(source, clock, [
          [20, "src"],
          [40, "/src"],
        ]);
        await forwardText(source, queue, model);
        appendFrames(queue, clock, [[60, ".ts"]]);
      },
    );
  },
);

it.each(["H", "a longer header"])(
  "forwarded single arrival after rewriting header to %s",
  async (replacement) => {
    await runTextQueue(
      {
        layers: [[drop(replacement)]],
        raw: replacement + "answer",
        expected: "answer",
        buffered: false,
        timing: liveTiming(80, 20),
      },
      async (queue, clock, model) => {
        const source = createAssistantMessageEventStream();
        appendFrames(source, clock, [
          [20, "", true],
          [20, "header", true],
        ]);
        const chunk = await forwardText(source, queue, model, [replace(/header/u, replacement)]);
        expect([chunk.delta, chunk.buffered]).toEqual([replacement, true]);
        appendFrames(queue, clock, [[80, "answer", false, trackedText]]);
      },
    );
  },
);

it.each([false, true])(
  "unverified rewrite covers delayed earlier input: replay=%s",
  async (replay) => {
    await runTextQueue(
      { raw: "answer", expected: "answer", buffered: false, timing: liveTiming(80, 20) },
      async (queue, clock, model) => {
        const source = createAssistantMessageEventStream();
        clock.mockReturnValue(start + 20);
        const tail = textDelta("tail");
        recordAssistantEventSnapshot(tail, undefined);
        appendFrames(source, clock, [[80, "answer"]]);
        source.push(copyTextDelta(tail, replay));
        expect((await forwardText(source, queue, model, [drop("tail")])).delta).toBe("answer");
      },
    );
  },
);

it.each(["first snapshot", "tail snapshot", "live tail", "buffered tail"] as const)(
  "queued transform preserves only surviving evidence: %s",
  async (mode) => {
    const clock = producerClock();
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const snapshot = mode.endsWith("snapshot");
    const buffered = mode === "buffered tail";
    const queue = createAssistantMessageEventStream();
    const transform = textPipeline(source, [[drop(/^_+/u)]]);
    const stream = await observeStream(snapshot ? () => queue : transform, model, "transfer");
    for (const [ms, delta, held] of [
      [20, "_", buffered],
      [40, snapshot ? "_" : "answer", buffered],
      [70, snapshot ? "answer" : "!", !snapshot && !buffered],
    ] as const) {
      clock.mockReturnValue(start + ms);
      const stamp =
        (ms === 20 && mode === "first snapshot") || (ms === 40 && mode === "tail snapshot");
      source.push(
        { type: "text_delta", contentIndex: 0, delta, ...(held ? { buffered: true } : {}) },
        stamp ? { snapshotAt: start + ms } : undefined,
      );
    }
    const expected = snapshot ? "answer" : "answer!";
    if (snapshot) {
      const inner = await transform(model, { messages: [] });
      const first = await nextTextDelta(inner, "missing queued delta");
      queue.push(first);
    }
    const message = createAssistantOutput(model);
    message.content = [{ type: "text", text: snapshot ? expected : "_" + expected }];
    clock.mockReturnValue(start + 100);
    finalizeTransportStream({
      stream: snapshot ? queue : source,
      output: message,
      terminalAt: start + 100,
    });
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([[expected, buffered]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: expected }]);
    expect(await exportedTiming()).toEqual(
      snapshot || buffered ? boundedTiming(snapshot ? 70 : 40) : liveTiming(40, 60),
    );
  },
);

it.each(["direct", "endpoint", "traced"])(
  "Completions keeps the live suffix of a mixed parser release: %s",
  async (mode) => {
    const model = makeCompletionsModel();
    const source = createAssistantMessageEventStream();
    const output = createAssistantOutput(model);
    if (mode === "endpoint") {
      setDiagnosticsEnabledForProcess(false);
    }
    async function* wire() {
      yield makeCompletionsChunk({ content: "<thi" });
      yield makeCompletionsChunk({ content: "s>answer" });
      yield makeCompletionsChunk({}, "stop");
    }
    const transform = wrapStreamFnTextTransforms({
      streamFn: async (_model, _context, options) => {
        const terminalAt = await processCompletionsStream(wire(), output, model, source, {
          mode: "managed",
          trackTextAppends: providerRequestObservation.tracksTextAppends(options),
        });
        finalizeTransportStream({ stream: source, output, terminalAt });
        return source;
      },
      output: [drop("<thi")],
    });
    const invoke =
      mode === "direct"
        ? transform
        : wrapStreamFnWithDiagnosticModelCallEvents(transform, {
            runId: "split",
            provider: model.provider,
            model: model.id,
            api: model.api,
            trace: createDiagnosticTraceContext(),
            nextCallId: () => "split",
            config: {
              diagnostics: {
                enabled: true,
                otel: { enabled: true, captureModelServerAddress: true },
              },
            },
          });
    const stream = await invoke(model, { messages: [] });
    const seen = await collectTextDelivery(stream);
    expect(seen).toEqual([["s>answer", false]]);
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "s>answer" }]);
  },
);

const mixedRelease: TextFrame = [70, "<this>", true, { trackTextAppends: { held: 1, length: 6 } }];
const afterRelease: TextFrame = [90, "!", false, trackedText];

type ForwardedRelease = {
  name: string;
  frames: TextFrame[];
  inner: TextRules[];
  outer: TextRules;
  expected: string;
  timing: Timing;
  before?: TextFrame[];
  after?: TextFrame[];
};
const visibleAfterLookahead = replace(/this>(?=!)/u, "Z>");
const rewriteHeld = replace("this", "tag");
const retainedDraft: TextFrame = [10, "DRAFT", false, trackedText];
const laterOutput: TextFrame[] = [[80, "ok", false, trackedText], afterRelease];
it.each([
  {
    name: "later byte changes a standalone inner rewrite",
    frames: [
      [20, "cat"],
      [40, "s"],
    ],
    inner: [[replace(/at(?=s)/u, "ow")]],
    outer: [replace(/^c(?!at)/u, "C")],
    expected: "Cows",
    timing: boundedTiming(40),
  },
  {
    name: "pre-split compact text survives cleanup",
    frames: [[10, "DRAFT"], [20, "ready"], mixedRelease],
    inner: [[drop("missing")]],
    outer: [],
    expected: "ready<this>",
    timing: liveTiming(20, 80),
  },
  {
    name: "forwarded buffered prefix wins over a tracked live suffix",
    frames: [
      [20, "ready", true],
      [30, "ok", false, trackedText],
    ],
    before: [retainedDraft],
    inner: [[drop("missing")]],
    outer: [],
    expected: "readyok",
    timing: boundedTiming(20),
  },
  {
    name: "independent live suffix after held origins disagree",
    frames: [mixedRelease, afterRelease],
    inner: [[replace(/^<(?=this>!)/u, "X")]],
    outer: [drop(/^[<X]/u)],
    expected: "this>!",
    timing: liveTiming(70, 30),
  },
  {
    name: "shared lookahead in one wrapper",
    frames: [mixedRelease, afterRelease],
    inner: [[visibleAfterLookahead, replace(/^<(?=[A-Za-z]+>)/u, "X")]],
    outer: [],
    expected: "XZ>!",
    timing: boundedTiming(70),
  },
  {
    name: "standalone erased",
    frames: [mixedRelease, afterRelease],
    inner: [[visibleAfterLookahead]],
    outer: [drop(/^<this>$/u)],
    expected: "<Z>!",
    timing: boundedTiming(90),
  },
  {
    name: "shared lookahead survives transfer and cleanup",
    frames: [mixedRelease, afterRelease],
    before: [retainedDraft],
    inner: [[visibleAfterLookahead]],
    outer: [replace(/^<(?=[A-Za-z]+>)/u, "X")],
    expected: "XZ>!",
    timing: boundedTiming(70),
  },
  {
    name: "same rendered text still needs later lookahead",
    frames: [mixedRelease, afterRelease],
    inner: [[visibleAfterLookahead]],
    outer: [replace(/^<(?=Z>)/u, "X")],
    expected: "XZ>!",
    timing: boundedTiming(90),
  },
  {
    name: "new arrival extends a forwarded bound",
    frames: [[20, "ready"], mixedRelease],
    after: [afterRelease],
    inner: [[drop(/^ready$/u)]],
    outer: [replace(/^ready(?=<this>!)/u, "X")],
    expected: "X<this>!",
    timing: boundedTiming(90),
  },
  {
    name: "established bound unaffected by later arrival",
    frames: [[20, "ready"], mixedRelease],
    after: [afterRelease],
    inner: [[drop(/^ready$/u)]],
    outer: [],
    expected: "ready<this>!",
    timing: boundedTiming(70),
  },
  {
    name: "third wrapper discards a dependent release",
    frames: [mixedRelease, ...laterOutput],
    inner: [[replace(/this>(?=ok)/u, "Z>")], [drop("<")]],
    outer: [drop("Z>")],
    expected: "ok!",
    timing: liveTiming(80, 20),
  },
  {
    name: "new untracked prefix before the release",
    frames: [mixedRelease, ...laterOutput],
    before: [[10, "DRAFT"]],
    inner: [[rewriteHeld]],
    outer: [drop("<")],
    expected: "tag>ok!",
    timing: liveTiming(70, 30),
  },
  {
    name: "untracked leading text discarded in the second queue",
    frames: [[20, "ready"], mixedRelease],
    before: [retainedDraft],
    inner: [[drop("missing")]],
    outer: [drop("ready<")],
    expected: "this>",
    timing: liveTiming(70, 30),
  },
  {
    name: "forwarded release hides a later exact arrival",
    frames: [mixedRelease, ...laterOutput],
    before: [retainedDraft],
    inner: [[rewriteHeld]],
    outer: [],
    expected: "<tag>ok!",
    timing: boundedTiming(70),
  },
] satisfies ForwardedRelease[])(
  "projected parser release: $name",
  async (row: ForwardedRelease) => {
    const { model, source, queue, clock } = transferQueues();
    const stream = await observeText(model, "projection", queue, [drop("DRAFT"), ...row.outer]);
    const wrapped = await textPipeline(source, row.inner)(model, { messages: [] });
    appendFrames(queue, clock, row.before ?? []);
    appendFrames(source, clock, row.frames);
    const event = await nextTextDelta(wrapped, "missing transformed release");
    queue.push(event);
    appendFrames(queue, clock, row.after ?? []);
    clock.mockReturnValue(start + 100);
    finishText(queue, model, event.delta + (row.after ?? []).map(([, delta]) => delta).join(""));
    await checkTextOutcome(stream, row);
  },
);

it.each([
  "success",
  "redirect failure",
  "first failure",
  "blocked redirect",
  "not sent",
  "opt out",
])("guarded HTTP span uses dispatched host: %s", async (mode) => {
  const host = getAiTransportHost();
  const model = makeCompletionsModel({ baseUrl: "https://router.example.test/v1" });
  const sent: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    sent.push(url.hostname);
    if (mode === "first failure") {
      throw new Error("connection failed");
    }
    if (sent.length === 1) {
      return new Response(null, {
        status: 303,
        headers: { location: "https://inference.example.test:8443/v1/result?synthetic=1" },
      });
    }
    if (mode !== "success") {
      throw new Error("connection failed");
    }
    return new Response(
      "data: " +
        JSON.stringify(makeCompletionsChunk({ content: "visible" }, "stop")) +
        "\n\ndata: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  vi.stubGlobal("fetch", fetcher);
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
  ]) {
    vi.stubEnv(key, undefined);
  }
  const catalog =
    mode === "blocked redirect" ? model : { ...model, baseUrl: "https://catalog.example.test/v1" };
  configureAiTransportHost({
    ...host,
    buildModelFetch: (_target, timeout, options) =>
      buildGuardedModelFetch(catalog, timeout, options),
  });
  try {
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      createOpenAICompletionsTransportStreamFn(),
      {
        runId: "endpoint",
        provider: model.provider,
        model: model.id,
        api: model.api,
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "endpoint",
        config: {
          diagnostics: {
            enabled: true,
            otel: { enabled: true, captureModelServerAddress: mode !== "opt out" },
          },
        },
      },
    );
    const stream = await invoke(
      model,
      { messages: [{ role: "user", content: "test", timestamp: 1 }] },
      {
        apiKey: "synthetic",
        ...(mode === "not sent"
          ? {
              onPayload: () => {
                throw new Error("cancelled before dispatch");
              },
            }
          : {}),
      },
    );
    for await (const _ of stream) {
    }
    const reply = await stream.result();
    expect(reply.stopReason, reply.errorMessage).toBe(mode === "success" ? "stop" : "error");
    expect(sent).toEqual(
      mode === "not sent"
        ? []
        : mode === "first failure" || mode === "blocked redirect"
          ? ["router.example.test"]
          : ["router.example.test", "inference.example.test"],
    );
    await waitForDiagnosticEventsDrained();
    await sdk.provider.forceFlush();
    const spans = sdk.exporter
      .getFinishedSpans()
      .filter((span) => span.name === "openclaw.model.call");
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes["server.address"]).toBe(
      mode === "not sent" || mode === "opt out" ? undefined : sent.at(-1),
    );
  } finally {
    configureAiTransportHost(host);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it.each(caseProduct({ seed: [false, true], malformed: [false, true] }))(
  "Google tool eligibility follows the runner result: seed=$seed malformed sibling=$malformed",
  async ({ seed, malformed }) => {
    const clock = producerClock();
    const model = makeProviderModelFixture<"google-interactions">({
      api: "google-interactions",
      provider: "google",
      id: "fixture",
      baseUrl: "https://example.test/v1beta",
    });
    const host = getAiTransportHost();
    const args = { q: "ready" };
    const step = (id: string, initial: Record<string, string>, delta?: string) => [
      {
        event_type: "step.start",
        step: { type: "function_call", id, name: "read", arguments: initial },
      },
      ...(delta
        ? [{ event_type: "step.delta", delta: { type: "arguments_delta", arguments: delta } }]
        : []),
      { event_type: "step.stop" },
    ];
    const frames = [
      ...step("first", seed ? args : {}, seed ? undefined : JSON.stringify(args)),
      ...step("second", {}, malformed ? "[]" : "{}"),
      {
        event_type: "interaction.completed",
        interaction: { id: "reply", status: "requires_action" },
      },
    ];
    configureAiTransportHost({
      ...host,
      buildModelFetch: () => async () => {
        clock.mockReturnValue(start + 40);
        return new Response(
          frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      const previews: ToolCall[] = [];
      const result = await streamAgentResponse(
        { systemPrompt: "", messages: [] },
        { model, convertToLlm: () => [{ role: "user", content: "test", timestamp: 1 }] },
        undefined,
        (event) => {
          if (
            event.type === "message_update" &&
            event.assistantMessageEvent.type === "toolcall_end"
          ) {
            previews.push(event.assistantMessageEvent.toolCall);
          }
        },
        [],
        async () => {
          throw new Error("ordinary calls cannot run before the reply settles");
        },
        (message) => message,
        wrapStreamFnWithDiagnosticModelCallEvents(
          () =>
            streamGoogleInteractions(
              model,
              { messages: [{ role: "user", content: "test", timestamp: 1 }] },
              { apiKey: "synthetic" },
            ),
          callContext(model, "google-eligibility"),
        ),
      );
      expect(previews.map((tool) => tool.arguments)).toEqual(malformed ? [args] : [args, {}]);
      expect(result.message.stopReason).toBe(malformed ? "error" : "toolUse");
      if (malformed) {
        expect(result.message.errorCode).toBe("malformed_tool_call_arguments");
      }
      expect(
        result.message.content.filter((block) => block.type === "toolCall").map((tool) => tool.id),
      ).toEqual(malformed ? [] : ["first", "second"]);
      expect(await exportedTiming()).toEqual({
        first: !malformed && !seed ? 40 : undefined,
        bound: !malformed && seed ? 40 : undefined,
        generation: !malformed && !seed ? 0 : undefined,
      });
    } finally {
      configureAiTransportHost(host);
    }
  },
);

const readyArgs = { q: "ready" };
const toolJson = '{"q":"ready"}';
const noTiming = boundedTiming(undefined);
const failedAfterText = { first: 80, bound: undefined, generation: undefined };
const validEnd = {
  reason: "toolUse",
  calls: [[readyArgs], [readyArgs]],
  timing: [liveTiming(60, 40), liveTiming(60, 40)],
};
const limitEnd = {
  reason: "length",
  calls: [[readyArgs], [readyArgs]],
  timing: [noTiming, liveTiming(80, 20)],
};
const errorEnd = { reason: "error", calls: [[], []], timing: [noTiming, failedAfterText] };
const interruptedEnd = {
  reason: "error",
  calls: [[], []],
  timing: [boundedTiming(60), boundedTiming(60)],
};
const googleErrorEnd = { ...errorEnd, calls: [[], [readyArgs]] };
const testConversation = { messages: [{ role: "user" as const, content: "test", timestamp: 1 }] };

type TerminalProof = {
  reason: string;
  calls: unknown[][];
  timing: Array<Timing | typeof failedAfterText>;
};
async function checkTerminalTool(
  stream: Awaited<ReturnType<StreamFn>>,
  text: boolean,
  proof: TerminalProof,
  previews: string[],
  advance?: (event: AssistantMessageEvent) => void,
  providerError = false,
  malformed = false,
) {
  const delivered = [],
    calls = [];
  for await (const event of stream) {
    if (event.type === "toolcall_delta" || event.type === "text_delta") {
      delivered.push(event.delta);
    }
    if (event.type === "toolcall_end") {
      calls.push(event.toolCall.arguments);
    }
    advance?.(event);
  }
  const reply = await stream.result();
  if (providerError) {
    expect(reply.errorMessage).toContain("provider rejected");
  }
  if (malformed) {
    expect(reply.errorCode).toBe("malformed_tool_call_arguments");
  }
  expect(delivered).toEqual([previews[0], ...(text ? ["visible"] : []), ...previews.slice(1)]);
  expect(reply.stopReason, reply.errorMessage).toBe(proof.reason);
  expect(calls).toEqual(proof.calls[Number(text)]);
  expect(reply.content.filter((x) => x.type === "text").map((x) => x.text)).toEqual(
    text ? ["visible"] : [],
  );
  expect(await exportedTiming()).toEqual(proof.timing[Number(text)]);
  return reply;
}

function toolSseWire(highWaterMark?: number) {
  const host = getAiTransportHost(),
    encoder = new TextEncoder();
  let input!: ReadableStreamDefaultController<Uint8Array>;
  let disconnect = false;
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        input = controller;
      },
      ...(highWaterMark === 0
        ? {
            pull(controller: ReadableStreamDefaultController<Uint8Array>) {
              if (disconnect) {
                controller.error(new Error("disconnected after limit"));
              }
            },
          }
        : {}),
    },
    highWaterMark === undefined ? undefined : { highWaterMark },
  );
  configureAiTransportHost({
    ...host,
    buildModelFetch: () => async () =>
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
  });
  return {
    write(frame: Record<string, unknown>) {
      input.enqueue(
        encoder.encode(
          (typeof frame.type === "string" ? "event: " + frame.type + "\n" : "") +
            "data: " +
            JSON.stringify(frame) +
            "\n\n",
        ),
      );
    },
    close() {
      input.close();
    },
    fail(message: string) {
      input.error(new Error(message));
    },
    disconnect() {
      disconnect = true;
    },
    restore() {
      configureAiTransportHost(host);
    },
  };
}

const rejectedByProvider = { type: "invalid_request_error", message: "provider rejected" };
const blockStop = (index: number) => ({ type: "content_block_stop", index });
const messageDelta = (stop_reason: string) => ({
  type: "message_delta",
  delta: { stop_reason },
  usage: { output_tokens: 2 },
});
const messageStop = { type: "message_stop" };
const completedInteraction = (status: string) => ({
  event_type: "interaction.completed",
  interaction: { id: "resp", status },
});
const stepStop = { event_type: "step.stop" };
const toolStep = (id: string, argumentsValue: Record<string, unknown> = {}) => ({
  event_type: "step.start",
  step: { type: "function_call", id, name: "read", arguments: argumentsValue },
});
const argumentsStep = (args: string) => ({
  event_type: "step.delta",
  delta: { type: "arguments_delta", arguments: args },
});
const siblingFrames = (args: string) => [stepStop, toolStep("next"), argumentsStep(args)];
const requiresAction = completedInteraction("requires_action");
const googleModel = () =>
  makeProviderModelFixture<"google-interactions">({
    api: "google-interactions",
    provider: "google",
    id: "fixture",
    baseUrl: "https://example.test/v1beta",
  });

type SseEnding = readonly [
  outcome: string,
  terminal: Record<string, unknown>[],
  proof: TerminalProof,
  options?: {
    input?: string;
    close?: "error" | "disconnect";
    closeText?: boolean;
    otherPreview?: string;
    providerError?: boolean;
    malformed?: boolean;
  },
];
const anthropicEndings: SseEnding[] = [
  ["accepted", [messageDelta("tool_use"), messageStop], validEnd, { closeText: true }],
  ["length", [messageDelta("max_tokens"), messageStop], limitEnd, { closeText: true }],
  [
    "rejected",
    [messageDelta("tool_use"), messageStop],
    errorEnd,
    { input: '{"q":"incomplete', closeText: true },
  ],
  ["interrupted", [], interruptedEnd, { close: "error" }],
  [
    "limit then disconnect",
    [messageDelta("max_tokens")],
    errorEnd,
    { closeText: true, close: "disconnect" },
  ],
  [
    "provider error",
    [{ type: "error", error: rejectedByProvider }],
    errorEnd,
    { providerError: true },
  ],
];
const siblingError = { ...errorEnd, calls: [[readyArgs], [readyArgs]] };
const googleEndings: SseEnding[] = [
  ["accepted", [stepStop, requiresAction], validEnd],
  ["length", [stepStop, completedInteraction("incomplete")], limitEnd],
  ["rejected", [completedInteraction("failed")], googleErrorEnd],
  ["interrupted", [], { ...interruptedEnd, calls: googleErrorEnd.calls }, { close: "error" }],
  [
    "limit then disconnect",
    [stepStop, completedInteraction("incomplete")],
    siblingError,
    { close: "disconnect" },
  ],
  [
    "provider error",
    [{ event_type: "error", error: rejectedByProvider }],
    googleErrorEnd,
    { providerError: true },
  ],
  [
    "invalid sibling",
    [...siblingFrames("[]"), stepStop, requiresAction],
    siblingError,
    { otherPreview: "[]", malformed: true },
  ],
  [
    "invalid sibling on next step",
    [
      ...siblingFrames("[]"),
      { event_type: "step.start", step: { type: "model_output", content: [] } },
      requiresAction,
    ],
    siblingError,
    { otherPreview: "[]", malformed: true },
  ],
  [
    "invalid sibling at terminal",
    [...siblingFrames("[]"), requiresAction],
    siblingError,
    { otherPreview: "[]", malformed: true },
  ],
  [
    "sibling interrupted",
    siblingFrames("[]"),
    { ...interruptedEnd, calls: siblingError.calls },
    { close: "disconnect", otherPreview: "[]" },
  ],
  [
    "valid sibling",
    [...siblingFrames("{}"), stepStop, requiresAction],
    {
      ...validEnd,
      calls: [
        [readyArgs, {}],
        [readyArgs, {}],
      ],
    },
    { otherPreview: "{}" },
  ],
];
it.each(
  (["anthropic", "anthropic-sdk", "google"] as const).flatMap((provider) =>
    (provider === "google" ? googleEndings : anthropicEndings).flatMap(
      ([outcome, terminal, proof, opts]) =>
        [true, false].map((text) => ({ outcome, terminal, proof, opts, provider, text })),
    ),
  ),
)(
  "terminal tool eligibility: $provider / $outcome / surviving text=$text",
  async ({ provider, text, terminal, proof, opts }) => {
    const {
      close,
      closeText,
      input = toolJson,
      otherPreview,
      providerError,
      malformed,
    } = opts ?? {};
    const clock = producerClock(),
      wire = toolSseWire(0),
      google = provider === "google";
    try {
      const stream = await openSseTool(provider, wire);
      const finish = () => {
        clock.mockReturnValue(start + 100);
        if (closeText && text) {
          wire.write(blockStop(1));
        }
        for (const frame of terminal) {
          wire.write(frame);
        }
        if (close === "error") {
          wire.fail("interrupted");
        } else if (close === "disconnect") {
          wire.disconnect();
        } else {
          wire.close();
        }
      };
      await checkTerminalTool(
        stream,
        text,
        proof,
        [input, ...(otherPreview ? [otherPreview] : [])],
        (event) => {
          if (otherPreview && "contentIndex" in event && event.contentIndex >= (text ? 2 : 1)) {
            return;
          }
          if (event.type === "start") {
            clock.mockReturnValue(start + 30);
            wire.write(initialToolFrame(google, {}));
          } else if (event.type === "toolcall_start") {
            clock.mockReturnValue(start + 60);
            wire.write(argumentFrame(google, input));
          } else if (event.type === "toolcall_delta") {
            if (!google) {
              wire.write(blockStop(0));
            }
            if (!text) {
              finish();
              return;
            }
            clock.mockReturnValue(start + 80);
            if (!google) {
              wire.write({
                type: "content_block_start",
                index: 1,
                content_block: { type: "text", text: "" },
              });
            }
            wire.write(
              google
                ? { event_type: "step.delta", delta: { type: "text", text: "visible" } }
                : {
                    type: "content_block_delta",
                    index: 1,
                    delta: { type: "text_delta", text: "visible" },
                  },
            );
          } else if (event.type === "text_delta") {
            finish();
          }
        },
        providerError,
        malformed,
      );
    } finally {
      wire.restore();
    }
  },
);

const bedrockStop = (stopReason: string) => ({ messageStop: { stopReason } });
const serviceError = () => new Error("provider rejected");
const bedrockEndings = [
  { outcome: "accepted", records: [bedrockStop("tool_use")], proof: validEnd },
  { outcome: "length", records: [bedrockStop("max_tokens")], proof: limitEnd },
  { outcome: "rejected", records: [bedrockStop("guardrail_intervened")], proof: errorEnd },
  { outcome: "sealed EOF", records: [], proof: interruptedEnd, errorText: "before messageStop" },
  {
    outcome: "open EOF",
    records: [],
    input: '{"q":"unfinished',
    open: true,
    proof: interruptedEnd,
    errorText: "before messageStop",
    toolOnly: true,
  },
  {
    outcome: "unsealed tool use",
    records: [bedrockStop("tool_use")],
    open: true,
    proof: errorEnd,
    toolOnly: true,
  },
  {
    outcome: "malformed",
    records: [bedrockStop("tool_use")],
    input: '{"q":"unfinished',
    proof: errorEnd,
    malformed: true,
    toolOnly: true,
  },
  {
    outcome: "transport error",
    records: [{ modelStreamErrorException: new Error("wire interrupted") }],
    proof: interruptedEnd,
    errorText: "wire interrupted",
    toolOnly: true,
  },
  ...["content_filtered", "refusal"].map((reason) => ({
    outcome: reason,
    records: [bedrockStop(reason)],
    proof: errorEnd,
    toolOnly: true,
  })),
  {
    outcome: "limit then disconnect",
    records: [
      bedrockStop("max_tokens"),
      { modelStreamErrorException: new Error("disconnected after limit") },
    ],
    proof: errorEnd,
  },
  ...[400, 429, 500].map((code) => ({
    outcome: "model " + code,
    records: [
      { modelStreamErrorException: Object.assign(serviceError(), { originalStatusCode: code }) },
    ],
    proof: errorEnd,
    errorText: "provider rejected",
  })),
  ...[
    ["provider error", "validationException"],
    ["service unavailable", "serviceUnavailableException"],
    ["throttled", "throttlingException"],
    ["internal error", "internalServerException"],
  ].map(([outcome, field]) => ({
    outcome,
    records: [{ [field!]: serviceError() }],
    proof: errorEnd,
    errorText: "provider rejected",
  })),
];
it.each(
  bedrockEndings.flatMap((row) =>
    ("toolOnly" in row ? [false] : [true, false]).map((text) => ({
      row,
      outcome: row.outcome,
      text,
    })),
  ),
)("terminal tool eligibility: bedrock / $outcome / surviving text=$text", async ({ row, text }) => {
  const { records, proof } = row,
    clock = producerClock(),
    { signal } = new AbortController(),
    model = bedrockModel();
  const input = ("input" in row && row.input) || toolJson;
  const open = "open" in row && row.open;
  const times = [20, 30, 60, ...(open ? [] : [70]), ...(text ? [80, 90] : []), 100];
  const stopClock = onLlmRequestActivity(signal, () =>
    clock.mockReturnValue(start + (times.shift() ?? 100)),
  );
  try {
    mockStream([
      startEvent,
      {
        contentBlockStart: {
          contentBlockIndex: 0,
          start: { toolUse: { toolUseId: "call", name: "read" } },
        },
      },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input } } } },
      ...(open ? [] : [{ contentBlockStop: { contentBlockIndex: 0 } }]),
      ...(text
        ? [
            { contentBlockDelta: { contentBlockIndex: 1, delta: { text: "visible" } } },
            { contentBlockStop: { contentBlockIndex: 1 } },
          ]
        : []),
      ...records,
    ]);
    const call = wrapStreamFnWithDiagnosticModelCallEvents(
      (_model, ctx, opts) => streamBedrockForTest(model, ctx, { ...opts, region: "us-east-1" }),
      callContext(model, "eligibility", "model-call"),
    );
    const stream = await call(model, testConversation, { apiKey: "synthetic", signal });
    const reply = await checkTerminalTool(
      stream,
      text,
      proof,
      [input],
      undefined,
      false,
      "malformed" in row && row.malformed,
    );
    if ("errorText" in row && row.errorText) {
      expect(reply.errorMessage).toContain(row.errorText);
    }
    if (!text && proof !== limitEnd) {
      expect(reply.content).toMatchObject(
        proof === validEnd ? [{ type: "toolCall", arguments: readyArgs }] : [],
      );
    }
  } finally {
    stopClock();
  }
});

it.each(
  ["snapshot", "provisional", "live first", "buffered first"].flatMap((mode) =>
    (mode.endsWith(" first") ? [false, true] : [false]).map((reverse) => ({ mode, reverse })),
  ),
)("same-source timing tie: $mode / reversed=$reverse", async ({ mode, reverse }) => {
  const clock = producerClock();
  const tool: ToolCall = { type: "toolCall", name: "read", id: "same", arguments: { q: "ready" } };
  const isTool = mode.endsWith(" first");
  const reason = isTool ? "toolUse" : "stop";
  const message = makeAssistantMessageFixture({
    stopReason: reason,
    content: isTool ? [tool] : [{ type: "text", text: "answer" }],
  });
  const source = createAssistantMessageEventStream();
  const stream = await observeStream(
    () => ({
      result: () => source.result(),
      async *[Symbol.asyncIterator]() {
        const events: AssistantMessageEvent[] = [];
        for await (const event of source) {
          events.push(event);
        }
        const last = events.pop();
        yield* reverse ? events.toReversed() : events;
        if (last) {
          yield last;
        }
      },
    }),
    openRouterModel,
    "tie",
  );
  clock.mockReturnValue(start + 60);
  if (isTool) {
    const timing = { toolAcceptance: { confirmed: true } };
    const flags = mode === "live first" ? [false, true] : [true, false];
    for (const [i, buffered] of flags.entries()) {
      source.push(
        {
          type: "toolcall_delta",
          contentIndex: 0,
          partial: message,
          delta: i === 0 ? '{"q":"' : 'ready"}',
          ...(buffered ? { buffered: true as const } : {}),
        },
        timing,
      );
    }
  } else {
    source.push(textDelta("answer"), {
      snapshotAt: start + 60,
      ...(mode === "provisional" ? { provisional: true as const } : {}),
    });
  }
  clock.mockReturnValue(start + 100);
  source.push({ type: "done", reason, message });
  source.end(message);
  const seen = [];
  for await (const event of stream) {
    if (event.type === "toolcall_delta" || event.type === "text_delta") {
      seen.push(event.delta);
    }
  }
  const parts = isTool ? ['{"q":"', 'ready"}'] : ["answer"];
  expect(seen).toEqual(reverse ? parts.toReversed() : parts);
  expect(await stream.result()).toBe(message);
  const exact = mode === "provisional" || mode === "live first";
  expect(await exportedTiming()).toEqual({
    first: exact ? 60 : undefined,
    bound: exact ? undefined : 60,
    generation: exact ? 40 : undefined,
  });
});

it.each(
  caseProduct({
    kind: ["live", "buffered", "replayed", "promoted"],
    order: ["earlier", "tie first", "tie second", "later"],
    reverse: [true, false],
  }),
)("output source order: $kind $order reversed=$reverse", async ({ kind, order, reverse }) => {
  const clock = producerClock();
  const tool: ToolCall = {
    type: "toolCall",
    id: "read-id",
    name: "read",
    arguments: { path: "here" },
  };
  const promoted = kind === "promoted";
  const reason = promoted ? "toolUse" : "stop";
  const message = makeAssistantMessageFixture({
    stopReason: reason,
    content: [
      promoted ? tool : { type: "text", text: "answer" },
      { type: "thinking", thinking: "live" },
    ],
  });
  const reasoning: AssistantMessageEvent = {
    type: "thinking_delta",
    contentIndex: 1,
    partial: message,
    delta: "live",
  };
  const other: AssistantMessageEvent = promoted
    ? { type: "toolcall_end", contentIndex: 0, partial: message, toolCall: tool }
    : {
        type: "text_delta",
        contentIndex: 0,
        delta: "answer",
        ...(kind === "buffered" ? { buffered: true as const } : {}),
      };
  const at = order === "earlier" ? 40 : order === "later" ? 80 : 60;
  const before = order === "earlier" || order === "tie first";
  const stream = await observeStream(
    () => ({
      result: async () => message,
      async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
        const events = before ? [other, reasoning] : [reasoning, other];
        for (const event of events) {
          clock.mockReturnValue(start + (event === reasoning ? 60 : at));
          if (event === other && (promoted || kind === "replayed")) {
            const trigger = { type: "done" };
            recordAssistantEventSnapshot(trigger, undefined);
            copyAssistantEventTimes(trigger, other, true);
          } else {
            recordAssistantEventSnapshot(event, undefined);
          }
        }
        clock.mockReturnValue(start + 100);
        yield* reverse ? events.toReversed() : events;
        yield { type: "done", reason, message };
      },
    }),
    openRouterModel,
    "arrival",
  );
  const seen = [];
  for await (const event of stream) {
    if (event.type !== "done") {
      seen.push(event);
    }
  }
  expect(seen).toEqual(before !== reverse ? [other, reasoning] : [reasoning, other]);
  expect(await stream.result()).toBe(message);
  const first = before ? (kind === "live" ? at : undefined) : 60;
  expect(await exportedTiming()).toEqual({
    first,
    bound: first === undefined ? at : undefined,
    generation: first === undefined ? undefined : 100 - first,
  });
});

it.each(
  caseProduct({
    schedule: ["immediate", "queued"],
    mode: [
      "live",
      "buffered",
      "multiple",
      "separator",
      "result only",
      "replay",
      "unmarked",
      "marked copy",
      "promote",
      "replay snapshot",
      "promote tied",
      "replay tied",
      "replay competing",
      "replay ordinal before",
      "replay ordinal after",
      "replay thinking end",
    ],
  }),
)("queued tool repair reasoning: $schedule / $mode", async ({ schedule, mode }) => {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const model = openRouterModel;
  const unmarked = mode === "unmarked";
  const markedCopy = mode === "marked copy";
  const deliveryTime = schedule === "queued" ? 500 : 100;
  const replay = mode.startsWith("replay");
  const promoted = mode.startsWith("promote");
  const tied = mode.endsWith(" tied");
  const ordinal = mode.startsWith("replay ordinal");
  const older = mode === "replay ordinal before";
  const competing = mode === "replay competing";
  const endOnly = mode === "replay thinking end";
  const plain: StreamFn = () => ({
    result: () => source.result(),
    async *[Symbol.asyncIterator]() {
      for await (const event of source) {
        yield markedCopy && event.type === "thinking_delta"
          ? { ...event, buffered: true as const }
          : { ...event };
      }
    },
  });
  const tracked: StreamFn = (_model, _ctx, options) => {
    const observation = providerRequestObservation.get(options);
    if (observation && ordinal) {
      observation.snapshotOrdinal = 1;
      observation.snapshot = { kind: "subsequent", timestamp: start + 60, projected: true };
    }
    if (observation && competing) {
      observation.retainedTextEndAt = start + 40;
    }
    return source;
  };
  const stream = await observeStream(
    wrapStreamFnPromoteStandaloneTextToolCalls(
      unmarked || markedCopy ? plain : tracked,
      new Set(["read"]),
    ),
    model,
    "repair",
  );
  const marker = promoted
    ? "<function=read>\n<parameter=path>\nhere\n</parameter>\n</function>"
    : replay
      ? "analysis"
      : "<function=read><parameter=path>pending";
  const pieces =
    mode === "multiple" || mode === "result only"
      ? ["still ", "thinking"]
      : mode === "separator"
        ? ["\n\n", "thinking"]
        : ["thinking"];
  const message = makeAssistantMessageFixture({
    stopReason: "stop",
    content: [
      { type: "text", text: replay ? "analysis is ordinary prose" : marker },
      { type: "thinking", thinking: pieces.join("") },
    ],
  });
  const seen: string[] = [];
  const drain = async () => {
    for await (const event of stream) {
      if (event.type === "thinking_end") {
        seen.push(event.content);
      }
      if (event.type === "thinking_delta") {
        if (unmarked || markedCopy) {
          expect(Boolean(event.buffered)).toBe(markedCopy);
        }
        seen.push(event.delta);
      }
      if (event.type === "text_delta" && !replay) {
        expect(event.delta).not.toContain(marker);
      }
    }
  };
  const reader = schedule === "immediate" ? drain() : undefined;
  clock.mockReturnValue(start + 20);
  source.push(textDelta(marker));
  for (const [i, delta] of pieces.entries()) {
    clock.mockReturnValue(start + 60 + i * 10);
    if (endOnly) {
      source.push({ type: "thinking_end", contentIndex: 1, partial: message, content: delta });
    } else {
      const reasoning = {
        type: "thinking_delta" as const,
        contentIndex: 1,
        partial: message,
        delta,
        ...(mode === "buffered" ? { buffered: true as const } : {}),
      };
      if (ordinal) {
        recordAssistantEventSnapshot(reasoning, undefined, false, undefined, older ? 1 : 0);
      }
      source.push(reasoning);
    }
  }
  clock.mockReturnValue(start + (tied ? 60 : 100));
  if (replay) {
    source.push(
      textDelta(" is ordinary prose"),
      ordinal || competing
        ? { snapshotAt: start + (ordinal ? 60 : 50) }
        : mode === "replay snapshot"
          ? { snapshotAt: start + 90 }
          : undefined,
    );
  }
  if (mode !== "result only") {
    source.push({ type: "done", reason: "stop", message });
  }
  source.end(message);
  if (!reader) {
    clock.mockReturnValue(start + 500);
  }
  await (reader ?? drain());
  expect(seen.join("")).toBe(pieces.join(""));
  expect((await stream.result()).content).toEqual([
    ...(replay
      ? [{ type: "text", text: "analysis is ordinary prose" }]
      : promoted
        ? [expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "here" } })]
        : []),
    { type: "thinking", thinking: pieces.join("") },
  ]);
  if (unmarked || markedCopy) {
    expect(await exportedTiming()).toEqual({
      first: unmarked ? deliveryTime : undefined,
      bound: markedCopy ? deliveryTime : undefined,
      generation: unmarked ? 0 : undefined,
    });
    return;
  }
  const first =
    competing || older || endOnly || mode === "buffered"
      ? undefined
      : mode === "separator"
        ? 70
        : 60;
  expect(await exportedTiming()).toEqual({
    first,
    bound: competing ? 40 : older || endOnly || mode === "buffered" ? 60 : undefined,
    generation: first === undefined ? undefined : (tied ? 60 : 100) - first,
  });
});

it.each(caseProduct({ space: [" ", "  ", "\t"], before: [true, false] }))(
  "queued argument whitespace: $space with prefix=$before",
  async ({ space, before }) => {
    const clock = producerClock();
    const source = createAssistantMessageEventStream();
    const model = openRouterModel;
    const stream = await observeStream(
      wrapStreamFnPromoteStandaloneTextToolCalls(() => source, new Set(["read"])),
      model,
      "whitespace",
    );
    const marker = "<function=read><parameter=path>pending";
    const inside = before && space !== "\t";
    const prefix = inside ? '{"path":"' : before ? '{"path":' : "";
    const tail = inside ? ["a", 'b"}'] : before ? ['"a', 'b"}'] : ['{"path":"a', 'b"}'];
    const tool: ToolCall = {
      type: "toolCall",
      id: "read-id",
      name: "read",
      arguments: { path: (inside ? space : "") + "ab" },
    };
    const message = makeAssistantMessageFixture({
      stopReason: "toolUse",
      content: [tool, { type: "text", text: marker }],
    });
    const push = (ms: number, delta: string) => {
      clock.mockReturnValue(start + ms);
      source.push({ type: "toolcall_delta", contentIndex: 0, partial: message, delta });
    };
    if (prefix) {
      push(20, prefix);
    }
    clock.mockReturnValue(start + 30);
    source.push({ type: "text_delta", contentIndex: 1, delta: marker });
    push(40, space);
    push(60, tail[0] ?? "");
    push(70, tail[1] ?? "");
    clock.mockReturnValue(start + 100);
    source.push({ type: "done", reason: "toolUse", message });
    source.end(message);
    const seen = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta") {
        seen.push(event.delta);
      }
    }
    expect(seen).toEqual([...(prefix ? [prefix] : []), space + tail.join("")]);
    expect((await stream.result()).content).toEqual([tool]);
    const first = before ? 20 : 60;
    expect(await exportedTiming()).toEqual({ first, generation: 100 - first, bound: undefined });
  },
);

it.each([
  "single",
  "whitespace",
  "identity",
  "decision",
  "shared 257",
  "unobserved 257",
  "implicit 257",
  "accepted whitespace",
  "prebuffered",
  "prebuffered mutable",
  "prebuffered external",
  "prebuffered unbound",
  "prebuffered singleton",
  "prebuffered merged",
  "prebuffered implicit",
  "trim each",
])("queued tool repair arguments: %s", async (mode) => {
  const whitespace = mode === "whitespace";
  const prebuffered = mode.startsWith("prebuffered");
  const external = mode === "prebuffered external";
  const unbound = mode === "prebuffered unbound";
  const mutable = mode === "prebuffered mutable" || external || unbound;
  const projected = prebuffered && !mutable && mode !== "prebuffered";
  const trim = mode === "trim each";
  const blank = mode === "accepted whitespace";
  const split =
    mode === "identity" || mode === "decision" || (prebuffered && !projected) || trim || blank;
  const many = mode.endsWith("257");
  const disabled = mode === "unobserved 257";
  if (disabled) {
    setDiagnosticsEnabledForProcess(false);
  }
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const gate = Promise.withResolvers<void>();
  const emitExternal = external ? nextTurn() : undefined;
  const repair = wrapStreamFnPromoteStandaloneTextToolCalls(
    async (_model, _context, options) => {
      const observation = providerRequestObservation.get(options);
      if (prebuffered) {
        if (!unbound) {
          setStreamTimingInterest(source, true);
        }
        await gate.promise;
      }
      if (observation && (split || projected)) {
        observation.admittedToolAt = () => tool;
      }
      return source;
    },
    new Set(["read"]),
  );
  const pending = observeStream(
    trim ? wrapStreamFnTrimToolCallNames(repair, new Set(["read"])) : repair,
    openRouterModel,
    "queued-tool",
  );
  if (!prebuffered) {
    await pending;
  }
  if (emitExternal) {
    await emitExternal;
  }
  const marker = "<function=read><parameter=path>pending";
  const tool: ToolCall = {
    type: "toolCall",
    id: trim ? " actual " : "actual",
    name: "read",
    arguments: { path: many ? "a".repeat(246) : "here" },
  };
  const message = makeAssistantMessageFixture({
    stopReason: "toolUse",
    content: [{ type: "text", text: marker }, tool],
  });
  clock.mockReturnValue(start + 20);
  source.push(textDelta(marker));
  clock.mockReturnValue(start + 40);
  const before = { ...tool, id: "before" };
  const original = makeAssistantMessageFixture({
    content: [{ type: "text", text: marker }, before],
  });
  if (mutable) {
    source.push(
      { type: "toolcall_delta", contentIndex: 1, partial: original, delta: '{"path":' },
      { toolAcceptance: { confirmed: true } },
    );
    original.content[1] = tool;
  } else if (split) {
    source.push(
      {
        type: "toolcall_delta",
        contentIndex: 1,
        partial: makeAssistantMessageFixture({
          content: [
            { type: "text", text: marker },
            { ...tool, id: mode === "identity" ? "before" : tool.id },
          ],
        }),
        delta: '{"path":',
      },
      { toolAcceptance: { confirmed: mode === "identity" } },
    );
  }
  if (whitespace) {
    source.push({
      type: "toolcall_delta",
      contentIndex: 1,
      partial: message,
      delta: "  ",
      buffered: true,
    });
  }
  const acceptedTiming = { toolAcceptance: { confirmed: true } };
  if (trim || blank) {
    clock.mockReturnValue(start + 50);
    source.push(
      {
        type: "toolcall_delta",
        contentIndex: 1,
        partial: trim
          ? makeAssistantMessageFixture({
              content: [
                { type: "text", text: marker },
                { ...tool, id: "before" },
              ],
            })
          : message,
        delta: trim ? '"he' : "  ",
      },
      acceptedTiming,
    );
  }
  clock.mockReturnValue(start + 60);
  const raw = JSON.stringify(tool.arguments);
  const fragments =
    mode === "prebuffered merged"
      ? ['{"path":', '"here"}']
      : many
        ? Array.from(raw)
        : [trim ? 're"}' : split ? '"here"}' : raw];
  if (many) {
    expect(fragments).toHaveLength(257);
  }
  const timing =
    split || (many && mode !== "implicit 257") || (projected && mode !== "prebuffered implicit")
      ? acceptedTiming
      : undefined;
  for (const delta of fragments) {
    source.push(
      { type: "toolcall_delta", contentIndex: 1, partial: projected ? original : message, delta },
      timing,
    );
  }
  clock.mockReturnValue(start + 100);
  source.push({ type: "done", reason: "toolUse", message });
  source.end(message);
  gate.resolve();
  const stream = await pending;
  const deltas = [];
  for await (const event of stream) {
    if (event.type === "toolcall_delta") {
      deltas.push(event.delta);
    }
  }
  expect(deltas).toEqual([blank ? '{"path":  "here"}' : (whitespace ? "  " : "") + raw]);
  if (trim) {
    expect(tool.id).toBe("actual");
  }
  expect((await stream.result()).content).toEqual([tool]);
  expect(await exportedTiming(disabled)).toEqual(
    disabled ? undefined : projected || unbound ? boundedTiming(100) : liveTiming(60, 40),
  );
});

it.each(["replaced", "renamed", "intermediate"])("runner identity transition: %s", async (mode) => {
  const clock = producerClock();
  const source = createAssistantMessageEventStream();
  const tool: ToolCall = {
    type: "toolCall",
    name: "read",
    id: "reused",
    arguments: { q: "ready" },
    async: true,
  };
  const prior = makeAssistantMessageFixture({ stopReason: "toolUse", content: [{ ...tool }] });
  const message = makeAssistantMessageFixture({
    stopReason: "length",
    content: [tool, { type: "text", text: "live" }],
  });
  const stream = await wrapStreamFnWithDiagnosticModelCallEvents(
    wrapStreamFnTrimToolCallNames(
      (_m, _c, options) => {
        const observation = providerRequestObservation.get(options);
        if (observation) {
          observation.admittedToolAt = () => tool;
          observation.allowsToolTiming = () => true;
        }
        return source;
      },
      new Set(["read"]),
    ),
    callContext(openRouterModel, "transition"),
  )(openRouterModel, { messages: [prior] });
  const reader = stream[Symbol.asyncIterator]();
  const intermediate = mode === "intermediate";
  if (intermediate) {
    tool.id = "new";
    tool.name = " read ";
    message.content.unshift({ type: "text", text: "" });
  }
  source.push({ type: "start", partial: message });
  if (intermediate) {
    await reader.next();
    expect(tool.name).toBe("read");
    expect(tool.id).toBe("new");
  }
  if (mode === "renamed") {
    await reader.next();
    expect(tool.id).not.toBe("reused");
    tool.name = " read ";
  }
  clock.mockReturnValue(start + 60);
  source.push(
    {
      type: "toolcall_delta",
      contentIndex: intermediate ? 1 : 0,
      partial: message,
      delta: JSON.stringify(tool.arguments),
    },
    { toolAcceptance: { confirmed: true } },
  );
  if (intermediate) {
    message.content[0] = { ...tool, arguments: { q: "other" } };
  }
  if (mode === "replaced") {
    await reader.next();
    expect(tool.id).not.toBe("reused");
    tool.id = "replacement";
  }
  expect((await reader.next()).value).toMatchObject({ type: "toolcall_delta" });
  clock.mockReturnValue(start + 80);
  source.push({ type: "text_delta", contentIndex: intermediate ? 2 : 1, delta: "live" });
  clock.mockReturnValue(start + 100);
  source.push({ type: "done", reason: "length", message });
  source.end(message);
  while (!(await reader.next()).done) {}
  expect((await stream.result()).content[intermediate ? 1 : 0]).toMatchObject({
    name: "read",
    id: mode === "replaced" ? "replacement" : expect.stringMatching(/^call_/u),
  });
  const first = mode === "replaced" ? 80 : 60;
  expect(await exportedTiming()).toEqual({ first, bound: undefined, generation: 100 - first });
});

type RunnerWireExit = {
  ending: string;
  frames: (tool: { arguments: string }, output: unknown[], nextIndex: number) => unknown[];
  expectedError?: string;
  expectedCode?: string;
  eof?: boolean;
};
const incompleteExit =
  (reason: string): RunnerWireExit["frames"] =>
  (_tool, output) => [
    {
      type: "response.incomplete",
      response: { id: "response", status: "incomplete", incomplete_details: { reason }, output },
    },
  ];
const runnerLimit: RunnerWireExit = {
  ending: "limit",
  frames: incompleteExit("max_output_tokens"),
};
const rejectedWire = { code: "server_error", message: "explicit rejection" };
const runnerRejected: RunnerWireExit = {
  ending: "failed",
  frames: () => [failedResponse("response", "rejected response")],
  expectedError: "rejected response",
};
const runnerFailures: RunnerWireExit[] = [
  runnerRejected,
  {
    ending: "provider frame",
    frames: () => [{ type: "error", ...rejectedWire }],
    expectedError: "explicit rejection",
  },
  {
    ending: "nested error",
    frames: () => [{ type: "error", error: rejectedWire }],
    expectedError: "explicit rejection",
  },
  {
    ending: "connection loss",
    frames: () => {
      throw new Error("socket disconnected");
    },
    expectedError: "socket disconnected",
    eof: true,
  },
  { ending: "filtered", frames: incompleteExit("content_filter") },
  { ending: "deadline", frames: incompleteExit("reasoning_deadline_exceeded") },
  { ending: "eof", frames: () => [], expectedError: "before a terminal response event", eof: true },
  {
    ending: "malformed sibling",
    frames: (tool, _output, index) => [
      responseItem(
        "done",
        { ...tool, id: "invalid", call_id: "invalid", arguments: '{"q":' },
        index,
      ),
    ],
    expectedCode: "malformed_tool_call_arguments",
  },
  {
    ending: "missing identity",
    frames: (tool) => [
      {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          name: "read",
          arguments: tool.arguments,
          status: "completed",
        },
      },
    ],
    expectedError: "without an output identity",
  },
];
type RunnerScenario = {
  name: string;
  asyncTool?: boolean;
  seeded?: boolean;
  text?: "live" | "snapshot";
  before?: boolean;
  alias?: "ordinary" | "collision";
  reused?: boolean;
  mixed?: boolean;
  incomplete?: boolean;
  duplicate?: boolean;
  delivery?: "no start" | "failed commit";
  exit?: RunnerWireExit;
};
const runnerScenarios: RunnerScenario[] = [
  { name: "ordinary call has no authority" },
  { name: "failed response with only an ordinary call", exit: runnerRejected },
  { name: "validated async call", asyncTool: true },
  { name: "seeded async call", asyncTool: true, seeded: true },
  { name: "live text before async validation", asyncTool: true, before: true, text: "live" },
  { name: "live text after ordinary validation", text: "live" },
  { name: "snapshot after ordinary validation", text: "snapshot" },
  { name: "OpenCode payload alias round trip", asyncTool: true, alias: "ordinary", text: "live" },
  {
    name: "OpenCode alias collision",
    asyncTool: true,
    seeded: true,
    alias: "collision",
    text: "live",
  },
  { name: "reused id is rewritten before commit", asyncTool: true, reused: true, text: "live" },
  { name: "reused ordinary id never executes", seeded: true, reused: true },
  { name: "incomplete call after async commit", asyncTool: true, incomplete: true },
  { name: "failed response retains earlier text", incomplete: true, text: "live" },
  {
    name: "failed response retains earlier snapshot",
    incomplete: true,
    seeded: true,
    text: "snapshot",
  },
  { name: "async call before ordinary sibling", asyncTool: true, mixed: true },
  { name: "ordinary call before async sibling", seeded: true, mixed: true },
  { name: "incomplete item after siblings", incomplete: true, mixed: true },
  {
    name: "missing start prevents admission",
    asyncTool: true,
    incomplete: true,
    delivery: "no start",
  },
  {
    name: "failed commit prevents admission",
    asyncTool: true,
    incomplete: true,
    seeded: true,
    delivery: "failed commit",
  },
  {
    name: "duplicate admitted id before failure",
    asyncTool: true,
    incomplete: true,
    duplicate: true,
  },
  { name: "duplicate admitted id before limit", asyncTool: true, seeded: true, duplicate: true },
  ...runnerFailures.map((exit) => ({
    name: "committed async call then " + exit.ending,
    asyncTool: true,
    text: "live" as const,
    exit,
  })),
  ...runnerFailures
    .filter((exit) => exit.ending === "malformed sibling" || exit.ending === "eof")
    .map((exit) => ({
      name: "unadmitted seed then " + exit.ending,
      mixed: true,
      seeded: true,
      exit,
    })),
];
it.each(runnerScenarios)(
  "Responses runner admission: $name",
  async ({
    asyncTool = false,
    seeded = false,
    text,
    before,
    alias,
    reused,
    mixed,
    incomplete,
    duplicate,
    delivery,
    exit = runnerLimit,
  }) => {
    const undelivered = delivery === "no start",
      failedDelivery = delivery === "failed commit";
    const failed = Boolean(incomplete) || exit !== runnerLimit;
    const { eof } = exit;
    const textSeed = text === "snapshot";
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const model = makeProviderModelFixture({
      api: "openai-responses",
      provider: "synthetic",
      id: "fixture",
      baseUrl: "https://example.test/v1",
    });
    const tool = {
      type: "function_call",
      id: "t",
      call_id: "call",
      name: "read",
      arguments: '{"q":"ready"}',
      async: asyncTool,
      status: "completed",
    };
    const sibling = { ...tool, id: "sibling", call_id: "sibling", async: !asyncTool };
    const answer = responseMessage("m", ["visible"]);
    const prior: ToolCall = {
      type: "toolCall",
      id: "call|t",
      name: "read",
      arguments: { q: "first" },
      async: true,
    };
    async function* wire() {
      if (duplicate) {
        message.content.push(prior);
      }
      now = start + 30;
      yield responseItem("added", {
        ...tool,
        arguments: seeded ? tool.arguments : "",
        status: "in_progress",
      });
      if (!seeded) {
        now = start + 60;
        yield {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: "t",
          delta: tool.arguments,
        };
      }
      if (duplicate) {
        now = start + 65;
        source.push({ type: "toolcall_end", contentIndex: 0, partial: message, toolCall: prior });
      }
      if (!before) {
        now = start + 70;
        yield responseItem("done", tool);
      }
      if (text) {
        now = start + 80;
        yield responseItem(
          "added",
          {
            ...answer,
            content: textSeed ? [outputText("vis")] : [],
          },
          1,
        );
        if (textSeed) {
          now = start + 85;
        }
        yield responseText("delta", "m", textSeed ? "ible" : "visible", 0, 1);
        yield responseItem("done", answer, 1);
      }
      if (before) {
        now = start + 90;
        yield responseItem("done", tool);
      }
      if (mixed) {
        now = start + 75;
        yield responseItem("added", { ...sibling, status: "in_progress" }, 1);
        now = start + 90;
        yield responseItem("done", sibling, 1);
      }
      if (incomplete) {
        now = start + 95;
        const output_index = text || mixed ? 2 : 1;
        yield responseItem(
          "added",
          {
            ...tool,
            id: "cut",
            call_id: "cut",
            arguments: "",
            async: false,
            status: "in_progress",
          },
          output_index,
        );
        yield {
          type: "response.function_call_arguments.delta",
          output_index,
          item_id: "cut",
          delta: '{"q":',
        };
      }
      now = start + 100;
      yield* exit.frames(
        tool,
        text ? [tool, answer] : mixed ? [tool, sibling] : [tool],
        text || mixed ? 2 : 1,
      );
    }
    const source = createAssistantMessageEventStream();
    const message = emptyResponse();
    const base: StreamFn = async (_model, _ctx, options) => {
      if (alias) {
        const payload = {
          tools: [
            { type: "function", name: "web_search" },
            ...(alias === "collision" ? [{ type: "function", name: "openclaw_web_search" }] : []),
          ],
        };
        await options?.onPayload?.(payload, _model);
        tool.name = payload.tools[0]!.name;
        expect(tool.name).toBe(
          alias === "collision" ? "openclaw_web_search_2" : "openclaw_web_search",
        );
      }

      if (!undelivered) {
        source.push({ type: "start", partial: message });
      }
      try {
        const { terminalAt } = await processResponsesStream(wire(), message, source, model, {
          requestObservation: providerRequestObservation.get(options),
          asyncToolExecution: true,
        });
        finalizeTransportStream({ stream: source, output: message, terminalAt });
      } catch (error) {
        failTransportStream({ stream: source, output: message, error });
      }
      return source;
    };
    const invoke = wrapStreamFnWithDiagnosticModelCallEvents(
      reused
        ? wrapStreamFnTrimToolCallNames(base, new Set(["read"]))
        : alias
          ? createOpenCodeResponsesStreamWrapper({
              provider: "opencode",
              modelId: model.id,
              streamFn: base,
            })
          : base,
      callContext(model, "limit", "model-call"),
    );
    const delivered: ToolCall[] = [];
    const committed: AssistantHistoryMessage[] = [];
    const executions: string[][] = [];
    const run = streamAgentResponse(
      { systemPrompt: "", messages: [] },
      {
        model,
        convertToLlm: () =>
          reused ? [makeAssistantMessageFixture({ stopReason: "toolUse", content: [prior] })] : [],
      },
      undefined,
      (event) => {
        if (
          event.type === "message_update" &&
          event.assistantMessageEvent.type === "toolcall_end"
        ) {
          delivered.push(event.assistantMessageEvent.toolCall);
        }
        if (event.type === "message_end" && event.message.role === "assistant") {
          if (failedDelivery) {
            throw new Error("delivery failed");
          }
          committed.push(event.message);
        }
      },
      [],
      async (fragment, calls) => {
        expect(committed).toContain(fragment);
        if (alias) {
          expect(calls.map((call) => call.name)).toEqual(["web_search"]);
        }
        executions.push(calls.map((call) => call.id));
        return { messages: [], terminalToolCallIds: [], steeringMessages: [], terminate: false };
      },
      (fragment) => fragment,
      invoke,
    );
    if (failedDelivery) {
      await expect(run).rejects.toThrow("delivery failed");
    } else {
      await run;
    }
    const result = await source.result();
    expect(result.stopReason).toBe(failed ? "error" : "length");
    if (exit.expectedError) {
      expect(result.errorMessage).toContain(exit.expectedError);
    }
    if (exit.expectedCode) {
      expect(result.errorCode).toBe(exit.expectedCode);
    }
    if (incomplete) {
      expect(result.errorCode).toBe("incomplete_tool_call");
    }
    const expectedId = reused ? delivered[0]?.id : "call|t";
    if (reused) {
      expect(expectedId).toMatch(/^call_[a-f0-9]{24}$/u);
      expect(delivered[0]?.name).toBe("read");
      expect(prior.id).toBe("call|t");
    }
    expect(executions).toEqual(asyncTool && !undelivered && !failedDelivery ? [[expectedId]] : []);
    if (duplicate) {
      expect(delivered.map((call) => [call.id, call.arguments])).toEqual([
        ["call|t", { q: "first" }],
        ["call|t", { q: "ready" }],
      ]);
      expect(committed[0]?.content).toEqual([prior]);
      expect(await exportedTiming()).toEqual(boundedTiming(65));
      return;
    }
    if (undelivered || failedDelivery) {
      expect(delivered).toHaveLength(failedDelivery ? 1 : 0);
      expect(result.content).toMatchObject([
        { type: "toolCall", id: "call|t" },
        { type: "toolCall", id: "cut|cut" },
      ]);
      expect(await exportedTiming()).toEqual({
        first: undefined,
        bound: undefined,
        generation: undefined,
      });
      return;
    }
    expect(
      committed.flatMap((fragment) =>
        fragment.content.filter((block) => block.type === "toolCall").map((block) => block.id),
      ),
    ).toEqual(asyncTool ? [expectedId] : mixed && !failed ? ["sibling|sibling"] : []);
    expect(delivered).toMatchObject([
      { type: "toolCall", arguments: { q: "ready" } },
      ...(mixed ? [{ type: "toolCall", id: "sibling|sibling", arguments: { q: "ready" } }] : []),
    ]);
    expect(delivered[0]?.async === true).toBe(asyncTool);
    if (alias) {
      expect(delivered[0]?.name).toBe("web_search");
    }
    expect(result.content).toMatchObject([
      ...(alias ? delivered.map((call) => ({ ...call, name: tool.name })) : delivered),
      ...(text ? [{ type: "text", text: "visible" }] : []),
      ...(incomplete ? [{ type: "toolCall", id: "cut|cut" }] : []),
    ]);
    if (eof) {
      expect(await exportedTiming()).toEqual(boundedTiming(seeded ? 30 : 60));
      return;
    }
    if (mixed && !asyncTool) {
      expect(await exportedTiming()).toEqual(boundedTiming(failed ? undefined : 75));
      return;
    }
    const first = asyncTool
      ? seeded || failed
        ? undefined
        : 60
      : text && !textSeed
        ? 80
        : undefined;
    expect(await exportedTiming()).toEqual({
      first,
      generation: first === undefined || failed ? undefined : 100 - first,
      bound: asyncTool ? (seeded ? 30 : failed ? 60 : undefined) : textSeed ? 80 : undefined,
    });
  },
);

it.each([
  { boundary: "item", later: false, suffix: "", delivered: "" },
  { boundary: "response", later: false, suffix: "!", delivered: "A!" },
  { boundary: "response", later: true, suffix: "!", delivered: "" },
])(
  "Responses retains only the original seed range on a repeated append: $boundary later=$later",
  async ({ boundary, later, suffix, delivered: expectedDelivery }) => {
    const clock = producerClock();
    const response = await observeResponses("duplicate", [drop(/x/g), drop("A")]);
    const { stream } = response;
    const item = (text: string) => responseMessage("m", [text]);
    async function* wire() {
      clock.mockReturnValue(start + 20);
      yield responseItem("added", item(later ? "x" : "A"));
      if (later) {
        clock.mockReturnValue(start + 30);
        yield responseText("delta", "m", "x");
        clock.mockReturnValue(start + 50);
        yield responsePart("m", item("A").content[0], 1);
      }
      clock.mockReturnValue(start + 80);
      yield responseText("delta", "m", "A", later ? 1 : 0);
      const completed = item("AA" + suffix);
      if (later) {
        completed.content.unshift(...item("xx").content);
      }
      clock.mockReturnValue(start + 100);
      if (boundary === "item") {
        yield responseItem("done", completed);
      }
      yield completedResponse([completed]);
    }
    await finishResponses(wire(), response);
    const delivered = await collectText(stream, "text_delta");
    expect((await stream.result()).content).toMatchObject([{ type: "text", text: "A" + suffix }]);
    expect(delivered.join("")).toBe(expectedDelivery);
    expect(await exportedTiming()).toEqual(boundedTiming(100));
  },
);

type RawReply = {
  name: string;
  frames: TimedResponse[];
  settled: unknown;
  rules: TextRules;
  boundary: "item" | "response";
  delivery: string | [];
  text: string;
  timing: Timing;
  thought?: true;
};

const initialText = (...parts: string[]): TimedResponse => [
  20,
  responseItem("added", responseMessage("m", parts)),
];
const rawPart = (ms: number, index: number, text: string): TimedResponse => [
  ms,
  responsePart("m", outputText(text), index),
];
const rawDelta = (text: string, index = 0): TimedResponse => [
  60,
  responseText("delta", "m", text, index),
];
const revisedPart = (text: string, index = 0): TimedResponse => [
  60,
  responseText("done", "m", text, index),
];
const textReply = (...parts: string[]) => responseMessage("m", parts);
const withheld = "draft:internal",
  publicDraft = "draft public\n";
const relocated = textReply("draft answer\ndra", "ft:int", "ernal");
const shiftedSeed = [initialText("draft"), rawDelta(":internal")];
const acceptedThought: TimedResponse[] = [
  [40, responseItem("added", readyThought, 1)],
  [50, responseItem("done", readyThought, 1)],
];
const rawReplies: RawReply[] = [
  {
    name: "hidden relocated raw range cannot transfer its timestamp to an equal visible prefix",
    frames: shiftedSeed,
    settled: relocated,
    rules: [drop(withheld)],
    boundary: "item",
    delivery: ":internal",
    text: "draft answer\n",
    timing: liveTiming(60, 40),
  },
  {
    name: "the actual relocated range retains its producer time across split parts",
    frames: shiftedSeed,
    settled: relocated,
    rules: [drop("draft answer\n")],
    boundary: "response",
    delivery: ":internal",
    text: withheld,
    timing: boundedTiming(20),
  },
  {
    name: "trimmed surviving seed can be recovered after a provider rewrite",
    frames: [initialText("[tag]answer"), rawDelta("!")],
    settled: textReply("(answer!)"),
    rules: [drop("[tag]")],
    boundary: "item",
    delivery: "!",
    text: "(answer!)",
    timing: boundedTiming(20),
  },
  {
    name: "dropping the earlier fragment leaves the appended occurrence live",
    frames: [initialText("[tag]answer"), rawDelta("/answer")],
    settled: textReply("/answer!"),
    rules: [drop("[tag]")],
    boundary: "response",
    delivery: "/answer!",
    text: "/answer!",
    timing: liveTiming(60, 40),
  },
  {
    name: "equal compacted siblings keep independent arrival times",
    frames: [initialText("hide:", "OK"), rawPart(80, 2, "OK")],
    settled: textReply("hide:OK", "OK", "."),
    rules: [drop("hide:OK")],
    boundary: "item",
    delivery: [],
    text: "OK.",
    timing: boundedTiming(80),
  },
  {
    name: "ambiguous relocated copies do not prove either source",
    frames: [initialText(), rawPart(20, 0, "draft")],
    settled: textReply("Final: draft / draft"),
    rules: [drop(" / draft")],
    boundary: "response",
    delivery: "Final: draft",
    text: "Final: draft",
    timing: boundedTiming(100),
  },
  {
    name: "terminal refusal is not a second output-text occurrence",
    frames: [initialText("answer")],
    settled: {
      ...textReply("Reply: answer"),
      content: [outputText("Reply: answer"), { type: "refusal", refusal: "answer" }],
    },
    rules: [drop("Reply: ")],
    boundary: "response",
    delivery: "answeranswer",
    text: "answeranswer",
    timing: boundedTiming(20),
  },
  {
    name: "reordered truncated original stays distinct from the discarded live suffix",
    frames: [initialText("answer"), rawDelta("!"), rawPart(80, 1, "Header")],
    settled: textReply("Header", "answer"),
    rules: [drop(/Header|!/gu)],
    boundary: "item",
    delivery: "",
    text: "answer",
    timing: boundedTiming(20),
  },
  {
    name: "sparse content part completion timestamps its own text",
    frames: [
      initialText(),
      [
        60,
        {
          type: "response.content_part.done",
          output_index: 0,
          item_id: "m",
          content_index: 1,
          part: outputText("answer"),
        },
      ],
    ],
    settled: textReply("header", "answer"),
    rules: [drop("header")],
    boundary: "item",
    delivery: "",
    text: "answer",
    timing: boundedTiming(60),
  },
  {
    name: "delta to an earlier part leaves the visible sibling's time intact",
    frames: [initialText("draft"), rawPart(40, 1, "footer"), rawDelta(":internal", 0)],
    settled: textReply(publicDraft, withheld, "footer"),
    rules: [drop(withheld)],
    boundary: "item",
    delivery: ":internal",
    text: "draft public\nfooter",
    timing: boundedTiming(40),
  },
  {
    name: "revision replacing the seed owns only its own raw bytes",
    frames: [initialText(withheld), revisedPart("draft:int")],
    settled: textReply("draft:int", withheld),
    rules: [drop(/draft:internal$/u)],
    boundary: "response",
    delivery: "draft:int",
    text: "draft:int",
    timing: boundedTiming(60),
  },
  {
    name: "clearing the original before a sibling copy prevents backdating",
    frames: [initialText("draft"), revisedPart(""), rawPart(80, 1, "draft")],
    settled: textReply("header", "draft"),
    rules: [drop("header")],
    boundary: "item",
    delivery: [],
    text: "draft",
    timing: boundedTiming(80),
  },
  {
    name: "same-index reinitialization does not assign old time to new live copy",
    frames: [initialText("A"), rawPart(40, 0, ""), rawDelta("A:tail")],
    settled: textReply("A", "A:tail"),
    rules: [drop("A")],
    boundary: "response",
    delivery: ":tail",
    text: "A:tail",
    timing: liveTiming(60, 40),
  },
  {
    name: "confirmed sibling survives a later cleared provisional part",
    frames: [initialText("draft"), ...acceptedThought, revisedPart("")],
    settled: textReply("header", "draft"),
    rules: [drop("header")],
    boundary: "item",
    delivery: [],
    text: "draft",
    timing: boundedTiming(40),
    thought: true,
  },
  {
    name: "nonmatching raw replacement cannot acquire the original time by projecting to the same text",
    frames: [initialText("draft")],
    settled: textReply("placeholder"),
    rules: [replace("placeholder", "draft")],
    boundary: "response",
    delivery: "draft",
    text: "draft",
    timing: boundedTiming(100),
  },
  {
    name: "stronger source with competing neighbors is selected before projection",
    frames: [initialText("old\n", "draft"), rawDelta(":internal", 1)],
    settled: textReply("new\n", publicDraft, "draft:int"),
    rules: [drop("draft:int")],
    boundary: "response",
    delivery: ":internal",
    text: "new\ndraft public\n",
    timing: liveTiming(60, 40),
  },
  {
    name: "source edge overlapping its own live suffix cannot claim the terminal copy",
    frames: [initialText("draft"), rawDelta(":internal draft answer")],
    settled: textReply("draft", " answer"),
    rules: [drop("unused")],
    boundary: "item",
    delivery: ":internal draft answer",
    text: "draft answer",
    timing: liveTiming(60, 40),
  },
];

it.each(rawReplies)(
  "Responses reconciles raw evidence before projecting: $name",
  async ({ frames, settled, rules, boundary, delivery, text, timing, thought }) => {
    const clock = producerClock();
    const response = await observeResponses("raw-reply", rules);
    const wire: TimedResponse[] = [...frames];
    if (boundary === "item") {
      wire.push([100, responseItem("done", settled)]);
    }
    wire.push([100, completedResponse(thought ? [settled, readyThought] : [settled])]);
    await finishResponses(wireAt(clock, wire), response);
    const deltas = await collectText(response.stream, "text_delta");
    if (typeof delivery === "string") {
      expect(deltas.join("")).toBe(delivery);
    } else {
      expect(deltas).toEqual(delivery);
    }
    const reply = await response.stream.result();
    expect(reply.stopReason).toBe("stop");
    expect(reply.content).toMatchObject([
      { type: "text", text },
      ...(thought ? [{ type: "thinking", thinking: "considering" }] : []),
    ]);
    expect(await exportedTiming()).toEqual(timing);
  },
);

type ReplayReply = {
  name: string;
  reader: "immediate" | "queued";
  boundary: "item" | "terminal";
  appends: Array<[number, string]>;
  rules: TextRules;
  accepted: string;
  text: string;
  delivery: string;
  timing: Timing;
  oneDelivery?: true;
};
const draftReady = "DRAFTxReady";
const replayReplies: ReplayReply[] = [
  {
    name: "joining halves of different code points depends on both arrivals",
    reader: "queued",
    boundary: "item",
    appends: [
      [60, "😀"],
      [70, "😀"],
    ],
    rules: [drop("DRAFTx"), replace(/^(.).+(.)$/, "$1$2")],
    accepted: "DRAFTx😀😀",
    text: "😀",
    delivery: "😀",
    timing: boundedTiming(70),
    oneDelivery: true,
  },
  {
    name: "retaining a whole code point can use the first arrival",
    reader: "queued",
    boundary: "terminal",
    appends: [
      [60, "😀"],
      [70, "😀"],
    ],
    rules: [drop("DRAFTx"), replace(/^(.).$/u, "$1")],
    accepted: "DRAFTx😀😀",
    text: "😀",
    delivery: "😀",
    timing: liveTiming(60, 40),
    oneDelivery: true,
  },
  {
    name: "hidden replay leaves the fresh delta exact",
    reader: "immediate",
    boundary: "item",
    appends: [[60, "Ready"]],
    rules: [drop("DRAFTx")],
    accepted: draftReady,
    text: "Ready",
    delivery: "Ready",
    timing: liveTiming(60, 40),
  },
  {
    name: "retained replay is an upper bound",
    reader: "queued",
    boundary: "terminal",
    appends: [[60, "Ready"]],
    rules: [],
    accepted: draftReady,
    text: draftReady,
    delivery: draftReady,
    timing: boundedTiming(50),
  },
  {
    name: "terminal replacement rejects replay but cannot retract its delivery",
    reader: "immediate",
    boundary: "terminal",
    appends: [[60, "Ready"]],
    rules: [],
    accepted: "Ready",
    text: "Ready",
    delivery: draftReady,
    timing: liveTiming(60, 40),
  },
  {
    name: "queued reader receives the draft despite the replaced final item",
    reader: "queued",
    boundary: "item",
    appends: [[60, "Ready"]],
    rules: [],
    accepted: "Ready",
    text: "Ready",
    delivery: draftReady,
    timing: liveTiming(60, 40),
  },
  {
    name: "hiding the complete replay and live reply yields no timing",
    reader: "queued",
    boundary: "item",
    appends: [[60, "Ready"]],
    rules: [drop(draftReady)],
    accepted: draftReady,
    text: "",
    delivery: "",
    timing: boundedTiming(undefined),
  },
  {
    name: "rewriting replay and live together gives a bound at the last contributing arrival",
    reader: "queued",
    boundary: "terminal",
    appends: [[60, "Ready"]],
    rules: [replace(draftReady, "Changed")],
    accepted: draftReady,
    text: "Changed",
    delivery: "Changed",
    timing: boundedTiming(60),
  },
  {
    name: "removed live append cannot start generation",
    reader: "immediate",
    boundary: "item",
    appends: [
      [60, "X"],
      [70, "Ready"],
    ],
    rules: [drop(/[XY]/g)],
    accepted: "Ready",
    text: "Ready",
    delivery: draftReady,
    timing: liveTiming(70, 30),
  },
];
it.each(replayReplies)(
  "Responses replay handoff: $name",
  async ({ reader, boundary, appends, rules, accepted, text, delivery, timing, oneDelivery }) => {
    const clock = producerClock();
    const response = await observeResponses("replay", [drop("DRAFTy"), ...rules]);
    const { read, received } = textDeltaReader(response.stream);
    const prior = responseMessage("prior", "DRAFTy"),
      done = responseMessage("next", accepted);
    async function* wire() {
      clock.mockReturnValue(start + 20);
      yield responseItem("added", responseMessage("prior"));
      yield responseItem("done", prior);
      yield responseItem("added", responseMessage("next"), 1);
      const replayPieces: Array<[number, string]> = [
        [40, "DRAFT"],
        [50, "x"],
      ];
      for (const [ms, value] of [...replayPieces, ...appends]) {
        clock.mockReturnValue(start + ms);
        yield responseText("delta", "next", value, 0, 1);
        if (reader === "immediate" && ms >= 50) {
          expect(await read()).toBe(true);
        }
      }
      if (boundary === "item") {
        clock.mockReturnValue(start + 90);
        yield responseItem("done", done, 1);
      }
      clock.mockReturnValue(start + 100);
      yield completedResponse([prior, done]);
    }
    await finishResponses(wire(), response);
    while (await read()) {}
    expect(received.join("")).toBe(delivery);
    if (oneDelivery) {
      expect(received).toEqual([delivery]);
    }
    expect((await response.stream.result()).content).toMatchObject([
      { type: "text", text: "" },
      { type: "text", text },
    ]);
    expect(await exportedTiming()).toEqual(timing);
  },
);

type SnapshotReply = {
  name: string;
  frames: TimedResponse[];
  expected: Array<{ type: "text"; text: string } | { type: "thinking"; thinking: string }>;
  nonemptyThinking?: string[];
  timing: Timing;
};
const rawReason = (id: string, text: string) => responseSeed("reasoning", id, text);
const reasonDone = (item_id: string, text: string) => ({
  type: "response.reasoning_text.done",
  output_index: 0,
  item_id,
  content_index: 0,
  text,
});
const textBlock = (text: string) => ({ type: "text" as const, text });
const thoughtBlock = (thinking: string) => ({ type: "thinking" as const, thinking });
const ordinarySeed: SnapshotReply[] = [
  {
    name: "changed item ID rejects matching raw bytes",
    frames: [
      initialText("draft"),
      [100, responseItem("done", responseMessage("other", "draft"))],
      [100, completedResponse([responseMessage("other", "draft")])],
    ],
    expected: [textBlock("draft")],
    timing: boundedTiming(100),
  },
  {
    name: "part completion from another ID does not seed this message",
    frames: [
      initialText(),
      [20, responseText("done", "other", "draft")],
      [100, completedResponse([textReply("draft")])],
    ],
    expected: [textBlock("draft")],
    timing: boundedTiming(100),
  },
  {
    name: "omission with no independently accepted output produces no timing",
    frames: [initialText("draft"), [100, completedResponse([])]],
    expected: [textBlock("")],
    timing: boundedTiming(undefined),
  },
  {
    name: "later reasoning snapshot supersedes the old one",
    frames: [
      [20, responseItem("added", rawReason("m", "draft"))],
      [70, reasonDone("m", "later")],
      [100, responseItem("done", rawReason("m", "later"))],
      [100, completedResponse([rawReason("m", "later")])],
    ],
    expected: [thoughtBlock("later")],
    timing: boundedTiming(70),
  },
  {
    name: "terminal-only reasoning signature is not delivered as thinking",
    frames: [
      [20, responseItem("added", rawReason("m", ""))],
      [20, reasonDone("m", "draft")],
      [100, completedResponse([rawReason("m", "draft")])],
    ],
    expected: [thoughtBlock("")],
    nonemptyThinking: [],
    timing: boundedTiming(undefined),
  },
];
it.each(ordinarySeed)(
  "Responses snapshot identity: $name",
  async ({ frames, expected, nonemptyThinking, timing }) => {
    const clock = producerClock(),
      response = await observePreview();
    await finishResponses(wireAt(clock, frames), response);
    const thoughts = [];
    for await (const event of response.stream) {
      const thought =
        event.type === "thinking_delta"
          ? event.delta
          : event.type === "thinking_end"
            ? event.content
            : "";
      if (thought) {
        thoughts.push(thought);
      }
    }
    if (nonemptyThinking) {
      expect(thoughts).toEqual(nonemptyThinking);
    }
    const reply = await response.stream.result();
    expect(reply.stopReason).toBe("stop");
    expect(reply.content).toMatchObject(expected);
    expect(await exportedTiming()).toEqual(timing);
  },
);

it.each([
  { name: "missing content part", event: { type: "response.content_part.done" } },
  { name: "null content part", event: { type: "response.content_part.done", part: null } },
  {
    name: "non-string completed text",
    event: { type: "response.output_text.done", text: { value: "answer" } },
  },
  { name: "non-string refusal", event: { type: "response.refusal.done", refusal: 123 } },
])("invalid Responses preview does not timestamp the terminal answer: $name", async ({ event }) => {
  const clock = producerClock(),
    response = await observePreview();
  await finishResponses(
    wireAt(clock, [
      initialText(),
      [20, { ...event, item_id: "m", output_index: 0, content_index: 0 }],
      [100, completedResponse([textReply("answer")])],
    ]),
    response,
  );
  for await (const _ of response.stream) {
  }
  expect((await response.stream.result()).content).toMatchObject([textBlock("answer")]);
  expect(await exportedTiming()).toEqual(boundedTiming(100));
});

it.each([
  { citation: true, text: "draft\n\n[Ref](https://example.test/ref)", timing: boundedTiming(20) },
  { citation: false, text: "", timing: boundedTiming(undefined) },
])(
  "Responses deferred citation participates in settled projection: $citation",
  async ({ citation, text, timing }) => {
    const clock = producerClock(),
      response = await observeResponses("citation", [drop(/^intro$/), drop(/^draft$/)]);
    const first = responseMessage("prior", "intro");
    const annotations = citation
      ? [{ type: "url_citation", url: "https://example.test/ref", title: "Ref" }]
      : [];
    const final = { ...textReply("draft"), content: [{ ...outputText("draft"), annotations }] };
    let projections = 0;
    const project = response.projectSnapshotText;
    await finishResponses(
      wireAt(clock, [
        [20, responseItem("added", responseMessage("prior"))],
        [20, responseText("delta", "prior", "intro")],
        [20, responseItem("done", first)],
        [20, responseItem("added", textReply("draft"), 1)],
        [100, responseItem("done", final, 1)],
        [100, completedResponse([first, final])],
      ]),
      {
        ...response,
        projectSnapshotText:
          project &&
          ((value, ends, phase) => {
            if (phase === "settled") {
              projections++;
            }
            return project(value, ends, phase);
          }),
      },
    );
    for await (const _ of response.stream) {
    }
    expect((await response.stream.result()).content).toMatchObject([
      textBlock(""),
      textBlock(text),
    ]);
    expect(await exportedTiming()).toEqual(timing);
    expect(projections).toBe(2);
  },
);

it("legacy Responses projection without ranges uses a conservative terminal bound", async () => {
  const clock = producerClock(),
    response = await observeResponses("legacy", [drop(/draft(?=final)/)]);
  await finishResponses(
    wireAt(clock, [initialText("draft"), [100, completedResponse([textReply("draftfinal")])]]),
    {
      ...response,
      projectSnapshotText: (value) => value.replace(/draft(?=final)/, ""),
    },
  );
  for await (const _ of response.stream) {
  }
  expect((await response.stream.result()).content).toMatchObject([textBlock("final")]);
  expect(await exportedTiming()).toEqual(boundedTiming(100));
});

it.each([
  {
    name: "completed draft hidden by terminal suffix",
    rules: [drop(/draft(?=final)/)],
    accepted: "final",
    timing: boundedTiming(160),
  },
  {
    name: "completed draft survives terminal suffix",
    rules: [],
    accepted: "draftfinal",
    timing: boundedTiming(20),
  },
  {
    name: "terminal edit erases the entire reply",
    rules: [drop(/draftfinal/)],
    accepted: "",
    timing: boundedTiming(undefined),
  },
])(
  "Responses rechecks projected item end after the terminal edit: $name",
  async ({ rules, accepted, timing }) => {
    const clock = producerClock(),
      response = await observeResponses("terminal-edit", rules.length ? rules : undefined);
    await finishResponses(
      wireAt(clock, [
        initialText("draft"),
        [100, responseItem("done", textReply("draft"))],
        [160, completedResponse([textReply("draftfinal")])],
      ]),
      response,
    );
    for await (const _ of response.stream) {
    }
    expect((await response.stream.result()).content).toMatchObject([textBlock(accepted)]);
    expect(await exportedTiming()).toEqual(timing);
  },
);

it.each([
  { prefix: "hidden", end: "answer", delivered: ["", "answer"], timing: boundedTiming(100) },
  {
    prefix: "shown",
    end: "answer",
    delivered: ["shown", "answer"],
    timing: { first: 20, generation: undefined, bound: undefined },
  },
  { prefix: "hidden", end: "hidden", delivered: ["", ""], timing: boundedTiming(undefined) },
])(
  "reader returning at Responses item end: $prefix then $end",
  async ({ prefix, end, delivered, timing }) => {
    const clock = producerClock(),
      response = await observeResponses("early-return", [drop("hidden")]);
    async function* wire() {
      yield* wireAt(clock, [
        [20, responseItem("added", responseMessage("prior"), 1)],
        [20, responseText("delta", "prior", prefix, 0, 1)],
        [20, responseItem("done", responseMessage("prior", prefix), 1)],
        initialText(),
        [100, responseItem("done", textReply(end))],
      ]);
      const ends: string[] = [];
      for await (const event of response.stream) {
        if (event.type === "text_end") {
          ends.push(event.content);
          if (ends.length === 2) {
            break;
          }
        }
      }
      expect(ends).toEqual(delivered);
      yield completedResponse([textReply(end)]);
    }
    await finishResponses(wire(), response);
    expect(await exportedTiming()).toEqual(timing);
  },
);

it.each([
  { traced: true, retained: false, text: "answer", timing: boundedTiming(100) },
  { traced: true, retained: true, text: "yanswer", timing: boundedTiming(20) },
  { traced: false, retained: false, text: "answer", timing: undefined },
])(
  "sequential Responses completions project once and never preview: traced=$traced retained=$retained",
  async ({ traced, retained, text, timing }) => {
    setDiagnosticsEnabledForProcess(traced);
    const clock = producerClock();
    const response = await captureResponseCall("sequential", (produce) =>
      wrapStreamFnTextTransforms({
        streamFn: wrapStreamFnPromoteStandaloneTextToolCalls(produce, new Set(["read"])),
        output: [drop(/x/g)],
      }),
    );
    const parts = Array.from({ length: 256 }, (_, i) => (retained && i === 255 ? "y" : "x"));
    const final = textReply(...parts, "answer");
    const frames: TimedResponse[] = [initialText()];
    for (const [i, part] of parts.entries()) {
      frames.push([20, responseText("done", "m", part, i)]);
    }
    frames.push([100, responseItem("done", final)], [100, completedResponse([final])]);
    let previews = 0,
      settled = 0;
    const project = response.projectSnapshotText;
    await finishResponses(wireAt(clock, frames), {
      ...response,
      projectSnapshotText:
        project &&
        ((value, ends, phase) => {
          if (phase === "settled") {
            settled++;
          } else {
            previews += ends?.length ?? 1;
          }
          return project(value, ends, phase);
        }),
    });
    for await (const _ of response.stream) {
    }
    expect((await response.stream.result()).content).toMatchObject([textBlock(text)]);
    expect(await exportedTiming(!traced)).toEqual(timing);
    expect({ previews, settled }).toEqual({ previews: 0, settled: traced ? 1 : 0 });
  },
);

it("multipart Responses preview finds one literal once before live delivery", async () => {
  const clock = producerClock(),
    response = await observeResponses("literal", [drop("~last~")]);
  const prefix = Array<string>(255).fill("part"),
    last = prefix.length;
  const final = textReply(...prefix, "~last~!");
  let searches = 0;
  const project = response.projectSnapshotText;
  await finishResponses(
    wireAt(clock, [
      initialText(...prefix, "~last~"),
      [80, responseText("delta", "m", "!", last)],
      [100, responseItem("done", final)],
      [100, completedResponse([final])],
    ]),
    {
      ...response,
      projectSnapshotText:
        project &&
        ((value, ends, phase) => {
          if (phase === "settled") {
            return project(value, ends, phase);
          }
          const search = vi.spyOn(String.prototype, "indexOf");
          try {
            return project(value, ends, phase);
          } finally {
            searches += search.mock.calls.filter(([needle]) => needle === "~last~").length;
            search.mockRestore();
          }
        }),
    },
  );
  const deltas = [];
  for await (const event of response.stream) {
    if (event.type === "text_delta" && event.delta) {
      deltas.push([event.delta, getAssistantEventTimes(event)?.snapshotAt]);
    }
  }
  expect(deltas).toEqual([["!", start + 20]]);
  expect((await response.stream.result()).content).toMatchObject([
    textBlock("part".repeat(255) + "!"),
  ]);
  expect(await exportedTiming()).toEqual(boundedTiming(20));
  expect(searches).toBe(1);
});

type SettledRange = {
  name: string;
  seed: string;
  raw: string;
  rules: TextRules;
  text: string;
  timing: Timing;
  noSibling?: true;
};
const settledRanges: SettledRange[] = [
  {
    name: "whitespace source made visible before live output",
    seed: "  ",
    raw: "  ",
    rules: [replace("  ", "x")],
    text: "x",
    timing: boundedTiming(20),
  },
  {
    name: "whitespace replacement is not visible output",
    seed: "draft",
    raw: "draft",
    rules: [replace("draft", "  ")],
    text: "  ",
    timing: liveTiming(60, 40),
  },
  {
    name: "insertion at a surviving range end precedes later deletion",
    seed: "draft",
    raw: "draft",
    rules: [replace(/(?<=draft)$/, "!"), drop("draft")],
    text: "!",
    timing: boundedTiming(20),
  },
  {
    name: "reordered captures spanning seed and new suffix are ambiguous",
    seed: "draft",
    raw: "draftdraftanswer",
    rules: [replace(/(draft)draft(answer)/, "$2$1")],
    text: "answerdraft",
    timing: boundedTiming(60),
  },
  {
    name: "copying the original match and suffix retains the seed",
    seed: "draft",
    raw: "draftanswer",
    rules: [replace(/(draft)/, "$1$'")],
    text: "draftansweranswer",
    timing: boundedTiming(20),
  },
  {
    name: "deleting thousands of repeated sources leaves only the terminal bound",
    seed: "x",
    raw: "x".repeat(2048) + "answer",
    rules: [drop(/x/g)],
    text: "answer",
    timing: boundedTiming(100),
    noSibling: true,
  },
];
it.each(settledRanges)(
  "Responses settled source ranges: $name",
  async ({ seed, raw, rules, text, timing, noSibling }) => {
    const clock = producerClock(),
      response = await observeResponses("settled-range", rules);
    const liveReasoning: TimedResponse[] = [
      [60, responseItem("added", rawReason("live", ""), 1)],
      [
        60,
        { type: "response.reasoning_text.delta", item_id: "live", output_index: 1, delta: "live" },
      ],
    ];
    let settles = 0;
    const project = response.projectSnapshotText;
    await finishResponses(
      wireAt(clock, [
        initialText(seed),
        ...(noSibling ? [] : liveReasoning),
        [100, responseItem("done", textReply(raw))],
        [100, completedResponse([textReply(raw)])],
      ]),
      {
        ...response,
        projectSnapshotText:
          project &&
          ((value, ends, phase) => {
            if (phase === "settled") {
              settles++;
            }
            return project(value, ends, phase);
          }),
      },
    );
    for await (const _ of response.stream) {
    }
    expect((await response.stream.result()).content).toMatchObject(
      noSibling ? [textBlock(text)] : [textBlock(text), thoughtBlock("live")],
    );
    expect(await exportedTiming()).toEqual(timing);
    expect(settles).toBe(1);
  },
);

it.each([
  { seed: "x", rendered: "answer!", snapshotAt: 60 },
  { seed: "kept", rendered: "keptanswer!", snapshotAt: 20 },
])(
  "live Responses delta carries only a visible item-local preview: $seed",
  async ({ seed, rendered, snapshotAt }) => {
    const clock = producerClock(),
      response = await observePreview("x");
    const final = textReply(seed, "answer!");
    await finishResponses(
      wireAt(clock, [
        initialText(seed),
        rawPart(60, 1, "answer"),
        [80, responseText("delta", "m", "!", 1)],
        [100, responseItem("done", final)],
        [100, completedResponse([final])],
      ]),
      response,
    );
    const delivered = [];
    for await (const event of response.stream) {
      if (event.type === "text_delta" && event.delta) {
        delivered.push([event.delta, getAssistantEventTimes(event)?.snapshotAt]);
      }
    }
    expect(delivered).toEqual([["!", start + snapshotAt]]);
    expect((await response.stream.result()).content).toMatchObject([textBlock(rendered)]);
    expect(await exportedTiming()).toEqual(boundedTiming(snapshotAt));
  },
);

it("live Responses delta takes its preview from the second item, not the earlier open draft", async () => {
  const clock = producerClock(),
    response = await observePreview("draft");
  const prior = responseMessage("prior", "draft"),
    final = textReply("ready!");
  await finishResponses(
    wireAt(clock, [
      [20, responseItem("added", responseMessage("prior", "draft"))],
      [30, responseText("delta", "prior", "draft")],
      [60, responseItem("added", textReply("ready"), 1)],
      [80, responseText("delta", "m", "!", 0, 1)],
      [100, responseItem("done", prior)],
      [100, responseItem("done", final, 1)],
      [100, completedResponse([prior, final])],
    ]),
    response,
  );
  const delivered = [];
  for await (const event of response.stream) {
    if (event.type === "text_delta" && event.delta) {
      delivered.push([event.contentIndex, event.delta, getAssistantEventTimes(event)?.snapshotAt]);
    }
  }
  expect(delivered).toEqual([[1, "!", start + 60]]);
  expect((await response.stream.result()).content).toMatchObject([
    textBlock(""),
    textBlock("ready!"),
  ]);
  expect(await exportedTiming()).toEqual(boundedTiming(60));
});
