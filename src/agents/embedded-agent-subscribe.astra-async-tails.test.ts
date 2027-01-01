import {
  type AssistantMessage,
  AssistantMessageEventStream,
  type Message,
} from "openclaw/plugin-sdk/llm";
import { Type } from "typebox";
import { expect, it, onTestFinished, vi } from "vitest";
import { runAgentLoop } from "../../packages/agent-core/src/agent-loop.js";
import {
  captureAgent,
  makeAssistantMessage,
  makeTool,
  reply as completedResponse,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import { setInternalToolRepeatPolicy } from "../../packages/agent-core/src/internal-hooks.js";
import { createResponsesAssistantOutput } from "../../packages/ai/src/providers/openai-responses-shared.js";
import { convertResponsesMessages } from "../../packages/ai/src/transports/openai-responses-replay-messages-internal.js";
import { processResponsesStream } from "../../packages/ai/src/transports/openai-responses-stream-internal.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { extractText } from "../../ui/src/lib/chat/message-extract.ts";
import { buildReplyPayloads } from "../auto-reply/reply/agent-runner-payloads.js";
import { createBlockReplyPipeline } from "../auto-reply/reply/block-reply-pipeline.js";
import { createBlockReplyDeliveryHandler } from "../auto-reply/reply/reply-delivery.js";
import { createTypingSignaler } from "../auto-reply/reply/typing-mode.js";
import { createTypingController } from "../auto-reply/reply/typing.js";
import { applyAssistantDeliveryDirectives } from "../config/sessions/transcript-assistant-delivery.js";
import { captureBlockedReply } from "../plugin-sdk/test-helpers/split-tool-response.js";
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
function responsesStream(
  id: string,
  request: Request,
  beforeText?: Promise<void>,
  finishFirstCallAfterText?: Promise<void>,
  beforeFirstCall?: Promise<void>,
) {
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
      if (item.type === "function_call" && beforeFirstCall) {
        await beforeFirstCall;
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
      if (outputIndex !== 0 || !finishFirstCallAfterText) {
        yield { type: "response.output_item.done", output_index: outputIndex, item };
      }
    }
    if (finishFirstCallAfterText) {
      await finishFirstCallAfterText;
      yield { type: "response.output_item.done", output_index: 0, item: items[0]! };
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

it.each(
  (["text_end", "message_end"] as const).flatMap((blockReplyBreak) =>
    (["lead-only", "followup", "terminal", "signed-batch", "silent"] as const).map((outcome) => ({
      blockReplyBreak,
      outcome,
    })),
  ),
)(
  "keeps the lead before a fresh synchronous call out of $blockReplyBreak replies ($outcome)",
  async ({ blockReplyBreak, outcome }) => {
    const lead = "I’ll check.";
    const sent: string[] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "fresh-lead-" + outcome,
      blockReplyBreak,
      onBlockReply: async ({ text }) => {
        if (text) {
          sent.push(text);
        }
      },
    });
    onTestFinished(() => subscription.unsubscribe());
    const beforeRead: string[][] = [];
    const batch = outcome === "signed-batch";
    const terminal = outcome === "terminal" || batch;
    const tool = {
      ...makeTool("read"),
      execute: async () => {
        beforeRead.push([...sent]);
        return { content: [], details: {}, terminate: terminal };
      },
    };
    const partial = makeAssistantMessage([{ type: "text", text: lead }]);
    const first = makeAssistantMessage([
      ...(batch
        ? [
            {
              type: "text" as const,
              text: lead,
              textSignature: JSON.stringify({ v: 1, id: "lead", phase: "final_answer" }),
            },
          ]
        : partial.content),
      { type: "toolCall", id: "fresh", name: "read", arguments: {} },
      ...(outcome === "lead-only"
        ? []
        : [{ type: "text" as const, text: terminal ? answer : "Not finished yet." }]),
    ]);
    const { agent, requests } = captureAgent([tool], {
      streamFn: () =>
        requests.length === 1
          ? completedResponse(
              first,
              batch
                ? []
                : [
                    { type: "start", partial },
                    { type: "text_delta", contentIndex: 0, delta: lead, partial },
                    { type: "text_end", contentIndex: 0, content: lead, partial },
                  ],
            )
          : completedResponse(
              makeAssistantMessage([
                { type: "text", text: outcome === "silent" ? "NO_REPLY" : answer },
              ]),
            ),
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    agent.subscribe(async (event) => {
      emit(event);
      await subscription.waitForPendingEvents();
    });
    await agent.prompt("Check the counter.");
    expect(beforeRead).toEqual([[]]);
    expect(requests).toHaveLength(terminal ? 1 : 2);
    expect(sent).toEqual(outcome === "silent" ? [] : [answer]);
    expect(agent.state.messages).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        content: expect.arrayContaining([expect.objectContaining({ text: lead })]),
      }),
    );
  },
);

it.each(
  (["text_end", "message_end"] as const).flatMap((blockReplyBreak) =>
    (
      [
        { lookup: "none", outcome: "unfinished" },
        { lookup: "none", outcome: "tools-removed" },
        { lookup: "async", outcome: "snapshot" },
        { lookup: "async", outcome: "multipart" },
        { lookup: "sync", outcome: "multipart" },
        ...(["sync", "async"] as const).flatMap((lookup) =>
          (["fresh", "unfinished", "followup", "lead-only", "terminal", "silent"] as const).map(
            (outcome) => ({
              lookup,
              outcome,
            }),
          ),
        ),
      ] as const
    ).map(({ lookup, outcome }) => ({ blockReplyBreak, lookup, outcome })),
  ),
)(
  "settles $outcome recovery text after the last call ($blockReplyBreak, lookup=$lookup)",
  async ({ blockReplyBreak, lookup, outcome }) => {
    const fresh = outcome === "fresh";
    const terminal = outcome === "terminal" || outcome === "silent" || outcome === "multipart";
    const sent: string[] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "open-recovery-" + blockReplyBreak,
      blockReplyBreak,
      onBlockReply: async ({ text }) => {
        if (text) {
          sent.push(text);
        }
      },
    });
    onTestFinished(() => subscription.unsubscribe());
    const reads: string[] = [];
    const lookups: string[] = [];
    const { agent, requests } = captureAgent(
      [
        { ...makeTool("read", reads), parameters: Type.Object({ path: Type.String() }) },
        {
          ...makeTool("lookup"),
          execute: async () => {
            lookups.push("lookup");
            return {
              content: [{ type: "text" as const, text: "lookup result" }],
              details: {},
              terminate: terminal,
            };
          },
        },
      ],
      {
        initialState: { model },
        prepareNextTurnWithContext: ({ context, toolResults }) =>
          outcome === "tools-removed" && toolResults.some((result) => result.isError)
            ? { context: { ...context, tools: [] } }
            : undefined,
        streamFn: (_model, context) => {
          if (fresh) {
            return requests.length === 1
              ? responsesStream("resp_fresh", [
                  { ...lookupCall, async: lookup === "async" },
                  finalAnswer("msg_progress", "Still checking.", null),
                ])
              : responsesStream("resp_answer", answer);
          }
          if (requests.length === 1) {
            return responsesStream(
              "resp_prior",
              Array.from({ length: 19 }, (_, i) => syncLookup(i)),
            );
          }
          if (requests.length === 2) {
            return responsesStream("resp_denied", [syncLookup(19)]);
          }
          if (requests.length === 3) {
            if (outcome === "snapshot") {
              const call = {
                type: "toolCall" as const,
                name: "lookup",
                id: "snapshot",
                arguments: {},
                async: true as const,
              };
              const partial = makeAssistantMessage([
                {
                  type: "text",
                  text: "Still checking.",
                  textSignature: JSON.stringify({ v: 1, id: "lead", phase: "final_answer" }),
                },
                call,
              ]);
              return completedResponse(partial, [
                { type: "start", partial: makeAssistantMessage([]) },
                { type: "toolcall_end", contentIndex: 1, toolCall: call, partial },
              ]);
            }
            if (outcome === "multipart") {
              return responsesStream("resp_lookup", [
                { ...lookupCall, async: lookup === "async" },
                finalAnswer("msg_first", "First part."),
                finalAnswer("msg_last", answer),
              ]);
            }
            if (outcome === "tools-removed") {
              expect(context.tools ?? []).toHaveLength(0);
              return responsesStream("resp_progress", {
                items: [finalAnswer("msg_progress", "Still checking.")],
                endTurn: false,
              });
            }
            if (outcome === "followup") {
              return responsesStream("resp_lookup", [
                { ...lookupCall, async: lookup === "async" },
                finalAnswer("msg_progress", "Still checking."),
              ]);
            }
            if (outcome !== "unfinished") {
              return responsesStream("resp_lookup", [
                finalAnswer("msg_lead", "Checking now."),
                { ...lookupCall, async: lookup === "async" },
                ...(terminal
                  ? [
                      finalAnswer(
                        "msg_terminal",
                        outcome === "silent" ? "NO_REPLY" : answer,
                        outcome === "silent" ? null : "final_answer",
                      ),
                    ]
                  : []),
              ]);
            }
            return responsesStream("resp_progress", {
              items:
                lookup !== "none"
                  ? [
                      { ...lookupCall, async: lookup === "async" },
                      finalAnswer("msg_progress", "Still checking."),
                    ]
                  : [finalAnswer("msg_progress", "Still checking.", null)],
              endTurn: false,
            });
          }
          return responsesStream("resp_answer", answer);
        },
      },
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    agent.subscribe(async (event) => {
      emit(event);
      await subscription.waitForPendingEvents();
    });
    await agent.prompt("Check the counter.");
    if (outcome === "multipart") {
      expect(sent.join("\n")).toBe("First part.\n" + answer);
      expect(agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        content: [{ text: "First part." }, { text: answer }],
      });
      return;
    }
    expect(sent).toEqual(outcome === "silent" ? [] : [answer]);
    expect(requests).toHaveLength(fresh ? 2 : terminal ? 3 : 4);
    expect(reads).toHaveLength(fresh ? 0 : 19);
    expect(lookups).toEqual(lookup === "none" ? [] : ["lookup"]);
    if (terminal) {
      expect(agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        content: [expect.objectContaining({ text: outcome === "silent" ? "NO_REPLY" : answer })],
      });
      return;
    }
    if (lookup !== "none") {
      expect(requests.at(-1)).toContainEqual(
        expect.objectContaining({
          role: "toolResult",
          toolName: "lookup",
          content: [{ type: "text", text: "lookup result" }],
        }),
      );
    }
    if (outcome === "lead-only" || outcome === "snapshot") {
      expect(agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [expect.objectContaining({ text: answer })],
      });
      return;
    }
    const saved = agent.state.messages.find(
      (m) =>
        m.role === "assistant" &&
        m.content.some((b) => b.type === "text" && b.text === "Still checking."),
    );
    expect(saved).toBeDefined();
    const savedRow = { ...saved, __openclaw: { id: "pending", runId: "lookup" } };
    const snapshot = structuredClone(savedRow);
    const { projectChatDisplayMessages } = await import("../gateway/chat-display-projection.js");
    const withProgress = projectChatDisplayMessages([savedRow], {
      includeCommentaryFallbacks: true,
    });
    const withoutProgress = projectChatDisplayMessages([savedRow]);
    expect(JSON.stringify(withoutProgress)).not.toContain("Still checking.");
    expect(withProgress).toContainEqual(
      expect.objectContaining({
        openclawStreamFallback: expect.objectContaining({
          source: "segment",
          replacementText: "Still checking.",
        }),
      }),
    );
    if (outcome === "unfinished" && lookup === "sync") {
      for (const rows of [withProgress, withoutProgress]) {
        expect(rows.flatMap((row) => row.content)).toContainEqual(
          expect.objectContaining({ type: "toolCall", name: "lookup" }),
        );
      }
    }
    expect(savedRow).toEqual(snapshot);
    expect(requests.at(-1)).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        endTurn: false,
        content: expect.arrayContaining([expect.objectContaining({ text: "Still checking." })]),
      }),
    );
  },
);

const deliveryPaths = [
  { mode: "sync", asyncCall: false, deferred: false },
  { mode: "async", asyncCall: true, deferred: false },
  { mode: "deferred-async", asyncCall: true, deferred: true },
  { mode: "deferred-sync", asyncCall: false, deferred: true },
] as const;
const deliveryCases = [
  { path: "ordinary", attempts: 0, stop: false },
  { path: "ordinary", attempts: 1, stop: false },
  { path: "fresh", attempts: 1, stop: false },
  { path: "independent", attempts: 1, stop: false },
  { path: "denied", attempts: 1, stop: false },
  { path: "denied", attempts: 1, stop: true },
  { path: "unfinished", attempts: 1, stop: false },
  { path: "unfinished", attempts: 1, stop: true },
  { path: "unfinished-fresh", attempts: 1, stop: false },
  { path: "narration", attempts: 1, stop: false },
  { path: "narration", attempts: 1, stop: true },
  { path: "leading", attempts: 1, stop: false },
  { path: "leading", attempts: 1, stop: true },
  { path: "continuation", attempts: 1, stop: false },
  { path: "continuation", attempts: 1, stop: true },
] as const;

it.each(
  (["text_end", "message_end"] as const).flatMap((blockReplyBreak) =>
    deliveryPaths.flatMap((mode) =>
      [
        ...deliveryCases,
        ...(!mode.deferred && !mode.asyncCall
          ? (["leading-pair", "leading-full", "unsigned-pair"] as const).flatMap((path) =>
              [true, false].map((stop) => ({ path, attempts: 1 as const, stop })),
            )
          : []),
      ].map((example) => Object.assign({ blockReplyBreak }, mode, example)),
    ),
  ),
)(
  "delivers $path reads at the correct boundary ($blockReplyBreak, $mode, attempts=$attempts, stop=$stop)",
  async ({ blockReplyBreak, mode, asyncCall, deferred, path, attempts, stop }) => {
    const ordinary = path === "ordinary";
    const unfinished = path === "unfinished" || path === "unfinished-fresh";
    const prior =
      ordinary || path === "leading-full"
        ? 0
        : path === "leading-pair" || path === "unsigned-pair"
          ? 18
          : 19;
    const leading =
      path === "leading" ||
      path === "leading-pair" ||
      path === "leading-full" ||
      path === "unsigned-pair";
    const continuing = path === "continuation";
    const denied =
      leading || continuing || path === "denied" || path === "unfinished" || path === "narration";
    const reads: string[] = [];
    const sent: string[] = [];
    const previews: string[] = [];
    const started = createDeferred();
    const entered = createDeferred();
    const release = createDeferred();
    const textEnded = createDeferred();
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: ["delivery", blockReplyBreak, mode, path, attempts, stop].join("-"),
      blockReplyBreak,
      onBlockReply: async (payload) => {
        if (payload.text) {
          sent.push(payload.text);
        }
      },
      onPartialReply: async (payload) => {
        if (payload.text) {
          previews.push(payload.text);
        }
      },
      onAgentEvent: ({ stream, data }) => {
        if (
          stream === "item" &&
          data.kind === "preamble" &&
          typeof data.progressText === "string"
        ) {
          previews.push(data.progressText);
        }
      },
    });
    const read = {
      ...makeTool("read"),
      parameters: Type.Object({ path: Type.String() }),
      execute: async (_id: string, args: unknown) => {
        if (
          !args ||
          typeof args !== "object" ||
          !("path" in args) ||
          typeof args.path !== "string"
        ) {
          throw new Error("Expected a read path");
        }
        reads.push(args.path);
        const terminate = ordinary || args.path === "fresh.txt";
        if (terminate) {
          started.resolve();
        }
        return { content: [], details: {}, terminate };
      },
    };
    const targetRequest = prior === 0 ? 1 : denied || unfinished ? 2 : 3;
    const tools = [read, { ...read, name: "inspect" }];
    let count = 0;
    const { agent } = captureAgent(deferred ? [] : tools, {
      initialState: { model },
      resolveDeferredTool: deferred
        ? ({ toolCall }) => tools.find((tool) => tool.name === toolCall.name)
        : undefined,
      afterToolOutcome: async ({ executionStarted }) => {
        if (denied && !executionStarted) {
          entered.resolve();
          await release.promise;
        }
      },
      streamFn: () => {
        count++;
        if (prior && count === 1) {
          return responsesStream(
            "resp_start",
            Array.from({ length: prior }, (_, i) => syncLookup(i)),
          );
        }
        if (continuing && count === 3) {
          return responsesStream("resp_followup", answer);
        }
        if (targetRequest === 3 && count === 2) {
          return responsesStream("resp_denied", [syncLookup(19)]);
        }
        if (count !== targetRequest) {
          throw new Error("Unexpected extra request");
        }
        const call = { ...syncLookup(ordinary ? 0 : denied ? 19 : 20), async: asyncCall };
        if (targetRequest === 3 || path === "unfinished-fresh") {
          call.arguments = JSON.stringify({ path: "fresh.txt" });
        }
        if (path === "independent") {
          call.name = "inspect";
        }
        if (path === "unsigned-pair") {
          const text = "I’ll check again";
          const partial = makeAssistantMessage([{ type: "text", text }]);
          return completedResponse(
            makeAssistantMessage([
              ...partial.content,
              ...[18, 19].map((index) => ({
                type: "toolCall" as const,
                id: "call_" + index,
                name: "read",
                arguments: { path: "counter.txt" },
              })),
              { type: "text", text: answer },
            ]),
            [
              { type: "start", partial },
              { type: "text_delta", contentIndex: 0, delta: text, partial },
              { type: "text_end", contentIndex: 0, content: text, partial },
            ],
          );
        }
        if (continuing) {
          return responsesStream("resp_answer", {
            items: [call, finalAnswer("msg_pending", "Not finished yet.")],
            endTurn: false,
          });
        }
        return responsesStream(
          "resp_answer",
          [
            ...(leading
              ? [
                  finalAnswer("msg_lead", "I’ll check again", null),
                  ...Array.from({ length: 19 - prior }, (_, i) => syncLookup(prior + i)),
                ]
              : []),
            call,
            ...(ordinary ? [finalAnswer("msg_progress", "Checking.", "commentary")] : []),
            ...(path === "narration"
              ? [
                  finalAnswer("msg_draft", "I’ll check again", null),
                  { ...syncLookup(20), async: asyncCall },
                ]
              : []),
            finalAnswer("msg_done", answer),
          ],
          asyncCall && !denied && !unfinished ? started.promise : undefined,
          unfinished ? textEnded.promise : undefined,
          leading ? textEnded.promise : undefined,
        );
      },
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: attempts });
    let early: string[] = [];
    let live: string[] = [];
    agent.subscribe(async (event) => {
      if (
        event.type === "message_end" &&
        event.message.role === "assistant" &&
        event.message.responseId === "resp_answer"
      ) {
        early = [...sent];
        live = [...previews];
      }
      emit(event);
      await subscription.waitForPendingEvents();
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_end") {
        textEnded.resolve();
      }
    });
    const run = agent.prompt("Check the counter.");
    onTestFinished(async () => {
      started.resolve();
      textEnded.resolve();
      release.resolve();
      await run;
      subscription.unsubscribe();
    });
    if (denied) {
      await awaitGateBeforeSettlement(
        Promise.all([entered.promise, textEnded.promise]),
        run,
        "Missing denial or text_end",
      );
      expect(sent).toEqual([]);
      if (stop) {
        agent.abort();
      }
      release.resolve();
    }
    await run;
    await subscription.waitForPendingEvents();
    expect(count).toBe(continuing && !stop ? 3 : targetRequest);
    expect(reads).toEqual([
      ...Array<string>(ordinary ? 1 : prior).fill("counter.txt"),
      ...(targetRequest === 3 || path === "unfinished-fresh" ? ["fresh.txt"] : []),
    ]);
    if (ordinary) {
      expect(live).toContain("Checking.");
      expect(live).toContain(answer);
    }
    if (!denied && !unfinished) {
      expect(early).toEqual(blockReplyBreak === "text_end" ? [answer] : []);
    }
    expect(sent).toEqual(stop ? [] : [answer]);
  },
);

it.each([
  { prior: 18, attempts: 1, kind: "marked", live: true },
  { prior: 19, attempts: 1, kind: "marked", live: false },
  { prior: 18, attempts: 0, kind: "unmarked", live: true },
  { prior: 18, attempts: 1, kind: "unmarked", live: false },
  { prior: 18, attempts: 1, kind: "multipart", live: false },
  { prior: 18, attempts: 1, kind: "commentary-first", live: false },
  { prior: 18, attempts: 1, kind: "commentary-last", live: false },
  { prior: 18, attempts: 1, kind: "done-only", live: false },
  { prior: 18, attempts: 1, kind: "stop-unmarked", live: false },
  { prior: 19, attempts: 1, kind: "stop-marked", live: false },
  { prior: 18, attempts: 1, kind: "stop-released", live: true },
  { prior: 18, attempts: 1, kind: "stop-completion", live: false },
  { prior: 18, attempts: 1, kind: "stop-provider", live: false },
  { prior: 18, attempts: 1, kind: "provider-abort", live: false },
  { prior: 18, attempts: 1, kind: "stop-error", live: false },
  { prior: 18, attempts: 1, kind: "provider-error", live: false },
  { prior: 18, attempts: 1, kind: "done-error", live: false },
  { prior: 18, attempts: 1, kind: "done-abort", live: false },
  { prior: 18, attempts: 1, kind: "silent", live: false },
] as const)(
  "settles a $kind answer after $prior reads (attempts=$attempts)",
  async ({ prior, attempts, kind, live }) => {
    const note = finalAnswer("msg_note", "Checking.", "commentary");
    const result = finalAnswer("msg_text", answer, null);
    const response = {
      marked: [finalAnswer("msg_text", answer)],
      unmarked: [result],
      multipart: [finalAnswer("msg_first", "First part.", null), result],
      "commentary-first": [note, result],
      "commentary-last": [result, note],
      "done-only": [note, result],
      "stop-unmarked": [result],
      "stop-marked": [finalAnswer("msg_text", answer)],
      "stop-released": [finalAnswer("msg_text", answer)],
      "stop-completion": [result],
      "stop-provider": [result],
      "provider-abort": [result],
      "stop-error": [result],
      "provider-error": [result],
      "done-error": [result],
      "done-abort": [result],
      silent: [note, finalAnswer("msg_silent", "NO_REPLY", null)],
    }[kind];
    const sent: string[] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "text-only-" + prior,
      blockReplyBreak: "text_end",
      onBlockReply: async (payload) => {
        if (payload.text) {
          sent.push(payload.text);
        }
      },
    });
    onTestFinished(() => subscription.unsubscribe());
    const reads: string[] = [];
    const { agent, requests, events } = captureAgent(
      [{ ...makeTool("read", reads), parameters: Type.Object({ path: Type.String() }) }],
      {
        initialState: { model },
        streamFn: () => {
          if (requests.length === 1) {
            return responsesStream(
              "resp_prior",
              Array.from({ length: prior }, (_, i) => syncLookup(i)),
            );
          }
          if (
            kind === "stop-provider" ||
            kind === "provider-abort" ||
            kind === "stop-error" ||
            kind === "provider-error" ||
            kind === "done-error" ||
            kind === "done-abort"
          ) {
            const partial = makeAssistantMessage([{ type: "text", text: answer }]);
            return completedResponse(
              {
                ...partial,
                stopReason: kind.endsWith("error") ? "error" : "aborted",
                errorMessage: "Provider stopped",
                usage: { ...partial.usage, input: 10, output: 2, totalTokens: 12 },
              },
              kind.startsWith("done-")
                ? []
                : [
                    { type: "start", partial },
                    { type: "text_delta", contentIndex: 0, delta: answer, partial },
                    { type: "text_end", contentIndex: 0, content: answer, partial },
                  ],
            );
          }
          if (kind !== "done-only" && kind !== "stop-completion") {
            return responsesStream("resp_text", response);
          }
          const output = createResponsesAssistantOutput(model);
          return completedResponse({
            ...output,
            stopReason: "stop",
            usage: { ...output.usage, input: 10, output: 2, totalTokens: 12 },
            content: response.map(({ id, phase, content }) => ({
              type: "text",
              text: content[0]!.text,
              textSignature: JSON.stringify({ v: 1, id, phase }),
            })),
          });
        },
      },
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: attempts });
    let atTextEnd: string[] = [];
    agent.subscribe(async (event) => {
      emit(event);
      await subscription.waitForPendingEvents();
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_end") {
        atTextEnd = [...sent];
        if (kind.startsWith("stop-") && kind !== "stop-completion") {
          agent.abort();
        }
      }
      if (
        kind === "stop-completion" &&
        event.type === "message_start" &&
        event.message.role === "assistant" &&
        requests.length === 2
      ) {
        agent.abort();
      }
    });
    await agent.prompt("Check the counter.");
    expect(requests).toHaveLength(2);
    expect(reads).toHaveLength(prior);
    expect(atTextEnd).toEqual(live ? [answer] : []);
    if (
      kind === "provider-abort" ||
      kind === "provider-error" ||
      kind === "done-abort" ||
      kind === "done-error"
    ) {
      expect(sent).toEqual([]);
      expect(agent.state.messages.findLast((m) => m.role === "assistant")).toMatchObject({
        stopReason: kind.endsWith("error") ? "error" : "aborted",
        errorMessage: "Provider stopped",
        content: [{ type: "text", text: answer }],
        usage: { input: 10, output: 2, totalTokens: 12 },
      });
      return;
    }
    if (kind.startsWith("stop-")) {
      expect(sent).toEqual(live ? [answer] : []);
      const assistants = agent.state.messages.filter((m) => m.role === "assistant");
      expect(assistants).toHaveLength(2);
      expect(events.findLast((event) => event.type === "turn_end")?.message).toEqual(
        assistants.at(-1),
      );
      expect(assistants.at(-1)).toMatchObject({
        stopReason: "aborted",
        ...(kind === "stop-provider" ? { errorMessage: "Provider stopped" } : {}),
        content: [{ type: "text", text: live ? answer : "" }],
        usage: { input: 10, output: 2, totalTokens: 12 },
      });
      return;
    }
    if (kind === "commentary-first" || kind === "commentary-last" || kind === "done-only") {
      const last = agent.state.messages.findLast((message) => message.role === "assistant");
      expect(extractStoredAssistantText(last)).toBe(answer);
      expect(last?.content).toContainEqual(
        expect.objectContaining({
          type: "text",
          text: answer,
          textSignature: JSON.stringify({ v: 1, id: "msg_text" }),
        }),
      );
    }
    expect(sent).toEqual(
      kind === "silent" ? [] : [kind === "multipart" ? "First part.\n" + answer : answer],
    );
  },
);

it.each(
  [
    {
      name: "sends only the lookup-backed answer when an async draft first appears at stop",
      terminal: false,
    },
    {
      name: "delivers the stop-only independent answer once after a terminal async result",
      terminal: true,
    },
  ].flatMap((testCase) =>
    [false, true].map((streamed) => ({
      name: testCase.name,
      terminal: testCase.terminal,
      streamed,
    })),
  ),
)("$name (streamed prefix=$streamed)", async ({ terminal, streamed }) => {
  const sent: string[] = [];
  const { emit, subscription } = createSubscribedSessionHarness({
    runId: "snapshot-lookup",
    blockReplyBreak: "message_end",
    onBlockReply: async ({ text }) => {
      if (text) {
        sent.push(text);
      }
    },
  });
  onTestFinished(() => subscription.unsubscribe());
  const call = {
    type: "toolCall" as const,
    name: "lookup",
    id: "lookup_1",
    arguments: {},
    async: true as const,
  };
  const prefix = makeAssistantMessage([call]);
  const draft = { type: "text" as const, text: terminal ? "Independent." : "Unconfirmed." };
  const confirmed = { type: "text" as const, text: "Confirmed." };
  const executed: string[] = [];
  const lookup = makeTool("lookup", executed);
  const { agent, events, requests } = captureAgent(
    [
      {
        ...lookup,
        execute: async (...args) => ({ ...(await lookup.execute(...args)), terminate: terminal }),
      },
    ],
    {
      streamFn: () =>
        requests.length === 1
          ? completedResponse(
              { ...prefix, stopReason: "stop", content: [call, draft] },
              streamed
                ? [
                    { type: "start", partial: prefix },
                    { type: "toolcall_end", contentIndex: 0, toolCall: call, partial: prefix },
                  ]
                : [],
            )
          : completedResponse(makeAssistantMessage([confirmed])),
    },
  );
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
  agent.subscribe(async (event) => {
    emit(event);
    await subscription.waitForPendingEvents();
  });
  await agent.prompt("Check.");
  await subscription.waitForPendingEvents();
  expect(executed).toHaveLength(1);
  expect(requests).toHaveLength(terminal ? 1 : 2);
  expect(sent).toEqual([terminal ? draft.text : confirmed.text]);
  const candidate = (message: (typeof agent.state.messages)[number]) =>
    message.role === "assistant" &&
    message.content.some((block) => block.type === "text" && block.text === draft.text);
  const saved = agent.state.messages.filter(candidate);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({
    openclawSplitAnswer: true,
    ...(terminal ? {} : { endTurn: false }),
  });
  expect(
    isVisibleAssistantResultEventForRun(
      { message: attachSessionTranscriptRunId(saved[0]!, "snapshot-lookup") },
      "snapshot-lookup",
    ),
  ).toBe(terminal);
  expect(
    events.filter((event) => event.type === "message_end" && candidate(event.message)),
  ).toHaveLength(1);
  if (!terminal) {
    expect(requests[1]).toEqual([
      expect.objectContaining({ role: "user" }),
      { ...saved[0], content: [call, draft] },
      expect.objectContaining({ role: "toolResult", toolCallId: call.id }),
    ]);
    expect(requests[1]).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolCallId: call.id }),
    );
  }
});

it.each(["before", "after", "between", "narration", "corrected"] as const)(
  "keeps streamed progress out of fresh lookup replies (%s)",
  async (kind) => {
    const sent: string[] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "fresh-stream-" + kind,
      blockReplyBreak: "text_end",
      onBlockReply: async ({ text }) => {
        if (text) {
          sent.push(text);
        }
      },
    });
    onTestFinished(() => subscription.unsubscribe());
    const lookup = {
      type: "toolCall" as const,
      name: "lookup",
      id: "lookup_1",
      arguments: {},
      ...(kind === "narration" ? {} : { async: true as const }),
    };
    const draft = {
      type: "text" as const,
      text: "Checking.",
      textSignature: JSON.stringify(
        kind === "narration"
          ? { v: 1, anthropicProgressUpdate: "progress" }
          : { v: 1, id: "draft", phase: "final_answer" },
      ),
    };
    const after = kind === "after" || kind === "corrected";
    const between = kind === "between";
    const prior = kind === "before" ? [] : [lookup];
    const partial = makeAssistantMessage([...prior, draft]);
    const settled = kind === "corrected" ? { ...draft, text: "Still checking." } : draft;
    const result = {
      ...partial,
      stopReason: kind === "narration" ? ("toolUse" as const) : ("stop" as const),
      content:
        kind === "before"
          ? [draft, lookup]
          : between
            ? [lookup, draft, { ...lookup, id: "lookup_2" }]
            : [...prior, settled],
    };
    const executions: string[] = [];
    const { agent, requests, events } = captureAgent([makeTool("lookup", executions)], {
      streamFn: () =>
        requests.length === 1
          ? completedResponse(result, [
              { type: "start", partial: makeAssistantMessage([]) },
              ...(between
                ? [
                    {
                      type: "toolcall_end" as const,
                      toolCall: lookup,
                      partial: makeAssistantMessage([lookup]),
                      contentIndex: 0,
                    },
                  ]
                : []),
              { type: "text_delta", delta: draft.text, contentIndex: prior.length, partial },
              { type: "text_end", content: draft.text, contentIndex: prior.length, partial },
            ])
          : completedResponse(
              makeAssistantMessage([
                {
                  type: "text",
                  text: after ? "Confirmed." : "NO_REPLY",
                },
              ]),
            ),
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    agent.subscribe(async (event) => {
      emit(event);
      await subscription.waitForPendingEvents();
    });
    await agent.prompt("Check.");
    await subscription.waitForPendingEvents();
    expect(executions).toHaveLength(between ? 2 : 1);
    expect(requests).toHaveLength(2);
    const closes = events.filter(
      (event) =>
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_end" &&
        [draft.text, settled.text].includes(event.assistantMessageEvent.content),
    );
    expect(closes).toMatchObject([
      {
        holdForToolSettlement: true,
        assistantMessageEvent: {
          contentIndex: kind === "narration" ? 1 : 0,
          content: settled.text,
        },
      },
    ]);
    const savedAt = events.findIndex(
      (event) =>
        event.type === "message_end" &&
        event.message.role === "assistant" &&
        event.message.content.some((b) => b.type === "text" && b.text === settled.text),
    );
    expect(events.findIndex((event) => event === closes[0])).toBeLessThan(savedAt);
    expect.soft(sent).toEqual(after ? ["Confirmed."] : []);
    const stored = agent.state.messages.find(
      (m) =>
        m.role === "assistant" &&
        m.content.some((b) => b.type === "text" && b.text === settled.text),
    );
    expect(stored).toMatchObject({
      openclawSplitAnswer: true,
      ...(after ? { endTurn: false } : { stopReason: "toolUse" }),
    });
    const { projectChatDisplayMessages } = await import("../gateway/chat-display-projection.js");
    const row = { ...stored, __openclaw: { id: "saved-progress" } };
    expect(JSON.stringify(projectChatDisplayMessages([row]))).not.toContain(settled.text);
    expect(projectChatDisplayMessages([row], { includeCommentaryFallbacks: true })).toContainEqual(
      expect.objectContaining({
        openclawStreamFallback: expect.objectContaining({ replacementText: settled.text }),
      }),
    );
  },
);

it("keeps a signed chunk released before Stop interrupts text_delta", async () => {
  const sent: string[] = [];
  const { emit, subscription } = createSubscribedSessionHarness({
    runId: "stop-chunk",
    blockReplyBreak: "text_end",
    blockReplyChunking: { minChars: 8, maxChars: 32, breakPreference: "paragraph" },
    onBlockReply: async ({ text }) => {
      if (text) {
        sent.push(text);
      }
    },
  });
  onTestFinished(() => subscription.unsubscribe());
  const text = [
    answer,
    "Take the first door on the right.",
    "Ask for the blue form at the desk.",
  ].join("\n\n");
  const { agent } = captureAgent([makeTool("read")], {
    initialState: { model },
    streamFn: () => responsesStream("resp_long", text),
  });
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
  let atStop: string[] = [];
  agent.subscribe(async (event) => {
    emit(event);
    await subscription.waitForPendingEvents();
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      atStop = [...sent];
      agent.abort();
    }
  });
  await agent.prompt("Where is the counter?");
  expect(atStop[0]).toBe(answer);
  expect(sent).toEqual(atStop);
  const last = agent.state.messages.findLast((m) => m.role === "assistant");
  expect(last).toMatchObject({ stopReason: "aborted", usage: { totalTokens: 12 } });
  expect(last?.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(answer) });
});

function splitAtEveryBoundary(source: string) {
  return Array.from(
    { length: source.length - 1 },
    (_, offset) => [source.slice(0, offset + 1), source.slice(offset + 1)] as const,
  );
}

it.each<{
  text: Parameters<typeof captureBlockedReply>[0];
  recover: boolean;
  delivered: string[];
  enforce?: boolean;
  followUp?: string;
}>([
  { text: "<final>[[reply_to_current]]</final>", recover: true, delivered: [answer] },
  {
    text: "Checking again. <final>[[reply_to_current]]</final>",
    recover: true,
    delivered: [answer],
  },
  { text: "Checking again. <final>NO_REPLY</final>", recover: false, delivered: [] },
  {
    text: "Checking again. <final>NO_REPLY [[reply_to_current]]</final>",
    recover: false,
    delivered: [],
  },
  {
    text: "<final>NO_REPLY [[reply_to:42]] [[audio_as_voice]]</final>",
    recover: false,
    delivered: [],
  },
  {
    text: "<final>NO_REPLY `[[reply_to_current]]`</final>",
    recover: false,
    delivered: ["NO_REPLY `[[reply_to_current]]`"],
  },
  {
    text: "Checking again. <final>[[reply_to_current]] NO_REPLY</final>",
    recover: false,
    delivered: [],
  },
  { text: "<final>[[reply_to:42]] [[audio_as_voice]]</final>", recover: true, delivered: [answer] },
  { text: "<final></final>", recover: true, delivered: [answer] },
  { text: "<final>NO_REPLY</final>", recover: false, delivered: [] },
  { text: "NO_REPLY", recover: false, delivered: [] },
  {
    text: '[TOOL_RESULT] output: {"value":"`"} [/TOOL_RESULT]\n<final>Use `counter`.</final>',
    recover: false,
    delivered: ["Use `counter`."],
  },
  {
    text: '[TOOL_RESULT] {"output":"found `"} [/TOOL_RESULT]\n<final>Use `counter`.</final>',
    recover: false,
    delivered: ["Use `counter`."],
  },
  {
    text: '[TOOL_RESULT] "<final>internal output</final>" [/TOOL_RESULT]',
    recover: true,
    delivered: [answer],
  },
  {
    text: ["```", "console.log(42);\n```"],
    enforce: false,
    recover: false,
    delivered: ["```\nconsole.log(42);\n```"],
  },
  ...splitAtEveryBoundary("<final>").map(([left, right]) => ({
    text: [
      left,
      {
        type: "text" as const,
        text: "Checking.",
        textSignature: JSON.stringify({ v: 1, id: "gap", phase: "commentary" }),
      },
      right + "Done</final>",
    ],
    recover: true,
    delivered: [answer],
  })),
  {
    text: [
      "<fin",
      {
        type: "text",
        text: "Checking.",
        textSignature: JSON.stringify({ v: 1, id: "note", phase: "commentary" }),
      },
      "al>Done</final>",
    ],
    recover: true,
    delivered: [answer],
  },
  {
    text: [
      "[Tool Result for ID lookup]\n~~~text\n[Tool Call: lookup]\ninternal output\n~~~",
      "NO_REPLY",
    ],
    enforce: false,
    recover: false,
    delivered: [],
  },
  {
    text: ["```", "const n = 1;\n```"],
    enforce: false,
    recover: false,
    delivered: ["```\nconst n = 1;\n```"],
  },
  {
    text: ['[Tool Result for ID lookup]\n{"count":', "1} internal output", "NO_REPLY"],
    enforce: false,
    recover: false,
    delivered: [],
  },
  {
    text: ["[Tool Result for ID lookup", "[Read the report](report.pdf)"],
    enforce: false,
    recover: false,
    delivered: ["[Read the report](report.pdf)"],
  },
  ...["[INFO] internal output", "[2026-01-01] internal output", "{status} internal output"].map(
    (log) => ({
      text: ["[Tool Result for ID lookup]\n" + log, "NO_REPLY"],
      enforce: false,
      recover: false,
      delivered: [],
    }),
  ),
  {
    text: ["```", "const name = `counter`;\n<tool_call>{}</tool_call>\n```"],
    enforce: false,
    recover: false,
    delivered: ["```\nconst name = `counter`;\n<tool_call>{}</tool_call>\n```"],
  },
  {
    text: [
      "[Tool Result for ID hidden]\n~~~text",
      "~~~\n[Tool Result for ID example]\nliteral\n~~~",
    ],
    enforce: false,
    recover: false,
    delivered: ["~~~\n[Tool Result for ID example]\nliteral\n~~~"],
  },
  {
    text: ["~~~ts\nexample\n~~~", "[Tool Result for ID hidden]\nhidden"],
    enforce: false,
    recover: false,
    delivered: ["~~~ts\nexample\n~~~"],
  },
  {
    text: ['<tool_call>{"value":"escaped \\', '""}</tool_call><final>Counter B.</final>'],
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: ["<final>\n```", "python\nprint(42)\n```\n</final>"],
    recover: false,
    delivered: ["```python\nprint(42)\n```"],
  },
  {
    text: ["<final>\n~~~~~~~~~md\nfirst\n~~~", "~~~", "~~~\n</final>"],
    recover: false,
    delivered: ["~~~~~~~~~md\nfirst\n~~~~~~~~~"],
  },
  {
    text: [
      "[Tool Result for ID hidden]\n~~~text",
      "~~~text\n[Tool Result for ID example]\nliteral\n~~~",
    ],
    enforce: false,
    recover: false,
    delivered: ["~~~text\n[Tool Result for ID example]\nliteral\n~~~"],
  },
  {
    text: ["~~~~~~md\n~~~", "~~", "After\n~~~~~~"],
    enforce: false,
    recover: false,
    delivered: ["~~~~~~md\n~~~\n~~\nAfter\n~~~~~~"],
  },
  {
    text: ["~~~~~~md\n~~~", "~~", "~\nAfter"],
    enforce: false,
    recover: false,
    delivered: ["~~~~~~md\n~~~~~~\nAfter"],
  },
  {
    text: "[TOOL_RESULT]\noutput: lookup log\nTool result: OK [/TOOL_RESULT]\nCounter B.",
    enforce: false,
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: ["~~~~~~md\n~~~", "~~\nAfter\n~~~~~~"],
    enforce: false,
    recover: false,
    delivered: ["~~~~~~md\n~~~\n~~\nAfter\n~~~~~~"],
  },
  ...[
    '<tool_call>{"query":"internal output"}</tool_call>',
    '[Tool Call: lookup]\nArguments: {"query":"internal output"}',
    '[TOOL_RESULT] {"output":"internal output"} [/TOOL_RESULT]',
    "[[reply_to_current]]",
    "[[reply_to:42]]",
    "[[audio_as_voice]]",
  ].flatMap((marker) =>
    splitAtEveryBoundary(marker).map(([left, right]) => ({
      text: [left, right + " NO_REPLY"],
      enforce: false,
      recover: false,
      delivered: [],
    })),
  ),
  {
    text: ["~~~xml\n<tool_", "call>{}</tool_call>\n~~~"],
    enforce: false,
    recover: false,
    delivered: ["~~~xml\n<tool_\ncall>{}</tool_call>\n~~~"],
  },
  ...["NO_REPLY", "Counter B."].map((reply) => ({
    text: ['[Tool Result for ID lookup]\n{"output":"prefix\\', '"internal output"}', reply],
    enforce: false,
    recover: false,
    delivered: reply === "NO_REPLY" ? [] : [reply],
  })),
  {
    text: "<final>Counter B.\nTool result: couldn't read the file</final>\nOutside.",
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: ['Tool result: {"content":"[Tool Result for ID old]"}', "Counter B."],
    enforce: false,
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: "<final>~~~xml\n<tool_call>{}</tool_call>\n~~~\n</final>\n<final>~~~xml\n<tool_call>{}</tool_call>\n~~~\n</final>",
    recover: false,
    delivered: ["~~~xml\n<tool_call>{}</tool_call>\n~~~\n\n~~~xml\n<tool_call>{}</tool_call>\n~~~"],
  },
  ...[
    '[TOOL_RESULT] {"output":"[/TOOL_RESULT]<final>internal output</final>"} [/TOOL_RESULT]',
    '[TOOL_CALL] {tool => "lookup", args => {"query":"[/TOOL_CALL]<final>internal output</final>"}} [/TOOL_CALL]',
  ].flatMap((payload) => [
    { text: payload, recover: true, delivered: [answer] },
    { text: payload + "\n<final>Counter B.</final>", recover: false, delivered: ["Counter B."] },
  ]),
  {
    text: ["<final>\n````md\n```js\nfirst\n```", "```python\nsecond\n```\n````\n</final>"],
    recover: false,
    delivered: ["````md\n```js\nfirst\n```\n```python\nsecond\n```\n````"],
  },
  {
    text: ["~~~ts\nfirst\n~~~", "<final>~~~xml\n<tool_call>{}</tool_call>\n~~~\n</final>"],
    recover: false,
    delivered: ["~~~xml\n<tool_call>{}</tool_call>\n~~~"],
  },
  {
    text: '[Tool Result for ID lookup]\n{"output":"ok"}\n[Tool Call: next]\nArguments: {}\n<final>Done.</final>',
    recover: false,
    delivered: ["Done."],
  },
  {
    text: "````md\n<final>```js\n````",
    enforce: false,
    recover: false,
    delivered: ["````md\n<final>```js\n````"],
  },
  {
    text: "`<final>`\n<final>~~~xml\n</final>\n~~~\n</final>",
    recover: false,
    delivered: ["~~~xml\n</final>\n~~~"],
  },
  {
    text: ["<final>~~~text", "[Tool Result for ID example]\nliteral output", "~~~\n</final>"],
    recover: false,
    delivered: ["~~~text\n[Tool Result for ID example]\nliteral output\n~~~"],
  },
  {
    text: ["<final>\n````md\n```", "literal output\n````\n</final>"],
    recover: false,
    delivered: ["````md\n```\nliteral output\n````"],
  },
  {
    text: "<final>~~~xml\n</final>\n~~~\n</final>",
    recover: false,
    delivered: ["~~~xml\n</final>\n~~~"],
  },
  ...["NO_REPLY", "Counter B."].flatMap((reply) =>
    splitAtEveryBoundary('[Tool Result for ID lookup]\n{"output":"internal output"}').map(
      (parts) => ({
        text: [...parts, reply],
        enforce: false,
        recover: false,
        delivered: reply === "NO_REPLY" ? [] : [reply],
      }),
    ),
  ),
  ...splitAtEveryBoundary('<final lang="en">').map(([left, right]) => ({
    text: [left, right + "Counter B.</final>"],
    recover: false,
    delivered: ["Counter B."],
  })),
  ...splitAtEveryBoundary("</final>").map(([left, right]) => ({
    text: ["<final>Counter B." + left, right],
    recover: false,
    delivered: ["Counter B."],
  })),
  {
    text: '<final lang="en">~~~xml\n<tool_call>{}</tool_call>\n~~~\n</final>',
    recover: false,
    delivered: ["~~~xml\n<tool_call>{}</tool_call>\n~~~"],
  },
  {
    text: [
      '[Tool Result for ID lookup]\n{"title":"[Tool Guide]","detail":"internal output"}',
      "NO_REPLY",
    ],
    enforce: false,
    recover: false,
    delivered: [],
  },
  {
    text: "<final>~~~xml\n<tool_call>{}</tool_call>\n~~~\n</final>",
    recover: false,
    delivered: ["~~~xml\n<tool_call>{}</tool_call>\n~~~"],
  },
  { text: "[[reply_to_current]] NO_REPLY", recover: false, delivered: [] },
  {
    text: "<final>[[reply_to_current]] Counter B.</final>",
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: "<final>`[[reply_to_current]]`</final>",
    recover: false,
    delivered: ["`[[reply_to_current]]`"],
  },
  {
    text: '<tool_call>{"example":"<final>Done</final>"}</tool_call>',
    recover: true,
    delivered: [answer],
  },
  {
    text: "",
    followUp: "Checking again. <final>[[reply_to_current]] NO_REPLY</final>",
    recover: true,
    delivered: [],
  },
  {
    text: '<tool_call>{"example":"<think>"}</tool_call><final>Counter B.</final>',
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: '[TOOL_RESULT] {"output":"<think>"} [/TOOL_RESULT]<final>Counter B.</final>',
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: '[TOOL_RESULT] {"output":"<think>"} [ /TOOL_RESULT]<final>Counter B.</final>',
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: "<relevant-memories><think></relevant-memories><final>Counter B.</final>",
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: '[Tool Call: lookup]\nArguments: {"query":"<think>"}\n<final>Counter B.</final>',
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: "<think>I saw <relevant-memories></think><final>Counter B.</final>",
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: ['<tool_call>{"q":', '"x"}</tool_call>Counter B.'],
    enforce: false,
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: [
      "~~~text\nexample",
      "~~~\n[Tool Result for ID lookup]\nhidden",
      "<final>Counter B.</final>",
    ],
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: ["~~~ts\nexample\n~~~", "[Tool Result for ID lookup]\nHidden result", "Counter B."],
    enforce: false,
    recover: false,
    delivered: ["~~~ts\nexample\n~~~\nCounter B."],
  },
  {
    text: ["[Tool Result for ID lookup]\nHidden result", "Counter B."],
    enforce: false,
    recover: false,
    delivered: ["Counter B."],
  },
  ...[
    ["[Tool Result for ID lookup]\n<fi", "<final>Counter B.</final>"],
    ["[Tool Result for ID lookup]\n~~~text\nhidden", "<fi", "nal>Counter B.</final>"],
    ['Tool result: {"content":"[Tool Result for ID old]"}\n<final>Counter B.', "</final>"],
    ["[Tool Result for ID lookup", "]\ninternal output", "<final>Counter B.</final>"],
    [
      "[Tool Result for ID file]\n~~~text\npartial",
      "[Tool Result for ID lookup]\ninternal output",
      "<final>Counter B.</final>",
    ],
    '<tool_call>{"query":"[Tool Result for ID previous]"}</tool_call><final>Counter B.</final>',
    [
      '<tool_call>{"query":"[Tool Result for ID previous]"}</tool_call>',
      "<final>Counter B.</final>",
    ],
    ["Tool result: <think>", "<final>Counter B.</final>"],
    [
      '<minimax:tool_call><invoke name="lookup">{"q":"[Tool Result for ID old]"}</invoke></minimax:tool_call><final>Counter B.</final>',
      "Outside.",
    ],
    [
      '[Tool Call: lookup]\nArguments: {"query":"[Tool Result for ID old]"}\n<final>Counter B.</final>',
      "Outside.",
    ],
    [
      "<relevant-memories>[Tool Result for ID lookup]</relevant-memories>",
      "<final>Counter B.</final>",
    ],
    [
      '[TOOL_RESULT] {"output":"[Tool Result for ID previous]"} [/TOOL_RESULT]',
      "<final>Counter B.</final>",
    ],
    "Tool result: <think>\n<final>Counter B.</final>",
    "<think>I considered <tool_call>{}</think><final>Counter B.</final><tool_call>{}</tool_call>",
    "<think>I saw [TOOL_RESULT] {}</think><final>Counter B.</final>[TOOL_RESULT] {} [/TOOL_RESULT]",
    '<tool_call>{"query":"[TOOL_RESULT] output: pending"}</tool_call><final>Counter B.</final>[TOOL_RESULT] output: ok [/TOOL_RESULT]',
    '[Tool Result for ID lookup]\n{"output":"<final>~~~text"}\n<final>Counter B.</final>',
    "[TOOL_RESULT] output: <tool_call>{} [/TOOL_RESULT]\n<final>Counter B.</final>\n<tool_call>{}</tool_call>",
    "Tool result: <tool_call>{}\n<final>Counter B.</final>\n<tool_call>{}</tool_call>",
    "Tool result: [TOOL_RESULT] output: started\n<final>Counter B.</final>\n[TOOL_RESULT] {} [/TOOL_RESULT]",
    '[Tool Result for ID lookup]\n{"output":"ok"}\n<think>Checked.</think><final>Counter B.</final>',
    [
      '[Tool Result for ID lookup]\n{"output":"o',
      'k"}\n<think>Checked.</think><final>Counter B.</final>',
    ],
    "Tool result: <relevant-memories>\n<final>Counter B.</final>\n<relevant-memories>context</relevant-memories>",
    ["[Tool Result for ID lookup]\n<fi", "<final>Counter B.</final> [[reply_to_", "current]]"],
    ...[
      '<tool_call>{"query":"<relevant-memories>"}</tool_call>',
      '[TOOL_RESULT] {"output":"<relevant-memories>"} [/TOOL_RESULT]',
      '[TOOL_CALL] {tool => "lookup", args => {"query":"<relevant-memories>"}} [/TOOL_CALL]',
      '[Tool Call: lookup]\nArguments: {"query":"<relevant-memories>"}\n',
    ].map(
      (payload) =>
        payload + "<final>Counter B.</final><relevant-memories>internal output</relevant-memories>",
    ),
    '[TOOL_RESULT] {"output":"<relevant-memories>"} [/TOOL_RESULT]\n<final>Counter B.</final>\n<relevant-memories>context</relevant-memories>',
    '[Tool Result for ID lookup]\n{"output":"<final>internal output</final>"}\n<final>Counter B.</final>',
    "<think>Checking.\nTool result: couldn't open file</think>\n<final>Counter B.</final>",
    "[TOOL_RESULT] output: couldn't read the file [/TOOL_RESULT]\n<final>Counter B.</final>",
    "Tool result: <output><think></output>\n<final>Counter B.</final>",
    "<final>Counter B.\nTool result: <think>quoted</think>\n</final>",
    "<final>Counter B.\nTool result: <output><think></output></final>\nOutside.",
    "<think>Checking.\nTool result: <output><think></output></think>\n<final>Counter B.</final>",
    "<think>I saw [TOOL_RESULT] {}</think><final>Counter B.</final>",
    "<think>I saw [Tool Result for ID lookup] earlier.</think><final>Counter B.</final>",
    ["<think>I saw", "[Tool Result for ID lookup] earlier.</think><final>Counter B.</final>"],
  ].map((text) => ({ text, recover: false, delivered: ["Counter B."] })),
  {
    text: "<think>I considered <tool_call>{}</think><final>Counter B.</final>",
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: ["~~~md\nExample\n~~~", "<final>Counter B.</final>"],
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: '[TOOL_RESULT] {"output":"<final>Done</final>"} [/TOOL_RESULT]',
    recover: true,
    delivered: [answer],
  },
  {
    text: "<relevant-memories><final>Done</final></relevant-memories>",
    recover: true,
    delivered: [answer],
  },
  { text: ["<fin", "al>Counter B.</final>"], recover: false, delivered: ["Counter B."] },
  { text: "<|im_end|>", enforce: false, recover: true, delivered: [answer] },
  { text: "<|im_end|>\n<|im_end|>", enforce: false, recover: true, delivered: [answer] },
  { text: "───", enforce: false, recover: true, delivered: [answer] },
  { text: "`<|im_end|>`", enforce: false, recover: false, delivered: ["`<|im_end|>`"] },
  { text: "<tool_call>", enforce: false, recover: true, delivered: [answer] },
  {
    text: '[Tool Call: lookup]\nArguments: {"query":"internal output',
    enforce: false,
    recover: true,
    delivered: [answer],
  },
  ...[true, false].map((recover) => ({
    text:
      'Tool result: <tool_call>{\n  "query": "internal output"\n}</tool_call>' +
      (recover ? "" : "\n" + answer),
    enforce: false,
    recover,
    delivered: [answer],
  })),
  ...[true, false].map((recover) => ({
    text: 'Tool call: {\n  "query": "internal output"\n}' + (recover ? "" : "\n" + answer),
    enforce: false,
    recover,
    delivered: [answer],
  })),
  {
    text: '<tool_call>{"query":"<function name"}</tool_call><final>Done.</final>',
    recover: false,
    delivered: ["Done."],
  },
  ...[true, false].map((recover) => ({
    text: 'Tool call: lookup\n  {"query":"internal output"}' + (recover ? "" : "\n" + answer),
    enforce: false,
    recover,
    delivered: [answer],
  })),
  ...[true, false].flatMap((sameItem) => {
    const signed = (parts: string[]) =>
      parts.map((text, index) => ({
        type: "text" as const,
        text,
        textSignature: JSON.stringify({
          v: 1,
          phase: "final_answer",
          id: sameItem ? "message" : "message-" + index,
        }),
      }));
    const json = '{"counter":"B"}';
    const tagged = (parts: string[]) => ({
      text: signed(parts),
      recover: !sameItem,
      delivered: [sameItem ? "Done." : answer],
    });
    const trace = (header: string, withProgress = false) => {
      const text = signed([header, json]);
      if (withProgress) {
        text.splice(1, 0, {
          type: "text",
          text: "Checking.",
          textSignature: JSON.stringify({ v: 1, id: "note", phase: "commentary" }),
        });
      }
      return { text, enforce: false, recover: sameItem, delivered: [sameItem ? answer : json] };
    };
    return [
      tagged(["<fi", "nal>Done.</final>"]),
      tagged(["<final", ">Done.</final>"]),
      trace("[Tool Result for ID lookup]"),
      trace("Tool call: lookup"),
      trace("Tool call: lookup", true),
      trace("Tool call: lookup\nArguments:", true),
      trace("<tool_call>"),
      trace("<tool_call>", true),
      {
        text: signed(["~~~sh\necho ready", "~~~\nTool call: lookup\nArguments:", json]),
        enforce: false,
        recover: false,
        delivered: ["~~~sh\necho ready\n~~~" + (sameItem ? "" : "\n" + json)],
      },
    ];
  }),
  ...[true, false].map((recover) => ({
    text:
      'Tool call: exec arguments: {\n "query":"internal output"\n}' +
      (recover ? "" : "\n" + answer),
    enforce: false,
    recover,
    delivered: [answer],
  })),
  {
    text: 'Tool call: lookup\n  [{"query":"internal output"}]',
    enforce: false,
    recover: true,
    delivered: [answer],
  },
  {
    text: "🛠️ Exec: grep -F '{' report.txt\n<final>Done.</final>",
    recover: false,
    delivered: ["Done."],
  },
  ...[true, false].map((sameItem) => ({
    text: ["[[reply_to_", "current]] NO_REPLY"].map((text, index) => ({
      type: "text" as const,
      text,
      textSignature: JSON.stringify({
        v: 1,
        phase: "final_answer",
        id: sameItem ? "one" : "item-" + index,
      }),
    })),
    enforce: false,
    recover: false,
    delivered: sameItem ? [] : ["[[reply_to_\ncurrent]] NO_REPLY"],
  })),
  {
    text: 'Tool call: lookup\nArguments: {\n  "query":"internal output"\n}',
    enforce: false,
    recover: true,
    delivered: [answer],
  },
  { text: "Tool result: <final>Done.</final>", recover: true, delivered: [answer] },
  {
    text: "Tool result: <think>\nCounter B.",
    enforce: false,
    recover: false,
    delivered: ["Counter B."],
  },
  {
    text: "<final>Done.\nTool result: OK</final>\nOutside the answer.",
    recover: false,
    delivered: ["Done."],
  },
  {
    text: '<final>First line\nTool result: {"example":"</final>"}\nSecond line</final>',
    recover: false,
    delivered: ["First line\nSecond line"],
  },
  {
    text: "<final>```ts\nconst n=1;\n```\n[[reply_to_current]]\nAfter</final>",
    recover: false,
    delivered: ["```ts\nconst n=1;\n```\n\nAfter"],
  },
  { text: "`<tool_call>`", enforce: false, recover: false, delivered: ["`<tool_call>`"] },
])(
  "settles a reply after the blocked call: $text",
  async ({ text: source, enforce = true, recover, delivered, followUp }) => {
    const sent: string[] = [];
    const streamed: string[] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "tagged-recovery",
      enforceFinalTag: enforce,
      blockReplyBreak: "message_end",
      onAgentEvent: ({ stream, data }) => {
        if (stream === "assistant" && typeof data.text === "string" && data.text) {
          streamed.push(data.text);
        }
      },
      onBlockReply: async ({ text }) => {
        if (text) {
          sent.push(text);
        }
      },
    });
    onTestFinished(() => subscription.unsubscribe());
    const { agent, requests, reads } = captureBlockedReply(source, enforce, answer, followUp);
    agent.subscribe(async (event) => {
      emit(event);
      await subscription.waitForPendingEvents();
    });
    await agent.prompt("Where is the counter?");
    expect(reads).toHaveLength(19);
    expect.soft(requests).toHaveLength(recover ? 3 : 2);
    expect.soft(sent).toEqual(delivered);
    expect.soft(streamed.join("")).not.toContain("internal output");
    if (!delivered.length) {
      expect.soft(streamed).toEqual([]);
      expect.soft(subscription.assistantTexts).toEqual([]);
    }
  },
);

it.each(
  [
    "The total is 42.\nOpen the example with { here.",
    "The total is 42.\nClose the example with } here.",
    "The total is 42.\nUse `}` to close the example.",
    "The total is 42.\n```js\nif (ready) {\n  finish();\n}\n```",
    "The total is 42.\n```text\n}\n```",
    "The total is 42.\nUse `{` and `}` as a pair.",
    '"Result": the total is 42.',
    '"Result": true, but only after closing.',
    '"Result": 42 is the total.',
    '"Result": [Guide](https://example.test/)',
    '"Result": {not a JSON object}.',
    '"Result": "42" is the answer.',
  ]
    .map((expected) => ({ source: "Tool call: read {\n" + expected, expected }))
    .concat({ source: 'Tool call: read\n\n{"total":42}', expected: '{"total":42}' })
    .flatMap(({ source, expected }, index) =>
      [0, 1].flatMap((attempts) =>
        [false, true].map((enforce) => ({ source, expected, index, attempts, enforce })),
      ),
    ),
)(
  "preserves the answer after a trace in delivery and saved Chat (case=$index, recovery=$attempts, tagged=$enforce)",
  async ({ source, expected, attempts, enforce }) => {
    const sent: string[] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "trace-answer",
      enforceFinalTag: enforce,
      blockReplyBreak: "message_end",
      onBlockReply: async ({ text }) => {
        if (text) {
          sent.push(text);
        }
      },
    });
    onTestFinished(() => subscription.unsubscribe());
    const { agent, requests } = captureAgent([], {
      streamFn: () =>
        completedResponse(
          makeAssistantMessage([
            { type: "text", text: enforce ? "<final>" + source + "\n</final>" : source },
          ]),
        ),
    });
    setInternalToolRepeatPolicy(agent, {
      enabled: true,
      recoveryAttempts: attempts,
      enforceFinalTag: enforce,
    });
    agent.subscribe(async (event) => {
      emit(event);
      await subscription.waitForPendingEvents();
    });
    await agent.prompt("Calculate.");
    expect(requests).toHaveLength(1);
    expect(sent).toEqual([expected]);
    expect(extractText(structuredClone(agent.state.messages.at(-1)))).toBe(
      enforce ? expected + "\n" : expected,
    );
  },
);

it("keeps a length-limited async draft out of channel replies", async () => {
  const sent: string[] = [];
  const { emit, subscription } = createSubscribedSessionHarness({
    runId: "limited-lookup",
    blockReplyBreak: "message_end",
    onBlockReply: async ({ text }) => {
      if (text) {
        sent.push(text);
      }
    },
  });
  onTestFinished(() => subscription.unsubscribe());
  const call = {
    type: "toolCall" as const,
    id: "lookup",
    name: "lookup",
    arguments: {},
    async: true as const,
  };
  const partial = makeAssistantMessage([call]);
  const draft = { type: "text" as const, text: "Unconfirmed." };
  const limited = {
    ...partial,
    stopReason: "length" as const,
    content: [call, draft],
    usage: { ...partial.usage, totalTokens: 12 },
  };
  const { agent, requests } = captureAgent([makeTool("lookup")], {
    streamFn: () =>
      requests.length === 1
        ? completedResponse(limited, [
            { type: "start", partial },
            { type: "toolcall_end", contentIndex: 0, toolCall: call, partial },
            { type: "text_delta", contentIndex: 1, delta: draft.text, partial: limited },
          ])
        : completedResponse(makeAssistantMessage([{ type: "text", text: answer }])),
  });
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
  agent.subscribe(async (event) => {
    emit(event);
    await subscription.waitForPendingEvents();
  });
  await agent.prompt("Read.");
  expect(requests).toHaveLength(2);
  expect(sent).toEqual([answer]);
  expect(
    agent.state.messages.find((row) => row.role === "assistant" && row.stopReason === "length"),
  ).toMatchObject({ content: [draft], usage: { totalTokens: 12 } });
});

it.each(["error", "aborted"] as const)(
  "keeps held text after an unfinished async call out of a provider $0 reply",
  async (stopReason) => {
    const sent: string[] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "interleaved-" + stopReason,
      blockReplyBreak: "text_end",
      onBlockReply: async ({ text }) => {
        if (text) {
          sent.push(text);
        }
      },
    });
    onTestFinished(() => subscription.unsubscribe());
    const call = {
      type: "toolCall" as const,
      id: "lookup",
      name: "lookup",
      arguments: {},
      async: true as const,
    };
    const partial = makeAssistantMessage([call, { type: "text", text: answer }]);
    const { agent } = captureAgent([makeTool("lookup")], {
      streamFn: () =>
        completedResponse(
          {
            ...partial,
            stopReason,
            errorMessage: "interrupted",
            usage: { ...partial.usage, input: 10, output: 2, totalTokens: 12 },
          },
          [
            { type: "start", partial: makeAssistantMessage([]) },
            { type: "toolcall_start", contentIndex: 0, partial: makeAssistantMessage([call]) },
            { type: "text_delta", contentIndex: 1, delta: answer, partial },
            { type: "text_end", contentIndex: 1, content: answer, partial },
            { type: "toolcall_end", contentIndex: 0, toolCall: call, partial },
          ],
        ),
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    agent.subscribe(async (event) => {
      emit(event);
      await subscription.waitForPendingEvents();
    });
    await agent.prompt("Check the counter.");
    expect(sent).toEqual([]);
    expect(agent.state.messages.findLast((m) => m.role === "assistant")).toMatchObject({
      stopReason,
      content: [{ type: "text", text: answer }],
      usage: { totalTokens: 12 },
    });
  },
);

it.each(["ordinary", "deferred", "held-prefix"] as const)(
  "keeps tool history and usage when Stop interrupts a terminal call ($0)",
  async (mode) => {
    const deferred = mode === "deferred";
    const prefix = mode === "held-prefix";
    const sent: string[] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "stop-cleared",
      blockReplyBreak: "text_end",
      onBlockReply: async ({ text }) => {
        if (text) {
          sent.push(text);
        }
      },
    });
    onTestFinished(() => subscription.unsubscribe());
    const reads: string[] = [];
    const read = { ...makeTool("read", reads), parameters: Type.Object({ path: Type.String() }) };
    const call = {
      type: "toolCall" as const,
      name: "read",
      id: "cleared",
      arguments: { path: "counter.txt" },
    };
    const lead = "Checking again.";
    const partial = makeAssistantMessage([{ type: "text", text: lead }]);
    const result = makeAssistantMessage([
      ...(prefix ? partial.content : []),
      call,
      { type: "text", text: answer },
    ]);
    let cleared = false;
    const { agent, requests, events } = captureAgent(deferred ? [] : [read], {
      resolveDeferredTool: deferred
        ? ({ toolCall }) => {
            if (toolCall.id !== call.id) {
              return read;
            }
            cleared = true;
            return { ...read, repeatable: true };
          }
        : undefined,
      streamFn: () =>
        (deferred || prefix) && requests.length === 1
          ? completedResponse(
              makeAssistantMessage(
                Array.from({ length: 19 }, (_, i) => ({ ...call, id: "read_" + i })),
              ),
            )
          : completedResponse(
              {
                ...result,
                usage: { ...result.usage, input: 100, output: 20, totalTokens: 120 },
              },
              prefix
                ? [
                    { type: "start", partial },
                    { type: "text_delta", contentIndex: 0, delta: lead, partial },
                    { type: "text_end", contentIndex: 0, content: lead, partial },
                  ]
                : [],
            ),
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    agent.subscribe(async (event) => {
      emit(event);
      await subscription.waitForPendingEvents();
      if (
        prefix
          ? event.type === "message_update" && event.assistantMessageEvent.type === "text_end"
          : event.type === "message_start" &&
            event.message.role === "assistant" &&
            (!deferred || cleared)
      ) {
        agent.abort();
      }
    });
    await agent.prompt("Check the counter.");
    expect(cleared).toBe(deferred);
    expect(requests).toHaveLength(deferred || prefix ? 2 : 1);
    expect(reads).toHaveLength(deferred || prefix ? 19 : 0);
    expect(sent).toEqual([]);
    const assistants = agent.state.messages.filter((m) => m.role === "assistant");
    expect(assistants.filter((m) => m.stopReason === "aborted")).toHaveLength(1);
    expect(assistants.at(-1)).toMatchObject({ stopReason: "aborted", usage: { totalTokens: 120 } });
    expect(assistants.flatMap((m) => m.content)).not.toContainEqual(
      expect.objectContaining({ text: lead }),
    );
    expect(assistants.flatMap((m) => m.content)).not.toContainEqual(
      expect.objectContaining({ text: answer }),
    );
    expect(assistants.flatMap((m) => m.content)).toContainEqual(
      expect.objectContaining({ id: call.id, type: "toolCall" }),
    );
    expect(agent.state.messages).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolCallId: call.id, isError: true }),
    );
    expect(events.findLast((e) => e.type === "turn_end")?.message).toEqual(assistants.at(-1));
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
