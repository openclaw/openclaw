import {
  type AssistantMessage,
  AssistantMessageEventStream,
  type Message,
} from "openclaw/plugin-sdk/llm";
import { Type } from "typebox";
import { expect, it, onTestFinished, vi } from "vitest";
import { captureAgent, makeTool } from "../../packages/agent-core/src/agent-loop.test-support.js";
import { setInternalToolRepeatPolicy } from "../../packages/agent-core/src/internal-hooks.js";
import { createResponsesAssistantOutput } from "../../packages/ai/src/providers/openai-responses-shared.js";
import { convertResponsesMessages } from "../../packages/ai/src/transports/openai-responses-replay-messages-internal.js";
import { processResponsesStream } from "../../packages/ai/src/transports/openai-responses-stream-internal.js";
import { createDeferred, withTestTimeout } from "../../test/helpers/promise.js";
import { buildReplyPayloads } from "../auto-reply/reply/agent-runner-payloads.js";
import { createBlockReplyPipeline } from "../auto-reply/reply/block-reply-pipeline.js";
import { createBlockReplyDeliveryHandler } from "../auto-reply/reply/reply-delivery.js";
import { createTypingSignaler } from "../auto-reply/reply/typing-mode.js";
import { createTypingController } from "../auto-reply/reply/typing.js";
import { applyAssistantDeliveryDirectives } from "../config/sessions/transcript-assistant-delivery.js";
import { runAgentLoop } from "../plugin-sdk/agent-core.js";
import { attachSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { isVisibleAssistantResultEventForRun } from "../sessions/transcript-visible-record.js";
import { createTestAdmittedRunContext } from "./admitted-run-context.test-support.js";
import type { EmbeddedRunAttemptWithReceiptEvidence } from "./embedded-agent-runner/run/attempt-result.js";
import { createEmbeddedRunContextRecoveryState } from "./embedded-agent-runner/run/context-recovery-state.js";
import { resolveFinalAssistantVisibleText } from "./embedded-agent-runner/run/helpers.js";
import { resolveSettledTurnFinalizationRequest } from "./embedded-agent-runner/run/incomplete-turn-recovery.js";
import { prepareEmbeddedRunTerminal } from "./embedded-agent-runner/run/terminal-preparation.js";
import { createUsageAccumulator } from "./embedded-agent-runner/usage-accumulator.js";
import { createSubscribedSessionHarness } from "./embedded-agent-subscribe.e2e-harness.js";
import { makeEmbeddedRunnerAttempt } from "./test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import { extractStoredAssistantText } from "./tools/chat-history-text.js";

const model = makeProviderModelFixture<"openai-responses">({
  id: "gpt-6-astra",
  api: "openai-responses",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  reasoning: true,
  contextWindow: 200000,
  maxTokens: 8192,
});
const lookupCall = {
  type: "function_call" as const,
  id: "fc_lookup",
  call_id: "call_lookup",
  name: "lookup",
  arguments: "{}",
  status: "completed",
  async: true,
};
const finalAnswer = (id: string, text: string, phase: string | null = "final_answer") => ({
  type: "message" as const,
  id,
  role: "assistant",
  status: "completed",
  ...(phase ? { phase } : {}),
  content: [{ type: "output_text", text, annotations: [] }],
});
const reasoning = {
  type: "reasoning" as const,
  id: "rs_answer",
  summary: [{ type: "summary_text", text: "Counter B is next to the entrance." }],
};
type WireItem = typeof lookupCall | typeof reasoning | ReturnType<typeof finalAnswer>;
type Request =
  | string
  | readonly WireItem[]
  | {
      readonly items: readonly WireItem[];
      readonly endTurn?: boolean;
      readonly terminalOnly?: boolean;
    };
function responsesStream(id: string, request: Request, beforeText?: Promise<void>) {
  const items: readonly WireItem[] =
    typeof request === "string"
      ? [finalAnswer(`msg_${id}`, request)]
      : "items" in request
        ? request.items
        : request;
  const endTurn = typeof request === "object" && "items" in request ? request.endTurn : true;
  const terminalOnly = typeof request === "object" && "items" in request && request.terminalOnly;
  async function* wire() {
    for (const [outputIndex, item] of items.entries()) {
      if (terminalOnly) {
        break;
      }
      if (item.type === "message" && beforeText) {
        await beforeText;
      }
      yield {
        type: "response.output_item.added",
        output_index: outputIndex,
        item: {
          ...item,
          status: "in_progress",
          ...(item.type === "message" ? { content: [] } : { arguments: "" }),
        },
      };
      if (item.type === "message") {
        yield {
          type: "response.output_text.delta",
          output_index: outputIndex,
          delta: item.content[0]?.text ?? "",
        };
      }
      yield { type: "response.output_item.done", output_index: outputIndex, item };
    }
    yield {
      type: "response.completed",
      response: {
        id,
        status: "completed",
        output: items,
        usage: terminalOnly
          ? { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
          : { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        ...(endTurn === undefined ? {} : { end_turn: endTurn }),
      },
    };
  }
  const output = createResponsesAssistantOutput(model);
  const response = new AssistantMessageEventStream();
  response.push({ type: "start", partial: output });
  void processResponsesStream(wire(), output, response, model, {
    asyncToolExecution: true,
  }).then(
    () => {
      response.push({
        type: "done",
        reason: output.stopReason === "toolUse" ? "toolUse" : "stop",
        message: output,
      });
      response.end();
    },
    (error: unknown) => {
      response.end({ ...output, stopReason: "error", errorMessage: String(error) });
    },
  );
  return response;
}

const answered = [lookupCall, finalAnswer("msg_answer", "Use counter B.")];
const voice = "/tmp/openclaw/tts-a/voice-a.opus";
type Scenario = {
  name: string;
  repeatRecovery?: boolean;
  replaceDenialDetails?: boolean;
  delivery: "deferred" | "live" | "off";
  requests: readonly Request[];
  delivered: readonly string[];
  reply?: { disposition: "visible"; text: string } | { disposition: "empty" | "silent" };
  trigger?: "cron";
  persistedFirst?: boolean;
  quiet?: boolean;
  reasoning?: boolean;
};
const answer = "Use counter B.";
const syncLookup = (index: number) => ({
  ...lookupCall,
  name: "read",
  arguments: JSON.stringify({ path: "counter.txt" }),
  async: false,
  id: "fc_" + index,
  call_id: "call_" + index,
});
it.each(
  [true, false].flatMap((terminal) =>
    [true, false].flatMap((asyncRead) =>
      [true, false].map((asyncLookup) => ({ terminal, asyncRead, asyncLookup })),
    ),
  ),
)(
  "keeps the answer after a repeat beside another tool (terminal=$terminal, async read=$asyncRead, async lookup=$asyncLookup)",
  async ({ terminal, asyncRead, asyncLookup }) => {
    const responses: Request[] = [
      Array.from({ length: 19 }, (_, i) => syncLookup(i)),
      [
        { ...syncLookup(19), async: asyncRead },
        { ...lookupCall, async: asyncLookup },
        finalAnswer("msg_note", "Checking the result.", "commentary"),
        finalAnswer("msg_answer", answer, null),
      ],
      "Updated from the lookup.",
    ];
    const executed: string[] = [];
    const lookup = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "Counter B is open." }],
      details: {},
      terminate: terminal,
    }));
    let index = 0;
    const visibleAtContinuation: string[] = [];
    const { agent, requests } = captureAgent(
      [
        { ...makeTool("read", executed), parameters: Type.Object({ path: Type.String() }) },
        { ...makeTool("lookup"), execute: lookup },
      ],
      {
        initialState: { model },
        prepareNextTurnWithContext: ({ message }) =>
          !terminal && message.openclawSplitAnswer ? { stop: true } : undefined,
        streamFn: () => {
          if (index === 2) {
            for (const message of agent.state.messages) {
              if (
                isVisibleAssistantResultEventForRun(
                  { message: attachSessionTranscriptRunId(message, "mixed") },
                  "mixed",
                )
              ) {
                visibleAtContinuation.push(extractStoredAssistantText(message) ?? "");
              }
            }
          }
          const next = responses[index++];
          if (!next) {
            throw new Error("unexpected request");
          }
          return responsesStream("resp_" + index, next);
        },
      },
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("Where do I store my bag?");
    if (!terminal) {
      expect(requests).toHaveLength(2);
      expect(agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        endTurn: false,
      });
      await agent.continue();
    }
    expect(executed).toHaveLength(19);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(terminal ? 2 : 3);
    expect(agent.state.messages.filter((m) => m.role === "toolResult" && m.isError)).toMatchObject([
      { details: { deniedReason: "tool_repeat_limit" } },
    ]);
    if (!terminal) {
      expect(visibleAtContinuation).toEqual([]);
      expect(requests[2]).toContainEqual(
        expect.objectContaining({
          role: "toolResult",
          toolName: "lookup",
          content: [{ type: "text", text: "Counter B is open." }],
        }),
      );
    }
    const last = agent.state.messages.findLast((m) => m.role === "assistant");
    expect(extractStoredAssistantText(last)).toBe(terminal ? answer : "Updated from the lookup.");
    expect(last?.stopReason).toBe("stop");
    expect(last?.content.some((block) => block.type === "toolCall")).toBe(false);
    const source = agent.state.messages.filter(
      (message): message is Message =>
        message.role === "assistant" || message.role === "user" || message.role === "toolResult",
    );
    const replay = convertResponsesMessages(
      model,
      { messages: structuredClone(source) },
      new Set(["openai"]),
    );
    expect(
      replay.slice(terminal ? -6 : -7, terminal ? undefined : -1).map((item) => item.type),
    ).toEqual([
      "function_call",
      "function_call",
      "message",
      "message",
      "function_call_output",
      "function_call_output",
    ]);
  },
);

it.each([0, 1] as const)(
  "keeps ordinary tool commentary and answer previews live before message_end (attempts=%s)",
  async (recoveryAttempts) => {
    const previews: string[] = [];
    const blocks: string[] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "ordinary-stream-" + recoveryAttempts,
      onBlockReply: async (payload) => {
        if (payload.text) {
          blocks.push(payload.text);
        }
      },
      blockReplyBreak: "text_end",
      onAgentEvent: ({ stream, data }) => {
        if (
          stream === "item" &&
          data.kind === "preamble" &&
          typeof data.progressText === "string"
        ) {
          previews.push(data.progressText);
        }
      },
      onPartialReply: async (payload) => {
        if (payload.text) {
          previews.push(payload.text);
        }
      },
    });
    onTestFinished(() => subscription.unsubscribe());
    const { agent } = captureAgent(
      [
        {
          ...makeTool("read"),
          parameters: Type.Object({ path: Type.String() }),
          execute: async () => ({ content: [], details: {}, terminate: true }),
        },
      ],
      {
        initialState: { model },
        streamFn: () =>
          responsesStream("resp_single", [
            syncLookup(1),
            finalAnswer("msg_progress", "Checking.", "commentary"),
            finalAnswer("msg_done", answer),
          ]),
      },
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts });
    let early: string[] = [];
    let earlyBlocks: string[] = [];
    agent.subscribe(async (event) => {
      if (event.type === "message_end" && event.message.role === "assistant") {
        early = [...previews];
        earlyBlocks = [...blocks];
      }
      emit(event);
      await subscription.waitForPendingEvents();
    });
    await agent.prompt("Check the counter.");
    expect(early).toContain("Checking.");
    expect(early).toContain(answer);
    expect(earlyBlocks).toEqual([answer]);
    expect(blocks).toEqual([answer]);
  },
);

it("sends at text_end after a different read clears the repeat guard", async () => {
  const started = createDeferred();
  const sent: string[] = [];
  const { emit, subscription } = createSubscribedSessionHarness({
    runId: "allowed-read",
    blockReplyBreak: "text_end",
    onBlockReply: async (payload) => {
      if (payload.text) {
        sent.push(payload.text);
      }
    },
  });
  onTestFinished(() => subscription.unsubscribe());
  const reads: string[] = [];
  const { agent, requests } = captureAgent(
    [
      {
        ...makeTool("read"),
        parameters: Type.Object({ path: Type.String() }),
        execute: async (_id, args) => {
          if (
            !args ||
            typeof args !== "object" ||
            !("path" in args) ||
            typeof args.path !== "string"
          ) {
            throw new Error("Expected a read path");
          }
          const fresh = args.path === "fresh.txt";
          reads.push(args.path);
          if (fresh) {
            started.resolve();
          }
          return { content: [], details: {}, terminate: fresh };
        },
      },
    ],
    {
      initialState: { model },
      streamFn: () => {
        if (requests.length === 1) {
          return responsesStream(
            "resp_start",
            Array.from({ length: 19 }, (_, i) => syncLookup(i)),
          );
        }
        if (requests.length === 2) {
          return responsesStream("resp_denied", [syncLookup(19)]);
        }
        if (requests.length !== 3) {
          throw new Error("Unexpected extra request");
        }
        return responsesStream(
          "resp_allowed",
          [
            { ...syncLookup(20), async: true, arguments: JSON.stringify({ path: "fresh.txt" }) },
            finalAnswer("msg_done", answer),
          ],
          started.promise,
        );
      },
    },
  );
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
  let early: string[] = [];
  agent.subscribe(async (event) => {
    if (
      event.type === "message_end" &&
      event.message.role === "assistant" &&
      event.message.stopReason === "stop"
    ) {
      early = [...sent];
    }
    emit(event);
    await subscription.waitForPendingEvents();
  });
  await withTestTimeout(agent.prompt("Check again."), 3000, "Read was not admitted");
  expect(reads).toEqual([...Array<string>(19).fill("counter.txt"), "fresh.txt"]);
  expect(early).toEqual([answer]);
  expect(sent).toEqual([answer]);
});

it.each([true, false].flatMap((stop) => [true, false].map((asyncCall) => ({ stop, asyncCall }))))(
  "holds text_end block delivery until the repeat denial settles (stop=$stop, async=$asyncCall)",
  async ({ stop, asyncCall }) => {
    const entered = createDeferred();
    const release = createDeferred();
    const textEnded = createDeferred();
    const sent: string[] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "pending-denial",
      blockReplyBreak: "text_end",
      onBlockReply: async (payload) => {
        if (payload.text) {
          sent.push(payload.text);
        }
      },
    });
    const executed: string[] = [];
    let count = 0;
    const { agent } = captureAgent(
      [{ ...makeTool("read", executed), parameters: Type.Object({ path: Type.String() }) }],
      {
        initialState: { model },
        afterToolOutcome: async ({ executionStarted }) => {
          if (!executionStarted) {
            entered.resolve();
            await release.promise;
          }
        },
        streamFn: () => {
          if (++count === 1) {
            return responsesStream(
              "resp_start",
              Array.from({ length: 19 }, (_, i) => syncLookup(i)),
            );
          }
          if (count !== 2) {
            throw new Error("Unexpected recovery request");
          }
          return responsesStream("resp_blocked", [
            { ...syncLookup(19), async: asyncCall },
            finalAnswer("msg_final", answer),
          ]);
        },
      },
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    agent.subscribe(async (event) => {
      emit(event);
      await subscription.waitForPendingEvents();
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_end") {
        textEnded.resolve();
      }
    });
    const run = agent.prompt("Find the counter.");
    onTestFinished(async () => {
      release.resolve();
      await run;
      subscription.unsubscribe();
    });
    await withTestTimeout(
      Promise.all([entered.promise, textEnded.promise]),
      3000,
      "Missing denial or text_end",
    );
    const early = [...sent];
    if (stop) {
      agent.abort();
    }
    release.resolve();
    await run;
    await subscription.waitForPendingEvents();
    expect(executed).toHaveLength(19);
    expect(count).toBe(2);
    expect(early).toEqual([]);
    expect(sent).toEqual(stop ? [] : [answer]);
  },
);

it.each(["resolution", "attachment", "completion"])(
  "retains completed request usage without publishing the answer after fatal tool %s",
  async (stage) => {
    const { emit, subscription } = createSubscribedSessionHarness({ runId: "failed-settlement" });
    onTestFinished(() => subscription.unsubscribe());
    const responses: Request[] = [
      Array.from({ length: 19 }, (_, i) => syncLookup(i)),
      {
        terminalOnly: true,
        items: [syncLookup(19), { ...lookupCall, async: false }, finalAnswer("msg_answer", answer)],
      },
    ];
    const failure = new Error(stage + " failed");
    let actualFinal = false;
    let count = 0;
    await expect(
      runAgentLoop(
        [{ role: "user", content: "Find the counter.", timestamp: 1 }],
        {
          systemPrompt: "",
          messages: [],
          tools: [
            { ...makeTool("read"), parameters: Type.Object({ path: Type.String() }) },
            ...(stage === "resolution" ? [] : [makeTool("lookup")]),
          ],
        },
        {
          model,
          resolveDeferredTool: () => {
            throw failure;
          },
          completesToolTurn: () => {
            if (stage === "completion" && count === 2) {
              throw failure;
            }
            return false;
          },
          toolRepeatRecoveryAttempts: 1,
          convertToLlm: (history) =>
            history.filter(
              (m): m is Message =>
                m.role === "user" || m.role === "assistant" || m.role === "toolResult",
            ),
        },
        async (event) => {
          if (
            event.type === "message_end" &&
            event.message.role === "toolResult" &&
            event.message.toolName === "lookup" &&
            stage === "attachment"
          ) {
            throw failure;
          }
          if (
            event.type === "message_end" &&
            event.message.role === "assistant" &&
            event.message.stopReason === "stop"
          ) {
            actualFinal = true;
          }
          emit(event);
          await subscription.waitForPendingEvents();
        },
        undefined,
        () => responsesStream("resp_" + count, responses[count++]!),
        {
          streamSimple: () => {
            throw new Error("unexpected stream");
          },
          isLocalError: (error) => error === failure,
        },
      ),
    ).rejects.toThrow(stage + " failed");
    expect(count).toBe(2);
    expect(actualFinal).toBe(false);
    expect(subscription.getUsageTotals()).toMatchObject({ input: 110, output: 22, total: 132 });
  },
);

const visible = (text: string): Scenario["reply"] => ({ disposition: "visible", text });
const scenario = (name: string, overrides: Partial<Omit<Scenario, "name">> = {}): Scenario => ({
  name,
  delivery: "deferred",
  requests: [answered, "NO_REPLY"],
  delivered: [answer],
  reply: visible(answer),
  ...overrides,
});
it.each([
  ...["final_answer", null].flatMap((phase) =>
    [true, undefined].map((endTurn) =>
      scenario(
        "no extra request after a synchronous repeat block and answer (phase=" +
          (phase ?? "absent") +
          ", endTurn=" +
          (endTurn ?? "absent") +
          ")",
        {
          repeatRecovery: true,
          requests: [
            Array.from({ length: 19 }, (_, i) => syncLookup(i)),
            { items: [syncLookup(19), finalAnswer("msg_sync", answer, phase)], endTurn },
          ],
        },
      ),
    ),
  ),
  scenario("only the answer owns usage recovered at response.completed", {
    repeatRecovery: true,
    requests: [
      Array.from({ length: 19 }, (_, i) => syncLookup(i)),
      { items: [syncLookup(19), finalAnswer("msg_recovered", answer)], terminalOnly: true },
    ],
  }),
  ...[false, true].flatMap((asyncCall) =>
    [false, true].map((after) => {
      const note = finalAnswer("msg_note", "I checked the previous result.", "commentary");
      const result = finalAnswer("msg_result", answer, null);
      return scenario(
        "an unphased reply survives commentary " +
          (after ? "after" : "before") +
          " the answer (async=" +
          asyncCall +
          ")",
        {
          repeatRecovery: true,
          requests: [
            Array.from({ length: 19 }, (_, i) => syncLookup(i)),
            [{ ...syncLookup(19), async: asyncCall }, ...(after ? [result, note] : [note, result])],
          ],
        },
      );
    }),
  ),
  scenario("a later NO_REPLY keeps the completed answer"),
  scenario("a tool outcome hook can replace details without changing answer replay order", {
    repeatRecovery: true,
    replaceDenialDetails: true,
    requests: [
      Array.from({ length: 19 }, (_, i) => syncLookup(i)),
      [syncLookup(19), finalAnswer("msg_hook", answer)],
    ],
  }),
  scenario("the final reply excludes unphased progress before the blocked read", {
    delivery: "off",
    repeatRecovery: true,
    requests: [
      Array.from({ length: 19 }, (_, i) => syncLookup(i)),
      [
        finalAnswer("msg_progress", "I’ll check again", null),
        syncLookup(19),
        finalAnswer("msg_suffix", answer, null),
      ],
    ],
  }),
  scenario("a synchronous final answer still reaches the caller after recovery is spent", {
    repeatRecovery: true,
    requests: [
      Array.from({ length: 19 }, (_, i) => syncLookup(i)),
      [syncLookup(19)],
      [syncLookup(20), finalAnswer("msg_sync_recovered", answer)],
    ],
  }),
  scenario("an automation turn without block streaming keeps the completed answer", {
    delivery: "off",
    trigger: "cron",
  }),
  scenario("a live answer followed by commentary is not resent after NO_REPLY", {
    delivery: "live",
    requests: [
      [
        lookupCall,
        finalAnswer("msg_answer", "Alpha."),
        { ...finalAnswer("msg_note", "Wrapping up."), phase: "commentary" },
      ],
      "NO_REPLY",
    ],
    delivered: ["Alpha."],
    reply: visible("Alpha."),
  }),
  scenario("live blocks of a two-item terminal answer are not resent", {
    delivery: "live",
    requests: [
      [finalAnswer("msg_first", "First part."), finalAnswer("msg_second", "Second part.")],
    ],
    delivered: ["First part.", "Second part."],
    reply: visible("First part.Second part."),
  }),
  scenario("a repeated answer is delivered once", {
    requests: [answered, "Use counter B."],
  }),
  scenario("a later silent attachment supersedes the completed answer", {
    requests: [answered, `NO_REPLY\nMEDIA:${voice}`],
    delivered: [voice],
    reply: undefined,
  }),
  scenario("a NO_REPLY after a superseding attachment-only answer does not restore earlier text", {
    requests: [
      answered,
      [
        { ...lookupCall, id: "fc_lookup_2", call_id: "call_lookup_2" },
        finalAnswer("msg_media", `NO_REPLY\nMEDIA:${voice}`),
      ],
      "NO_REPLY",
    ],
    delivered: [voice],
    reply: { disposition: "empty" },
  }),
  scenario("a voice reply normalized to exact NO_REPLY before subscription stays silent", {
    requests: [answered, "NO_REPLY [[audio_as_voice]]"],
    delivered: [],
    reply: { disposition: "silent" },
    persistedFirst: true,
  }),
  scenario("a later NO_REPLY keeps pre-tool progress silent", {
    requests: [[finalAnswer("msg_progress", "Checking counter B."), lookupCall], "NO_REPLY"],
    delivered: [],
    reply: { disposition: "silent" },
  }),
  scenario("interim progress before a later NO_REPLY does not replace the completed answer", {
    requests: [
      answered,
      { items: [finalAnswer("msg_progress", "Exporting the rest now.")], endTurn: false },
      "NO_REPLY",
    ],
  }),
  scenario("quiet mode keeps the completed answer private", {
    delivered: ["Sent with the message tool."],
    quiet: true,
  }),
  scenario("reasoning sent with the completed answer is not repeated after NO_REPLY", {
    delivery: "live",
    requests: [[lookupCall, reasoning, finalAnswer("msg_answer", "Use counter B.")], "NO_REPLY"],
    delivered: ["Counter B is next to the entrance.", "Use counter B."],
    reasoning: true,
  }),
])("$name", async (row) => {
  const { delivery, requests, delivered, trigger = "user", quiet = false } = row;
  const sent: string[] = [];
  const show = (payload: { text?: string; mediaUrl?: string }) =>
    payload.text ?? payload.mediaUrl ?? "";
  const record = (payload: Parameters<typeof show>[0]) => {
    sent.push(show(payload));
  };
  const blockStreamingEnabled = delivery !== "off";
  const pipeline = createBlockReplyPipeline({
    onBlockReply: record,
    timeoutMs: 5000,
  });
  const handler = createBlockReplyDeliveryHandler({
    onBlockReply: record,
    normalizeStreamingText: (payload) => ({ text: payload.text, skip: false }),
    applyReplyToMode: (payload) => payload,
    typingSignals: createTypingSignaler({
      typing: createTypingController({}),
      mode: "never",
    }),
    blockStreamingEnabled,
    reasoningPayloadsEnabled: row.reasoning === true,
    blockReplyPipeline: pipeline,
    directBlockDeliveries: [],
  });
  type BeforeDelivery = NonNullable<
    Parameters<typeof createSubscribedSessionHarness>[0]["onBeforeTerminalDelivery"]
  >;
  const beforeTerminalDelivery = vi.fn<BeforeDelivery>(async () => undefined);
  const lifecycle: Record<string, unknown>[] = [];
  const { subscription, emit } = createSubscribedSessionHarness({
    runId: "run",
    replaySafeToolNames: new Set(["read"]),
    onAgentEvent: ({ stream, data }) => {
      if (stream === "lifecycle") {
        lifecycle.push(data);
      }
    },
    onBlockReply: handler,
    blockReplyBreak: "message_end",
    ...(delivery === "deferred" ? { onBeforeTerminalDelivery: beforeTerminalDelivery } : {}),
    ...(row.reasoning ? { reasoningMode: "on" as const } : {}),
  });
  onTestFinished(() => subscription.unsubscribe());
  const lookup = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "Counter B is open." }],
    details: {},
  }));
  const pending = requests.map((request, index) => () => responsesStream(`resp_${index}`, request));
  const messages = await runAgentLoop(
    [{ role: "user", content: "Where do I store my bag?", timestamp: 1 }],
    {
      systemPrompt: "",
      messages: [],
      tools: [
        {
          name: row.repeatRecovery ? "read" : "lookup",
          label: "lookup",
          description: "lookup",
          parameters: row.repeatRecovery ? Type.Object({ path: Type.String() }) : Type.Object({}),
          execute: lookup,
        },
      ],
    },
    {
      model,
      toolRepeatRecoveryAttempts: row.repeatRecovery ? 1 : undefined,
      afterToolOutcome: async ({ executionStarted }) =>
        row.replaceDenialDetails && !executionStarted ? { details: { redacted: true } } : undefined,
      convertToLlm: (history) =>
        history.filter((message): message is Message =>
          ["user", "assistant", "toolResult"].includes(message.role),
        ),
    },
    async (event) => {
      if (row.persistedFirst && event.type === "message_end") {
        applyAssistantDeliveryDirectives(event.message);
      }
      emit(event);
      await subscription.waitForPendingEvents();
    },
    undefined,
    () => {
      const next = pending.shift();
      if (!next) {
        throw new Error("unexpected model request");
      }
      return next();
    },
  );
  await subscription.waitForPendingEvents();
  await pipeline.flush({ force: true });
  expect(pending).toEqual([]);
  if (row.repeatRecovery) {
    expect(lookup).toHaveBeenCalledTimes(19);
    const end = lifecycle.at(-1);
    expect(end).toMatchObject({ phase: "end", stopReason: "stop" });
    expect(end?.replayInvalid).not.toBe(true);
    expect(end?.livenessState).not.toBe("abandoned");
    expect(messages.at(-2)).toMatchObject({
      role: "toolResult",
      isError: true,
      details: row.replaceDenialDetails
        ? { redacted: true }
        : { deniedReason: "tool_repeat_limit" },
    });
    const wire = requests.at(-1);
    const replayItems = typeof wire === "object" && !("items" in wire) ? wire : [];
    const replayText = replayItems.filter((item) => item.type === "message");
    if (row.replaceDenialDetails || replayText.some((item) => item.phase === "commentary")) {
      const saved = messages.filter(
        (message): message is Message =>
          message.role === "assistant" || message.role === "toolResult" || message.role === "user",
      );
      const replay = convertResponsesMessages(
        model,
        { messages: structuredClone(saved) },
        new Set(["openai"]),
      );
      expect(replay.slice(-replayItems.length - 1)).toMatchObject([
        { type: "function_call" },
        ...replayText.map((item) => ({
          type: "message",
          content: item.content,
          phase: item.phase,
        })),
        { type: "function_call_output" },
      ]);
    }
    const original = messages.at(-3);
    const settled = messages.at(-1);
    if (original?.role !== "assistant" || settled?.role !== "assistant") {
      throw new Error("missing tool or answer fragment");
    }
    if (typeof wire === "object" && "items" in wire && wire.terminalOnly) {
      expect(subscription.getUsageTotals()).toMatchObject({ input: 110, output: 22, total: 132 });
      expect(settled.usage.totalTokens).toBe(120);
    }
    expect(original.content.at(-1)).toMatchObject({ type: "toolCall", name: "read" });
    expect(original.usage.totalTokens).toBe(0);
    expect(settled.stopReason).toBe("stop");
    expect(original.stopReason).toBe("toolUse");
    const last = original.content.at(-1);
    if (last?.type === "toolCall" && last.async) {
      expect(original.turnId).toBeTruthy();
      expect(settled.turnId).toBe(original.turnId);
    } else {
      expect(settled.responseId).toBe(original.responseId);
      expect(original.endTurn).toBe(
        typeof wire === "object" && "items" in wire ? wire.endTurn : true,
      );
    }
  }
  const completed = subscription.getCurrentAttemptAssistant();
  if (row.repeatRecovery) {
    expect(completed?.stopReason).toBe("stop");
  }
  const attempt: EmbeddedRunAttemptWithReceiptEvidence = {
    ...makeEmbeddedRunnerAttempt({
      sessionIdUsed: "session",
      messagesSnapshot: messages,
      assistantTexts: subscription.assistantTexts,
      lastAssistantTextMessageIndex: subscription.getLastAssistantTextMessageIndex(),
      toolMetas: subscription.toolMetas.filter(
        (meta): meta is typeof meta & { toolName: string } => meta.toolName !== undefined,
      ),
      lastAssistant: completed,
      currentAttemptAssistant: completed,
      currentAttemptCompletedAssistant: completed,
      didSendViaMessagingTool: quiet,
      ...(quiet
        ? { messagingToolSourceReplyPayloads: [{ text: "Sent with the message tool." }] }
        : {}),
      replayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
      itemLifecycle: {
        startedCount: lookup.mock.calls.length,
        completedCount: lookup.mock.calls.length,
        activeCount: 0,
      },
    }),
    answerSegments: subscription.answerSegments,
    keptAnswer: subscription.getKeptAnswer(),
  };
  const runParams = {
    admittedRunContext: createTestAdmittedRunContext("run"),
    sessionId: "session",
    sessionKey: "agent:main:telegram:direct:astra",
    runId: "run",
    workspaceDir: "/tmp/openclaw-test",
    prompt: "Where do I store my bag?",
    timeoutMs: 60_000,
    trigger,
    ...(quiet ? { sourceReplyDeliveryMode: "message_tool_only" as const } : {}),
    ...(row.reasoning ? { reasoningLevel: "on" as const } : {}),
  } satisfies Parameters<typeof prepareEmbeddedRunTerminal>[0]["runParams"];
  const terminalState = {
    outcome: {
      reason: "completed",
      status: "ok",
      stopReason: completed?.stopReason ?? "stop",
    } as const,
    signalOwnedInterruption: false,
  };
  const prepared = prepareEmbeddedRunTerminal({
    runParams,
    attempt,
    currentAttemptCompletedAssistant: completed,
    provider: "openai",
    model: model.id,
    activeErrorContext: { provider: "openai", model: model.id },
    authProfileStore: { version: 1, profiles: {} },
    sessionIdUsed: "session",
    outerContextTokenMeta: {},
    usageAccumulator: createUsageAccumulator(),
    contextRecoveryState: createEmbeddedRunContextRecoveryState(),
    resolvedToolResultFormat: "markdown",
    terminalState,
  });
  if (row.repeatRecovery) {
    expect(
      resolveSettledTurnFinalizationRequest({
        runParams,
        attempt,
        activeErrorContext: { provider: "openai", model: model.id },
        modelApi: model.api,
        executionContract: undefined,
        payloadsWithToolMedia: prepared.payloadsWithToolMedia,
        hasTerminalToolPresentation: false,
        terminalState,
        settledTurnFinalizationAvailable: true,
      }),
    ).toBeNull();
  }
  const reply = row.reply;
  const visibleText = reply?.disposition === "visible" ? reply.text : undefined;
  if (delivery === "deferred" && visibleText !== undefined) {
    const lastAssistant = beforeTerminalDelivery.mock.calls.at(-1)?.[0].lastAssistant;
    expect(resolveFinalAssistantVisibleText(lastAssistant as AssistantMessage | undefined)).toBe(
      visibleText,
    );
  }
  const { replyPayloads } = await buildReplyPayloads({
    payloads: prepared.payloads,
    blockStreamingEnabled,
    blockReplyPipeline: pipeline,
    replyToMode: "off",
  });
  expect([...sent, ...replyPayloads.map(show)]).toEqual(delivered);
  if (row.reply) {
    expect(prepared.preparedTerminalReply.terminalReply).toEqual(row.reply);
  }
});
