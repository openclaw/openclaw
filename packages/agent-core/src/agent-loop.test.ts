import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import { providerToolResultObserver } from "@openclaw/ai/internal/shared";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { runAgentLoop, runAgentLoopContinue } from "./agent-loop.js";
import {
  captureAgent,
  captureAgentLoop,
  collectEvents,
  config,
  createTurnSequenceStream,
  finishMessageStream,
  makeAssistantMessage,
  makeCall,
  makeTool,
  model,
  reply,
  toolResultMessages,
  user,
} from "./agent-loop.test-support.js";
import { Agent } from "./agent.js";
import { TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE } from "./errors.js";
import {
  acknowledgeInternalToolResult,
  attachInternalToolExecutionPreparer,
  attachInternalToolResultAcknowledgement,
  attachInternalToolResultProvenance,
  getInternalToolResultProvenance,
  internalRunsAfterOtherCalls,
  setInternalBeforeNextModel,
  setInternalToolRepeatPolicy,
} from "./internal-hooks.js";
import type { AssistantMessage, Context, Message } from "./llm.js";
import { getAgentToolExecutionContext } from "./tool-execution-context.js";
import { holdUserInterruption, ToolInterruptedByUser } from "./tool-interruption.js";
import { appendInterruptedTurnMessage, createFailureMessage } from "./turn-interruption.js";
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AgentMessage,
  AgentTool,
  AgentToolResult,
  StreamFn,
} from "./types.js";

function makeResult(): Extract<AgentMessage, { role: "toolResult" }> {
  return {
    role: "toolResult",
    toolCallId: "call-ready",
    toolName: "read",
    content: [{ type: "text", text: "ready" }],
    details: {},
    isError: false,
    timestamp: 1,
  };
}

function captureTools(
  tools: AgentTool[],
  streamFn: StreamFn,
  overrides: Partial<AgentLoopConfig> = {},
  signal?: AbortSignal,
) {
  return captureAgentLoop(
    [user()],
    { systemPrompt: "", messages: [], tools },
    { ...config, ...overrides },
    signal,
    streamFn,
  );
}

describe("Agent lifecycle and continuation", () => {
  it.each([
    { ending: "reported", text: "Half", kept: true },
    { ending: "thrown", text: "Half", kept: false },
    { ending: "thrown", text: "", kept: false },
  ])("adds guidance only with a saved half answer ($ending, '$text')", async (testCase) => {
    const { ending, text, kept } = testCase;
    const reason = Object.assign(new Error("idle"), { modelSilent: true });
    const partial = makeAssistantMessage(text ? [{ type: "text", text }] : []);
    const agent: Agent = new Agent({
      initialState: { model },
      streamFn: () => {
        const stream = createAssistantMessageEventStream();
        stream[Symbol.asyncIterator] = async function* () {
          yield { type: "start", partial };
          if (text) {
            yield { type: "text_delta", contentIndex: 0, delta: text, partial };
          }
          agent.abort(reason);
          if (ending === "thrown") {
            throw reason;
          }
          const error = { ...partial, stopReason: "aborted" as const, errorMessage: "idle" };
          stream.end(error);
          yield { type: "error", reason: "aborted", error };
        };
        return stream;
      },
    });
    await agent.prompt("answer");
    expect(agent.state.messages.slice(1)).toMatchObject(
      kept
        ? [{ content: [{ type: "text", text: "Half" }] }, { customType: "openclaw:turn-aborted" }]
        : [{ role: "assistant", content: [{ type: "text", text: "" }] }],
    );
    expect(agent.state.messages).toHaveLength(kept ? 3 : 2);
  });

  it.each(["terminal", "text-continuation", "tool", "delivered"])(
    "checks handover only when the loop continues: %s",
    async (kind) => {
      const message = makeAssistantMessage(
        kind === "tool" || kind === "delivered"
          ? [makeCall("read")]
          : [{ type: "text", text: "answer" }],
      );
      message.endTurn = kind !== "text-continuation";
      const stream = createAssistantMessageEventStream();
      finishMessageStream(stream, message);
      const streamFn = vi.fn(() => stream);
      const agent = new Agent({
        initialState: { model, tools: [makeTool("read")] },
        streamFn,
        afterToolCall: () => Promise.resolve({ terminate: kind === "delivered" }),
      });
      const stop = vi.fn(() => true);
      setInternalBeforeNextModel(agent, stop);
      await agent.prompt("answer");
      expect(agent.state.errorMessage).toBeUndefined();
      expect(streamFn).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledTimes(kind === "terminal" || kind === "delivered" ? 0 : 1);
    },
  );

  it.each(["getSteeringMessages", "getFollowUpMessages"] as const)(
    "does not hand over for withdrawn input from %s",
    async (queue) => {
      const queued = user("withdrawn");
      const take = vi.fn((): AgentMessage[] => []);
      let cancelled = false;
      const options = {
        ...config,
        [queue]: take,
        consumeQueuedMessageCancellation: () => cancelled,
      };
      const stop = vi.fn(() => true);
      setInternalBeforeNextModel(options, stop);
      const streamFn = vi.fn(createTurnSequenceStream([[{ type: "text", text: "done" }]]));
      const messages = await runAgentLoop(
        [user()],
        { systemPrompt: "", messages: [], tools: [] },
        options,
        (event) => {
          if (event.type === "turn_end") {
            take.mockReturnValueOnce([queued]);
          }
          if (event.type === "message_start" && event.message === queued) {
            cancelled = true;
          }
        },
        undefined,
        streamFn,
      );
      expect(streamFn).toHaveBeenCalledOnce();
      expect(stop).not.toHaveBeenCalled();
      expect(messages).not.toContain(queued);
    },
  );

  it("persists and replays interruption guidance after Agent aborts a rejected run", async () => {
    const started = createDeferred();
    const agent = new Agent({
      initialState: { model },
      streamFn: async (_model, _context, options) => {
        started.resolve();
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("provider aborted")), {
            once: true,
          });
        });
        throw new Error("unreachable");
      },
    });
    const interrupted = agent.prompt("perform side effect");
    await started.promise;
    agent.abort();
    await interrupted;
    const guidance = { role: "custom", customType: "openclaw:turn-aborted" };
    expect(agent.state.messages.at(-1)).toMatchObject(guidance);
    let transformed: AgentMessage[] = [];
    const requests: Message[][] = [];
    agent.transformContext = async (messages) => {
      transformed = messages;
      return messages;
    };
    agent.streamFn = createTurnSequenceStream(
      [[{ type: "text", text: "continued safely" }]],
      requests,
    );
    await agent.prompt("continue");
    expect(transformed).toContainEqual(expect.objectContaining(guidance));
    expect(requests[0]).toContainEqual(
      expect.objectContaining({
        role: "user",
        content: expect.arrayContaining([
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining("may have partially executed"),
          }),
        ]),
      }),
    );
  });

  it("keeps caller messages isolated for continuations", async () => {
    const context: AgentContext = { systemPrompt: "", messages: [makeResult()] };
    const originalMessages = context.messages;
    const originalSnapshot = structuredClone(context.messages);
    const events: AgentEvent[] = [];
    const content: AssistantMessage["content"] = [{ type: "text", text: "new reply" }];
    const messages = await runAgentLoopContinue(
      context,
      config,
      (event) => {
        events.push(event);
      },
      undefined,
      () => reply(makeAssistantMessage(content)),
    );
    expect(context.messages).toBe(originalMessages);
    expect(context.messages).toEqual(originalSnapshot);
    expect(messages).toEqual([expect.objectContaining({ role: "assistant", content })]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_end",
        message: expect.objectContaining({ role: "assistant", content }),
      }),
    );
  });

  it.each(["runner", "Agent"] as const)(
    "rejects an assistant-tail continuation through %s",
    async (entry) => {
      const messages = [makeAssistantMessage([{ type: "text", text: "done" }])];
      const run =
        entry === "runner"
          ? runAgentLoopContinue({ systemPrompt: "", messages }, config, () => {})
          : new Agent({
              initialState: { messages },
              streamFn: () => {
                throw new Error("must not call provider");
              },
            }).continue();
      await expect(run).rejects.toMatchObject({
        code: TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE,
        role: "assistant",
      });
    },
  );
});

describe("deferred tool hydration", () => {
  it.each(["missing", "mismatched"] as const)(
    "rejects a %s deferred tool without executing it",
    async (failure) => {
      const execute = vi.fn(async () => ({ content: [], details: {} }));
      const contexts: Context[] = [];
      const resolveDeferredTool = vi.fn(() =>
        failure === "missing" ? undefined : { ...makeTool("other_deferred"), execute },
      );
      const run = captureTools(
        [],
        createTurnSequenceStream(
          [[makeCall("requested_deferred")], [{ type: "text", text: "done" }]],
          [],
          (context) => {
            contexts.push({ ...context, tools: context.tools?.slice() });
          },
        ),
        { resolveDeferredTool },
      );
      const messages = await run.result;
      expect(resolveDeferredTool).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
      expect(contexts.map((context) => context.tools?.map((tool) => tool.name))).toEqual([[], []]);
      expect(messages).toContainEqual(
        expect.objectContaining({
          role: "toolResult",
          toolName: "requested_deferred",
          isError: true,
          content: [
            {
              type: "text",
              text:
                failure === "missing"
                  ? "Tool requested_deferred not found"
                  : 'Deferred tool resolver returned "other_deferred" for requested "requested_deferred"',
            },
          ],
        }),
      );
    },
  );
});

describe("agentLoop tool termination", () => {
  it.each(["responseId", "turnId"] as const)(
    "carries the issuing assistant %s on completions with reused call ids",
    async (identityField) => {
      const executed: string[] = [];
      const responses = [1, 2].map((turn) =>
        Object.assign(makeAssistantMessage([makeCall("lookup", "lookup_0")]), {
          responseId: identityField === "responseId" ? ` response-${turn} ` : "  ",
          turnId: ` turn-${turn} `,
        }),
      );
      const events = await collectEvents(
        captureTools([makeTool("lookup", executed)], () =>
          reply(responses.shift() ?? makeAssistantMessage([{ type: "text", text: "done" }])),
        ),
      );

      expect(executed).toEqual(["lookup", "lookup"]);
      expect(events.filter((event) => event.type === "tool_execution_end")).toMatchObject([
        {
          toolCallId: "lookup_0",
          assistantTurnId: identityField === "responseId" ? "response-1" : "turn-1",
          isError: false,
        },
        {
          toolCallId: "lookup_0",
          assistantTurnId: identityField === "responseId" ? "response-2" : "turn-2",
          isError: false,
        },
      ]);
    },
  );

  it("stops pre-admission validation after cancellation and aborts the untouched tail", async () => {
    const controller = new AbortController();
    const executed: string[] = [];
    const resolverCalls: string[] = [];
    let streamCalls = 0;
    const streamFn = createTurnSequenceStream(
      [
        [
          makeCall("d_first_tool", "d-first"),
          makeCall("d_second_tool", "d-second"),
          makeCall("d_third_tool", "d-third"),
        ],
      ],
      [],
      () => {
        streamCalls += 1;
        if (streamCalls > 1) {
          throw new Error("model was called after abort");
        }
      },
    );
    const events = await collectEvents(
      captureTools(
        [],
        streamFn,
        {
          resolveDeferredTool: async ({ toolCall }) => {
            resolverCalls.push(toolCall.name);
            if (toolCall.name === "d_first_tool") {
              controller.abort(new Error("user aborted"));
            }
            return makeTool(toolCall.name, executed);
          },
        },
        controller.signal,
      ),
    );

    expect(streamCalls).toBe(1);
    expect(resolverCalls).toEqual(["d_first_tool"]);
    expect(executed).toEqual([]);
    const toolResults = toolResultMessages(events);
    expect(toolResults).toHaveLength(3);
    for (const toolResult of toolResults) {
      expect(toolResult).toMatchObject({
        isError: true,
        content: [{ type: "text", text: "Operation aborted" }],
      });
    }
  });

  it("marks the assistant turn and forwards a hosted search to the run observer", async () => {
    const search = { toolName: "web_search", resultContentSource: "network" } as const;
    const observe = vi.fn();
    const agent = new Agent({
      initialState: { model },
      streamFn: (_model, _context, options) => {
        providerToolResultObserver.get(options)?.(search);
        return reply(makeAssistantMessage([{ type: "text", text: "search complete" }]));
      },
    });
    providerToolResultObserver.set(agent, observe);
    await agent.prompt("search");

    expect(observe).toHaveBeenCalledExactlyOnceWith(search);
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      __openclaw: { turnTainted: true },
    });
  });

  it.each([{ source: "network" as const, tainted: true }])(
    "persists $source tool-result taint through the assistant turn",
    async ({ source, tainted }) => {
      const tool: AgentTool = {
        ...makeTool("fetch"),
        ...(source ? { resultContentSource: source } : {}),
      };
      const streamFn = createTurnSequenceStream([
        [{ type: "toolCall", id: "call-fetch", name: tool.name, arguments: {} }],
        [{ type: "text", text: "stored result" }],
      ]);

      const run = captureTools([tool], streamFn, {}, undefined);
      await collectEvents(run);
      const messages = await run.result;
      const toolResult = messages.find((message) => message.role === "toolResult");
      const assistant = messages.findLast(
        (message): message is AssistantMessage => message.role === "assistant",
      );
      const metadata = (message: AgentMessage | undefined) =>
        message ? (message as unknown as Record<string, unknown>)["__openclaw"] : undefined;

      expect(metadata(toolResult)).toEqual(
        tainted ? { resultContentSource: "network" } : undefined,
      );
      expect(metadata(assistant)).toEqual(tainted ? { turnTainted: true } : undefined);
    },
  );

  it.each(["execute", "prepare", "immediate", "after-call"] as const)(
    "preserves only operation-owned error provenance at %s",
    async (phase) => {
      const provenance = { source: "operation-effect-proof" };
      const failure = attachInternalToolResultProvenance(
        new Error("operation rejected"),
        provenance,
      );
      const tool: AgentTool = {
        ...makeTool("operation"),
        execute: async () => {
          if (phase === "execute") {
            throw failure;
          }
          return { content: [{ type: "text", text: "completed" }], details: {} };
        },
      };
      if (phase === "prepare" || phase === "immediate") {
        attachInternalToolExecutionPreparer(tool, async () => {
          if (phase === "prepare") {
            throw failure;
          }
          return { kind: "immediate", outcome: { kind: "error", error: failure }, dispose() {} };
        });
      }
      const run = captureTools(
        [tool],
        createTurnSequenceStream([
          [{ type: "toolCall", id: "operation-call", name: tool.name, arguments: {} }],
          [{ type: "text", text: "recovered" }],
        ]),
        phase === "after-call"
          ? {
              afterToolCall: async () => {
                throw failure;
              },
            }
          : {},
        undefined,
      );
      const events = await collectEvents(run);
      const end = events.find((event) => event.type === "tool_execution_end");
      if (
        end?.type !== "tool_execution_end" ||
        typeof end.result !== "object" ||
        end.result === null
      ) {
        throw new Error("Expected the operation's terminal result");
      }
      expect(end.isError).toBe(true);
      expect(getInternalToolResultProvenance(end.result)).toBe(
        phase === "after-call" ? undefined : provenance,
      );
    },
  );

  it.each([
    { name: "attached", failAttachment: false, expectedAcknowledgements: 1 },
    { name: "dropped", failAttachment: true, expectedAcknowledgements: 0 },
  ])("acknowledges an internal tool result only after it is $name", async (testCase) => {
    const acknowledge = vi.fn();
    const provenance = { source: "test-tool-result-provenance" };
    const extra = { deliveryId: "delivery-1" };
    const order: string[] = [];
    const tool: AgentTool = {
      ...makeTool("commit_probe"),
      execute: async () =>
        attachInternalToolResultProvenance(
          attachInternalToolResultAcknowledgement(
            {
              content: [{ type: "text", text: "committed" }],
              details: { phase: "execute" },
              extra,
            },
            acknowledge,
          ),
          provenance,
        ),
    };
    const streamFn = createTurnSequenceStream([
      [{ type: "toolCall", id: "commit-probe", name: tool.name, arguments: {} }],
      [{ type: "text", text: "done" }],
    ]);
    const run = runAgentLoop(
      [{ role: "user", content: "commit", timestamp: 1 }],
      { systemPrompt: "", messages: [], tools: [tool] },
      {
        ...config,
        afterToolCall: async () => {
          order.push("afterToolCall");
          return { details: { phase: "after-call" } };
        },
        afterToolOutcome: async ({ result, executionStarted }) => {
          order.push("afterToolOutcome");
          expect(result.details).toEqual({ phase: "after-call" });
          expect(executionStarted).toBe(true);
          return { details: { phase: "after-outcome" } };
        },
      },
      async (event) => {
        if (event.type === "tool_execution_end") {
          expect(event.result).toMatchObject({
            extra,
            details: { phase: "after-outcome" },
            content: [{ type: "text", text: "committed" }],
          });
          if (typeof event.result === "object" && event.result !== null) {
            expect(getInternalToolResultProvenance(event.result)).toBe(provenance);
          }
        }
        if (
          !testCase.failAttachment &&
          event.type === "message_end" &&
          event.message.role === "toolResult"
        ) {
          expect(getInternalToolResultProvenance(event.message)).toBe(provenance);
          acknowledgeInternalToolResult(event.message);
        }
        if (
          testCase.failAttachment &&
          event.type === "message_end" &&
          event.message.role === "toolResult"
        ) {
          throw new Error("attachment failed");
        }
      },
      undefined,
      streamFn,
    );

    if (testCase.failAttachment) {
      await expect(run).rejects.toThrow("attachment failed");
    } else {
      await run;
    }
    expect(acknowledge).toHaveBeenCalledTimes(testCase.expectedAcknowledgements);
    expect(order).toEqual(["afterToolCall", "afterToolOutcome"]);
  });

  it("never stamps external provenance on policy-blocked calls that did not execute", async () => {
    const executed: string[] = [];
    const tool: AgentTool = {
      ...makeTool("network_probe", executed),
      resultContentSource: "network",
    };
    const streamFn = createTurnSequenceStream([
      [{ type: "toolCall", id: "network-preflight", name: tool.name, arguments: {} }],
      [{ type: "text", text: "local outcome" }],
    ]);
    const run = captureTools(
      [tool],
      streamFn,
      {
        toolExecution: "parallel",
        beforeToolCall: async () => ({ block: true, reason: "local policy" }),
      },
      undefined,
    );

    const events = await collectEvents(run);
    const messages = await run.result;
    const toolResult = messages.find((message) => message.role === "toolResult");
    const assistant = messages.findLast((message) => message.role === "assistant");

    expect(executed).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool_execution_end", executionStarted: false }),
    );
    expect((toolResult as unknown as { __openclaw?: unknown })?.["__openclaw"]).toBeUndefined();
    expect((assistant as unknown as { __openclaw?: unknown })?.["__openclaw"]).toBeUndefined();
  });

  it.each([
    ["sequential", "caller cancellation", false],
    ["parallel", "remote failure after cancellation", true],
  ] as const)(
    "preserves %s provenance for %s after execution begins",
    async (toolExecution, failure, tainted) => {
      const controller = new AbortController();
      const cancelReason = new Error("operator cancelled");
      const afterToolCall = vi.fn(async () => undefined);
      const tool: AgentTool = {
        ...makeTool("network_cancel"),
        resultContentSource: "network",
        execute: async () => {
          controller.abort(cancelReason);
          throw tainted ? new Error("remote failure after cancellation") : cancelReason;
        },
      };
      const streamFn = createTurnSequenceStream([
        [{ type: "toolCall", id: "network-cancel", name: tool.name, arguments: {} }],
      ]);
      const run = captureTools(
        [tool],
        streamFn,
        { toolExecution, afterToolCall },
        controller.signal,
      );

      const events = await collectEvents(run);
      const messages = await run.result;
      const toolResult = messages.find((message) => message.role === "toolResult");

      expect(afterToolCall).toHaveBeenCalledOnce();
      expect(events).toContainEqual(
        expect.objectContaining({ type: "tool_execution_end", executionStarted: true }),
      );
      expect((toolResult as unknown as { __openclaw?: unknown })?.["__openclaw"]).toEqual(
        tainted ? { resultContentSource: "network" } : undefined,
      );
    },
  );

  it("ignores progress updates after a tool execution settles", async () => {
    let delayedUpdate: ((result: AgentToolResult<unknown>) => void) | undefined;
    const tool: AgentTool = {
      name: "delayed_tool",
      label: "delayed_tool",
      description: "captures progress callbacks",
      parameters: Type.Object({}, { additionalProperties: false }),
      hideFromChannelProgress: true,
      execute: async (_toolCallId, _args, _signal, onUpdate) => {
        delayedUpdate = onUpdate;
        onUpdate?.({
          content: [{ type: "text", text: "running" }],
          details: { status: "running" },
        });
        return {
          content: [{ type: "text", text: "done" }],
          details: { status: "done" },
          terminate: true,
        };
      },
    };
    const streamFn = createTurnSequenceStream([
      [{ type: "toolCall", id: "call-delayed", name: tool.name, arguments: {} }],
    ]);

    const events = await collectEvents(
      captureTools([tool], streamFn, { toolExecution: "sequential" }, undefined),
    );
    const lifecycleEvents = events.filter((event) => event.type.startsWith("tool_execution_"));

    expect(lifecycleEvents.map((event) => event.type)).toEqual([
      "tool_execution_start",
      "tool_execution_update",
      "tool_execution_end",
    ]);
    expect(
      lifecycleEvents.every(
        (event) => "hideFromChannelProgress" in event && event.hideFromChannelProgress === true,
      ),
    ).toBe(true);
    const countAfterRun = events.length;
    delayedUpdate?.({
      content: [{ type: "text", text: "late" }],
      details: { status: "late" },
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(events).toHaveLength(countAfterRun);
    expect(events.filter((event) => event.type === "tool_execution_update")).toHaveLength(1);
  });

  it("normalizes missing tool content before appending the repeat note", async () => {
    const contexts: Context[] = [];
    const streamFn = createTurnSequenceStream(
      [
        [makeCall("empty", "call-empty-1")],
        [makeCall("empty", "call-empty-2")],
        [makeCall("empty", "call-empty-3")],
        [{ type: "text", text: "done" }],
      ],
      [],
      (context) => {
        contexts.push(context);
      },
    );
    const tool: AgentTool = {
      name: "empty",
      label: "empty",
      description: "returns no display content",
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: async () => ({ details: { ok: true } }) as AgentToolResult<unknown>,
    };

    await collectEvents(captureTools([tool], streamFn, {}, undefined));

    expect(contexts).toHaveLength(4);
    const results = contexts[3]?.messages.filter((message) => message.role === "toolResult");
    expect(results?.map((message) => message.content)).toEqual([
      [],
      [],
      [{ type: "text", text: expect.stringContaining("same arguments 3 times in a row") }],
    ]);
  });

  it("marks argument validation failures with typed provenance", async () => {
    const executed: string[] = [];
    const afterToolOutcome = vi.fn(async () => ({
      details: { observed: "pre-execution" },
    }));
    const streamFn = createTurnSequenceStream([
      [makeCall("edit", "call-edit")],
      [{ type: "text", text: "done" }],
    ]);
    const tool: AgentTool = {
      ...makeTool("edit", executed),
      parameters: Type.Object({ path: Type.String() }, { additionalProperties: false }),
    };

    const events = await collectEvents(
      captureTools([tool], streamFn, { afterToolOutcome }, undefined),
    );
    const endEvent = events.find((event) => event.type === "tool_execution_end");

    expect(executed).toEqual([]);
    expect(endEvent).toMatchObject({
      executionStarted: false,
      errorKind: "argument-validation",
      result: {
        details: { observed: "pre-execution" },
      },
    });
    expect(afterToolOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        args: {},
        executionStarted: false,
        errorKind: "argument-validation",
        isError: true,
        toolCall: expect.objectContaining({ name: "edit" }),
      }),
      undefined,
    );
  });

  it("preserves a terminal result when the finalized-outcome hook throws", async () => {
    const executed: string[] = [];
    let turn = 0;
    const streamFn = createTurnSequenceStream(
      [[makeCall("message", "call-message")], [makeCall("exec", "call-exec")]],
      [],
      (_context, currentTurn) => {
        turn = currentTurn;
      },
    );

    const run = captureTools(
      [makeTool("message", executed), makeTool("exec", executed)],
      streamFn,
      {
        afterToolCall: async ({ toolCall }) =>
          toolCall.name === "message" ? { terminate: true } : undefined,
        afterToolOutcome: async () => {
          throw attachInternalToolResultProvenance(new Error("finalized hook failed"), {
            source: "hook",
          });
        },
      },
      undefined,
    );

    const events = await collectEvents(run);

    expect(turn).toBe(1);
    expect(executed).toEqual(["message"]);
    expect(events.filter((event) => event.type === "tool_execution_start")).toHaveLength(1);
    expect(events.find((event) => event.type === "tool_execution_end")?.result).toMatchObject({
      content: [{ type: "text", text: "finalized hook failed" }],
      terminate: true,
    });
    const terminal = events.find((event) => event.type === "tool_execution_end");
    expect(terminal).toBeDefined();
    if (terminal && typeof terminal.result === "object" && terminal.result !== null) {
      expect(getInternalToolResultProvenance(terminal.result)).toBeUndefined();
    }
    expect(events.at(-1)).toMatchObject({ type: "agent_end" });
  });

  it.each(["sequential", "parallel"] as const)(
    "pairs aborted tails in %s batches (#116379)",
    async (toolExecution) => {
      const controller = new AbortController();
      const afterToolOutcome = vi.fn(async () => undefined);
      const skippedExecute = vi.fn(async () => {
        throw new Error("skipped tool must not execute");
      });
      const tools: AgentTool[] = [
        {
          ...makeTool("first"),
          execute: async () => {
            controller.abort(new Error("user aborted"));
            return { content: [{ type: "text", text: "first ran" }], details: { aborted: true } };
          },
        },
        ...["second", "third"].map((name) =>
          Object.assign(makeTool(name), { hideFromChannelProgress: true, execute: skippedExecute }),
        ),
      ];
      const requests: Message[][] = [];
      const run = captureTools(
        tools,
        createTurnSequenceStream(
          [[makeCall("first"), makeCall("second"), makeCall("third")]],
          requests,
        ),
        { toolExecution, afterToolOutcome },
        controller.signal,
      );
      const events = await collectEvents(run);
      const messages = await run.result;
      expect(requests).toHaveLength(1);
      expect(skippedExecute).not.toHaveBeenCalled();
      expect(messages.filter((message) => message.role === "toolResult")).toMatchObject([
        { toolCallId: "first", isError: false },
        {
          toolCallId: "second",
          isError: true,
          content: [{ type: "text", text: "Operation aborted" }],
        },
        {
          toolCallId: "third",
          isError: true,
          content: [{ type: "text", text: "Operation aborted" }],
        },
      ]);
      expect(afterToolOutcome).toHaveBeenCalledTimes(3);
      for (const id of ["first", "second", "third"]) {
        const start = events.findIndex(
          (event) => event.type === "tool_execution_start" && event.toolCallId === id,
        );
        const end = events.findIndex(
          (event) => event.type === "tool_execution_end" && event.toolCallId === id,
        );
        expect(start).toBeGreaterThanOrEqual(0);
        expect(end).toBeGreaterThan(start);
        if (id !== "first") {
          expect(events[start]).toMatchObject({ hideFromChannelProgress: true });
          expect(events[end]).toMatchObject({
            hideFromChannelProgress: true,
            executionStarted: false,
          });
          expect(afterToolOutcome).toHaveBeenCalledWith(
            expect.objectContaining({
              toolCall: expect.objectContaining({ id }),
              isError: true,
              executionStarted: false,
            }),
            controller.signal,
          );
        }
      }
      expect(events.filter((event) => event.type === "tool_execution_start")).toHaveLength(3);
      expect(events.filter((event) => event.type === "tool_execution_end")).toHaveLength(3);
      expect(messages.at(-2)).toMatchObject({ role: "assistant", stopReason: "aborted" });
      expect(messages.at(-1)).toMatchObject({
        role: "custom",
        customType: "openclaw:turn-aborted",
        display: false,
        content: expect.stringContaining("may have partially executed"),
      });
      expect(events.at(-1)).toMatchObject({ type: "agent_end" });
    },
  );

  it("skips interrupted-turn guidance when the abort reason marks a turn handoff", async () => {
    const controller = new AbortController();
    let streamCalls = 0;
    const streamFn = createTurnSequenceStream([[makeCall("yield_tool", "call-yield")]], [], () => {
      streamCalls += 1;
      if (streamCalls > 1) {
        throw new Error("model was called after abort");
      }
    });
    const yieldTool: AgentTool = {
      name: "yield_tool",
      label: "yield_tool",
      description: "Yield the active run as a clean handoff",
      parameters: Type.Object({}, { additionalProperties: false }),
      execute: async () => {
        controller.abort({ code: "sessions_yield", turnHandoff: true });
        return {
          content: [{ type: "text", text: "yielded" }],
          details: { yielded: true },
        };
      },
    };

    const messages = await runAgentLoop(
      [{ role: "user", content: "yield during tool", timestamp: 1 }],
      {
        systemPrompt: "",
        messages: [],
        tools: [yieldTool],
      },
      config,
      () => {},
      controller.signal,
      streamFn,
    );

    expect(streamCalls).toBe(1);
    expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
    expect(messages.some((message) => message.role === "custom")).toBe(false);
  });

  it.each([
    { name: "a silent model", reason: { modelSilent: true }, text: "", noted: false },
    {
      name: "a silent model after half an answer",
      reason: { modelSilent: true },
      text: "Half",
      noted: true,
    },
    { name: "a stop by the user", reason: new Error("stopped"), text: "", noted: true },
  ])("adds interrupted-turn guidance after $name: $noted", async ({ reason, text, noted }) => {
    const message = {
      ...createFailureMessage(config.model, reason, true),
      content: [{ type: "text" as const, text }],
    };
    const messages: AgentMessage[] = [message];
    await appendInterruptedTurnMessage(messages, () => {}, AbortSignal.abort(reason));
    expect(messages.slice(1)).toMatchObject(noted ? [{ customType: "openclaw:turn-aborted" }] : []);
  });

  it("does not start prepared parallel tools after the run aborts mid-batch", async () => {
    const controller = new AbortController();
    const executed: string[] = [];
    const afterToolCall = vi.fn(async () => undefined);
    const streamFn = createTurnSequenceStream([
      [makeCall("paid", "call-paid"), makeCall("gated", "call-gated")],
    ]);
    const events: AgentEvent[] = [];

    const abortedMessages = await runAgentLoop(
      [{ role: "user", content: "abort during parallel tool preparation", timestamp: 1 }],
      {
        systemPrompt: "",
        messages: [],
        tools: [
          { ...makeTool("paid", executed), resultContentSource: "network" },
          { ...makeTool("gated", executed), resultContentSource: "network" },
        ],
      },
      {
        ...config,
        toolExecution: "parallel",
        beforeToolCall: async ({ toolCall }) => {
          if (toolCall.name === "gated") {
            await Promise.resolve();
            controller.abort(new Error("user aborted"));
          }
          return undefined;
        },
        afterToolCall,
      },
      (event) => {
        events.push(event);
      },
      controller.signal,
      streamFn,
    );

    const endEvents = events.filter((event) => event.type === "tool_execution_end");

    expect(executed).toEqual([]);
    expect(afterToolCall).not.toHaveBeenCalled();
    expect(
      abortedMessages
        .filter((message) => message.role === "toolResult")
        .every((message) => !(message as unknown as { __openclaw?: unknown })["__openclaw"]),
    ).toBe(true);
    expect(endEvents).toHaveLength(2);
    expect(endEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolName: "paid",
          isError: true,
          executionStarted: false,
          result: expect.objectContaining({
            content: [{ type: "text", text: "Operation aborted" }],
          }),
        }),
        expect.objectContaining({
          toolName: "gated",
          isError: true,
          executionStarted: false,
          result: expect.objectContaining({
            content: [{ type: "text", text: "Operation aborted" }],
          }),
        }),
      ]),
    );
  });

  it("does not request another model turn when an async turn hook aborts the run", async () => {
    const controller = new AbortController();
    let streamCalls = 0;
    const streamFn = createTurnSequenceStream(
      [[makeCall("hook_abort", "call-hook-abort")]],
      [],
      () => {
        streamCalls += 1;
        if (streamCalls > 1) {
          throw new Error("model was called after abort");
        }
      },
    );
    const events: AgentEvent[] = [];

    const messages = await runAgentLoop(
      [{ role: "user", content: "abort from hook", timestamp: 1 }],
      {
        systemPrompt: "",
        messages: [],
        tools: [makeTool("hook_abort")],
      },
      {
        ...config,
        prepareNextTurn: async () => {
          await Promise.resolve();
          controller.abort(new Error("user aborted"));
          return undefined;
        },
      },
      (event) => {
        events.push(event);
      },
      controller.signal,
      streamFn,
    );

    expect(streamCalls).toBe(1);
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "custom",
    ]);
    expect(messages.at(-2)).toMatchObject({ role: "assistant", stopReason: "aborted" });
    expect(messages.at(-1)).toMatchObject({
      role: "custom",
      customType: "openclaw:turn-aborted",
    });
    expect(events.map((event) => event.type)).toEqual([
      "agent_start",
      "turn_start",
      "message_start",
      "message_end",
      "message_start",
      "message_end",
      "tool_execution_start",
      "tool_execution_end",
      "message_start",
      "message_end",
      "turn_end",
      "turn_start",
      "message_start",
      "message_end",
      "turn_end",
      "message_start",
      "message_end",
      "agent_end",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "agent_end" });
  });
});

describe("a tool that runs after the other calls", () => {
  const steer = { role: "user" as const, content: "wait", timestamp: 2 };

  it.each([
    { order: ["first", "second", "last"], during: "nothing" },
    { order: ["last", "first", "second"], during: "nothing" },
    { order: ["first", "last", "second"], during: "a failed call" },
    { order: ["last", "first", "second"], during: "a new message" },
    { order: ["last", "first", "second"], during: "a stop" },
    { order: ["last", "first", "second"], during: "blocked calls and a new message" },
    { order: ["last", "first", "second"], during: "a waiting message" },
  ])("handles $order with $during", async ({ order, during }) => {
    const log: string[] = [];
    const release = createDeferred();
    const waiting = during === "a waiting message";
    const blocked = during === "blocked calls and a new message";
    if (waiting) {
      release.resolve();
    }
    const requests: Message[][] = [];
    let resultsBeforeLast: string[] = [];
    const resultIds = () =>
      agent.state.messages.flatMap((message) =>
        message.role === "toolResult" ? [message.toolCallId] : [],
      );
    const tools = ["first", "second", "last"].map((name): AgentTool =>
      Object.assign(makeTool(name), {
        [internalRunsAfterOtherCalls]: name === "last",
        execute: async () => {
          log.push(`${name}:start`);
          if (name === "last") {
            resultsBeforeLast = resultIds();
          }
          if (name === "second") {
            if (during === "a new message") {
              agent.steer(steer);
            } else if (during === "a stop") {
              agent.abort();
            }
            release.resolve();
          }
          await release.promise;
          await setImmediate();
          log.push(`${name}:end`);
          if (name === "first" && during === "a failed call") {
            throw new Error("refused");
          }
          return { content: [{ type: "text" as const, text: name }], details: {} };
        },
      }),
    );
    const { agent } = captureAgent(tools, {
      beforeToolCall: async ({ toolCall }) => {
        if (!blocked || toolCall.name === "last") {
          return undefined;
        }
        if (toolCall.name === "second") {
          agent.steer(steer);
        }
        return { block: true, reason: "local policy" };
      },
      streamFn: createTurnSequenceStream(
        [order.map((name) => makeCall(name)), [{ type: "text", text: "ok" }]],
        requests,
        (_context, turn) => {
          if (waiting && turn === 1) {
            agent.steer(steer);
          }
        },
      ),
    });
    await agent.prompt("go");

    const lastRuns = waiting || during === "nothing" || during === "a failed call";
    expect(log).toEqual([
      ...(waiting || blocked ? [] : ["first:start", "second:start", "first:end", "second:end"]),
      ...(lastRuns ? ["last:start", "last:end"] : []),
    ]);
    expect(resultsBeforeLast).toEqual(lastRuns && !waiting ? ["first", "second"] : []);
    expect(resultIds()).toEqual(waiting ? order : ["first", "second", "last"]);
    const last = agent.state.messages.find(
      (message) => message.role === "toolResult" && message.toolCallId === "last",
    );
    expect(last).toMatchObject({ isError: !lastRuns });
    expect(requests).toHaveLength(during === "a stop" ? 1 : 2);
  });

  it.each([
    { name: "alone", queued: [] },
    { name: "with a later queued steer", queued: [steer] },
  ])("still runs after a live response took the steer $name", async ({ queued }) => {
    const log: string[] = [];
    const turns = [[makeCall("last"), makeCall("first")], [{ type: "text" as const, text: "ok" }]];
    const tools = ["first", "last"].map((name): AgentTool =>
      Object.assign(makeTool(name), {
        [internalRunsAfterOtherCalls]: name === "last",
        execute: async () => {
          log.push(name);
          return { content: [{ type: "text" as const, text: name }], details: {} };
        },
      }),
    );
    const { agent } = captureAgent(tools, {
      streamFn: (_model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        const content = turns.shift() ?? [];
        void Promise.resolve().then(async () => {
          if (content.length === 2) {
            options?.onActiveResponse?.({
              steer: async () => true,
              needsContinuation: () => false,
            });
            agent.steer({ role: "user", content: "seen live", timestamp: 1 });
            await setImmediate();
            queued.forEach((message) => agent.steer(message));
          }
          finishMessageStream(stream, makeAssistantMessage(content));
        });
        return stream;
      },
    });
    await agent.prompt("go");
    expect(log).toEqual(["first", "last"]);
  });

  it("looks up a later tool only when its turn comes", async () => {
    const opened: string[] = [];
    const first = Object.assign(makeTool("first"), {
      execute: async () => {
        opened.push("second");
        return { content: [{ type: "text" as const, text: "first" }], details: {} };
      },
    });
    const { agent } = captureAgent([first], {
      toolExecution: "sequential",
      resolveDeferredTool: ({ toolCall }) =>
        opened.includes(toolCall.name) ? makeTool(toolCall.name) : undefined,
      streamFn: createTurnSequenceStream(
        [[makeCall("first"), makeCall("second")], [{ type: "text", text: "ok" }]],
        [],
      ),
    });
    setInternalToolRepeatPolicy(agent, { enabled: false });
    await agent.prompt("go");
    expect(agent.state.messages.filter((message) => message.role === "toolResult")).toMatchObject([
      { toolCallId: "first", isError: false },
      { toolCallId: "second", isError: false },
    ]);
  });
});

it.each(["parallel", "sequential"] as const)(
  "keeps an exclusive call between independent reads in %s mode",
  async (toolExecution) => {
    const names = ["readA", "readB", "exclusive", "readC", "readD"];
    const active = new Set<string>();
    const overlap: string[][] = [];
    const tools = names.map((name) => {
      const tool = makeTool(name);
      const execute = tool.execute;
      if (name === "exclusive") {
        tool.executionMode = "sequential";
      }
      tool.execute = async (...args) => {
        active.add(name);
        overlap.push([...active]);
        await setImmediate();
        active.delete(name);
        return execute(...args);
      };
      return tool;
    });
    const { agent, requests } = captureAgent(tools, { toolExecution });
    await agent.prompt("read around an exclusive call");
    expect(overlap).toEqual(
      toolExecution === "parallel"
        ? [["readA"], ["readA", "readB"], ["exclusive"], ["readC"], ["readC", "readD"]]
        : names.map((name) => [name]),
    );
    expect(requests[1]?.filter((m) => m.role === "toolResult").map((m) => m.toolCallId)).toEqual(
      names,
    );
  },
);

describe("steering waiting before a parallel batch", () => {
  const names = ["first", "second", "third"];
  const steer = { role: "user" as const, content: "wait", timestamp: 2 };
  const systemUpdate = {
    role: "custom" as const,
    customType: "openclaw.system-update",
    content: "runtime fact",
    display: false,
    timestamp: 2,
  };
  const parallelStart = ["first:start", "second:start"];
  const expectedResults = (ran: string[]) =>
    names.map((id) =>
      ran.includes(id)
        ? { toolCallId: id, isError: false }
        : {
            toolCallId: id,
            isError: true,
            details: { status: "skipped", deniedReason: "steering" },
          },
    );

  function trackedTools(log: string[]) {
    return names.map((name) => ({
      ...makeTool(name),
      execute: async () => {
        log.push(`${name}:start`);
        await Promise.resolve();
        log.push(`${name}:end`);
        return { content: [{ type: "text" as const, text: `${name} result` }], details: {} };
      },
    }));
  }

  it.each([
    { when: "during the model response", input: steer, ran: ["first"], last: steer },
    { when: "after the batch launched", input: steer, ran: names, last: steer },
    {
      when: "as a system update only",
      input: systemUpdate,
      ran: names,
      last: { role: "toolResult", toolCallId: "third" },
    },
  ])("runs the right calls when input arrives $when", async ({ when, input, ran, last }) => {
    const log: string[] = [];
    const steerDuringTool = when === "after the batch launched";
    const tools = trackedTools(log);
    const requests: Message[][] = [];
    const { agent } = captureAgent(tools, {
      streamFn: createTurnSequenceStream(
        [names.map((name) => makeCall(name)), [{ type: "text", text: "ok" }]],
        requests,
        (_context, turn) => {
          if (turn === 1 && !steerDuringTool) {
            agent.steer(input);
          }
        },
      ),
    });
    const [first] = tools;
    if (first && steerDuringTool) {
      const execute = first.execute;
      first.execute = async (...args) => {
        agent.steer(input);
        return execute(...args);
      };
    }
    await agent.prompt("read three files");

    expect(log.slice(0, 2)).toEqual(
      ran.length === 1 ? ["first:start", "first:end"] : parallelStart,
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]?.filter((message) => message.role === "toolResult")).toMatchObject(
      expectedResults(ran),
    );
    expect(requests[1]?.at(-1)).toMatchObject(last);
  });

  it.each([
    { name: "alone", queued: [] },
    { name: "with a later queued steer", queued: [steer] },
  ])("keeps a plan parallel after a live response took the steer $name", async ({ queued }) => {
    const log: string[] = [];
    const live = { role: "user" as const, content: "seen live", timestamp: 1 };
    const turns = [names.map((name) => makeCall(name)), [{ type: "text" as const, text: "ok" }]];
    const { agent } = captureAgent(trackedTools(log), {
      streamFn: (_model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        const content = turns.shift() ?? [];
        void Promise.resolve().then(async () => {
          if (content.length === names.length) {
            options?.onActiveResponse?.({
              steer: async () => true,
              needsContinuation: () => false,
            });
            agent.steer(live);
            await Promise.resolve();
            await Promise.resolve();
            queued.forEach((message) => agent.steer(message));
          }
          finishMessageStream(stream, makeAssistantMessage(content));
        });
        return stream;
      },
    });
    await agent.prompt("read three files");

    expect(log.slice(0, 2)).toEqual(parallelStart);
    expect(agent.state.messages.filter((message) => message.role === "toolResult")).toMatchObject(
      expectedResults(names),
    );
  });

  it.each([
    {
      event: "nothing",
      during: "conversion",
      prepares: true,
      live: ["one", "two"],
      kept: ["one", "two"],
    },
    {
      event: "nothing",
      during: "provider",
      prepares: true,
      live: ["one", "two"],
      kept: ["one", "two"],
    },
    {
      event: "nothing",
      during: "provider",
      prepares: false,
      live: ["one", "two"],
      kept: ["one", "two"],
    },
    { event: "withdraw all", during: "conversion", prepares: true, live: [], kept: [] },
    { event: "withdraw all", during: "conversion", prepares: false, live: [], kept: [] },
    { event: "withdraw all", during: "provider", prepares: true, live: [], kept: [] },
    {
      event: "withdraw all",
      during: "provider",
      prepares: false,
      live: ["one", "two"],
      kept: ["one", "two"],
    },
    { event: "withdraw one", during: "conversion", prepares: true, live: [], kept: ["two"] },
    { event: "withdraw one", during: "conversion", prepares: false, live: [], kept: ["two"] },
    { event: "withdraw one", during: "provider", prepares: true, live: [], kept: ["two"] },
    { event: "reply ends", during: "conversion", prepares: true, live: [], kept: ["one", "two"] },
    { event: "reply ends", during: "provider", prepares: true, live: [], kept: ["one", "two"] },
  ])(
    "delivers live steers once: $event in $during, prepares $prepares",
    async ({ event, during, prepares, live, kept }) => {
      const held = createDeferred();
      const proceed = createDeferred();
      const settled = createDeferred();
      const sent: unknown[] = [];
      const cancelled: unknown[] = [];
      const steers = [
        { ...steer, content: "one", timestamp: 0 },
        { ...steer, content: "two", timestamp: 1 },
      ];
      const withdrawn =
        event === "withdraw all" ? steers : event === "withdraw one" ? steers.slice(0, 1) : [];
      const texts = (messages: readonly unknown[]) =>
        messages.flatMap((message) => {
          const { content } = message as { content: unknown };
          return content === "one" || content === "two" ? [content] : [];
        });
      const hold = async (stage: string) => {
        if (stage === during) {
          held.resolve();
          await proceed.promise;
        }
      };
      const { agent, requests } = captureAgent([], {
        steeringMode: "all",
        convertToLlm: async (messages) => {
          if (requests.length === 1 && texts(messages).length > 0) {
            await hold("conversion");
          }
          return messages as Message[];
        },
        streamFn: (_model, _context, options) => {
          const stream = createAssistantMessageEventStream();
          const finish = () =>
            finishMessageStream(stream, makeAssistantMessage([{ type: "text", text: "ok" }]));
          if (requests.length > 1) {
            queueMicrotask(finish);
            return stream;
          }
          queueMicrotask(() => {
            steers.forEach((message) => agent.steer(message));
            const send = async (messages: readonly unknown[]) => {
              sent.push(...texts(messages));
              settled.resolve();
              return true;
            };
            options?.onActiveResponse?.({
              steer: async (messages) => {
                await hold("provider");
                return await send(messages);
              },
              ...(prepares
                ? {
                    prepareSteer: async (messages) => {
                      await hold("provider");
                      return () => send(messages);
                    },
                  }
                : {}),
              needsContinuation: () => false,
            });
            void held.promise.then(async () => {
              cancelled.push(
                ...withdrawn.map((message) =>
                  agent.cancelSteeringMessage((queued) => queued === message),
                ),
              );
              if (event === "reply ends") {
                finish();
                await setImmediate();
                proceed.resolve();
                return;
              }
              proceed.resolve();
              if (live.length > 0) {
                await settled.promise;
              } else {
                await setImmediate();
              }
              finish();
            });
          });
          return stream;
        },
      });
      await agent.prompt("start");

      expect(sent).toEqual(live);
      expect(cancelled).toEqual(live.length > 0 ? withdrawn.map(() => undefined) : withdrawn);
      expect(texts(requests[1] ?? [])).toEqual(kept);
      expect(texts(agent.state.messages)).toEqual(kept);
      expect(agent.hasQueuedMessages()).toBe(false);
    },
  );

  it("leaves a live steer to the next run when the connection fails while sending", async () => {
    const failed = createDeferred();
    let cancelled: AgentMessage | undefined;
    const { agent, requests } = captureAgent([], {
      streamFn: (_model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        if (requests.length > 1) {
          queueMicrotask(() =>
            finishMessageStream(stream, makeAssistantMessage([{ type: "text", text: "ok" }])),
          );
          return stream;
        }
        queueMicrotask(() => {
          agent.steer(steer);
          options?.onActiveResponse?.({
            steer: async () => {
              cancelled = agent.cancelSteeringMessage((queued) => queued === steer);
              failed.resolve();
              throw new Error("connection closed");
            },
            needsContinuation: () => false,
          });
          void failed.promise.then(() =>
            finishMessageStream(stream, makeAssistantMessage([{ type: "text", text: "ok" }])),
          );
        });
        return stream;
      },
    });
    await agent.prompt("start");

    expect(cancelled).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(agent.state.messages.at(-1)).toMatchObject({
      stopReason: "error",
      errorMessage: "connection closed",
    });
    await agent.continue();
    expect(requests).toHaveLength(2);
    expect(agent.state.messages.filter((message) => message === steer)).toHaveLength(1);
    expect(agent.hasQueuedMessages()).toBe(false);
  });

  it("runs every tool once when a batch starts while a live steer is converted", async () => {
    const converting = createDeferred();
    const proceed = createDeferred();
    const accepted = createDeferred();
    const log: string[] = [];
    const early = names.map((name) => ({ ...makeCall(name), async: true as const }));
    const { agent, requests } = captureAgent(trackedTools(log), {
      convertToLlm: async (messages) => {
        if (requests.length === 1 && messages.includes(steer)) {
          converting.resolve();
          await proceed.promise;
        }
        return messages as Message[];
      },
      streamFn: (_model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        if (requests.length > 1) {
          queueMicrotask(() =>
            finishMessageStream(stream, makeAssistantMessage([{ type: "text", text: "ok" }])),
          );
          return stream;
        }
        void Promise.resolve().then(async () => {
          options?.onActiveResponse?.({
            steer: async () => {
              accepted.resolve();
              return true;
            },
            needsContinuation: () => false,
          });
          agent.steer(steer);
          await converting.promise;
          stream.push({ type: "start", partial: makeAssistantMessage([]) });
          early.forEach((toolCall, contentIndex) =>
            stream.push({
              type: "toolcall_end",
              contentIndex,
              toolCall,
              partial: makeAssistantMessage(early.slice(0, contentIndex + 1)),
            }),
          );
          await setImmediate();
          proceed.resolve();
          await accepted.promise;
          finishMessageStream(stream, makeAssistantMessage(early));
        });
        return stream;
      },
    });
    await agent.prompt("read three files");

    expect(log.filter((entry) => entry.endsWith(":start")).toSorted()).toEqual(
      names.map((name) => `${name}:start`).toSorted(),
    );
    expect(agent.state.messages.filter((message) => message.role === "toolResult")).toMatchObject(
      expectedResults(names),
    );
  });

  it.each([
    { from: "another session", arrivals: ["session"], ran: names, read: ["session"] },
    { from: "a person", arrivals: ["person"], ran: ["first"], read: ["person"] },
    {
      from: "another session, with a person's message taken back",
      arrivals: ["session", "person", "take back"],
      ran: names,
      read: ["session"],
    },
    {
      from: "another session, then a system update",
      arrivals: ["session", "update"],
      ran: names,
      read: ["session"],
    },
    {
      from: "another session, then a person",
      arrivals: ["session", "person"],
      ran: ["first"],
      read: ["session", "person"],
    },
  ])("runs the right sequential calls after input from $from", async ({ arrivals, ran, read }) => {
    const executed: string[] = [];
    const tools = names.map((name) => ({
      ...makeTool(name, executed),
      executionMode: "sequential" as const,
    }));
    const [first] = tools;
    if (first) {
      const execute = first.execute;
      first.execute = async (...args) => {
        for (const content of arrivals) {
          if (content === "take back") {
            agent.cancelSteeringMessage(
              (message) => "content" in message && message.content === "person",
            );
            continue;
          }
          agent.admitSteeringMessage(
            content === "update" ? systemUpdate : { ...steer, content },
            content === "session" ? "after-step" : undefined,
          )();
        }
        return execute(...args);
      };
    }
    const { agent, requests } = captureAgent(tools, {}, [
      names.map((name) => makeCall(name)),
      ...read.map(() => [{ type: "text" as const, text: "ok" }]),
    ]);
    await agent.prompt("read three files");

    expect(executed).toEqual(ran);
    expect(requests[1]?.filter((message) => message.role === "toolResult")).toMatchObject(
      expectedResults(ran),
    );
    const inputs = requests
      .slice(1)
      .map((request) =>
        request.findLast((message) => !JSON.stringify(message).includes(systemUpdate.content)),
      );
    expect(inputs).toMatchObject(read.map((content) => ({ role: "user", content })));
  });

  it.each([
    { name: "another session", timings: ["after-step"], command: false, wait: false },
    {
      name: "another session, then input that waits for commands",
      timings: ["after-step", "after-tool"],
      command: false,
      wait: true,
    },
    {
      name: "another session, then a person",
      timings: ["after-step", undefined],
      command: true,
      wait: true,
    },
  ] as const)("tells a running tool what input from $name may end", async (scenario) => {
    const seen: unknown[] = [];
    const tool = makeTool("first");
    const execute = tool.execute;
    tool.execute = async (...args) => {
      const input = getAgentToolExecutionContext()?.pendingInput;
      for (const timing of scenario.timings) {
        agent.admitSteeringMessage({ ...steer, content: String(timing) }, timing)();
      }
      seen.push({ command: input?.hasPending(), wait: input?.hasPending("wait") });
      return execute(...args);
    };
    const { agent } = captureAgent([tool], {}, [
      [makeCall("first")],
      ...scenario.timings.map(() => [{ type: "text" as const, text: "ok" }]),
    ]);
    await agent.prompt("run one tool");

    expect(seen).toEqual([{ command: scenario.command, wait: scenario.wait }]);
  });

  it("does not let an older steer interrupt a tool when delayed input arrives", async () => {
    const tool = makeTool("first");
    const execute = tool.execute;
    tool.interruptible = true;
    tool.execute = async (...args) => {
      agent.admitSteeringMessage({ ...steer, content: "later" }, "after-tool")();
      return execute(...args);
    };
    const { agent, requests } = captureAgent([tool], {
      steeringMode: "all",
      streamFn: createTurnSequenceStream(
        [[makeCall("first")], [{ type: "text", text: "ok" }]],
        [],
        (_, turn) => {
          if (turn === 1) {
            agent.steer(steer);
          }
        },
      ),
    });
    await agent.prompt("read a file");
    expect(requests[1]?.slice(-3)).toMatchObject([
      { role: "toolResult", isError: false },
      steer,
      { role: "user", content: "later" },
    ]);
  });

  it.each(["direct", "paused", "ready"] as const)("holds interruption (%s)", async (mode) => {
    const call = { toolCallId: "exec", toolName: "exec" };
    const tool = Object.assign(makeTool("exec"), { interruptible: true as const });
    const seen: unknown[] = [];
    tool.execute = async (_id, _args, signal) => {
      const release = holdUserInterruption();
      seen.push(agent.getToolInterruptionStatus(), agent.interruptTools());
      agent.steer(steer);
      const before = signal?.aborted;
      release();
      seen.push([before, agent.getToolInterruptionStatus(), signal?.aborted && signal.reason]);
      return { content: [], details: {} };
    };
    if (mode !== "direct") {
      attachInternalToolExecutionPreparer(tool, async ({ toolCallId, args, signal }) => {
        const gate = createDeferred();
        const run = () => tool.execute(toolCallId, {}, signal);
        const paused = mode === "paused" ? gate.promise.then(run) : undefined;
        const execute = (start?: () => void) => {
          start?.();
          gate.resolve();
          return paused ?? run();
        };
        return { kind: "ready", args, execute, dispose: () => {} };
      });
    }
    const { agent } = captureAgent([tool]);
    await agent.prompt("run");
    expect(seen).toEqual([
      { interruptible: [], blocked: [call] },
      { status: "blocked", tools: [call] },
      [false, { interruptible: [call], blocked: [] }, expect.any(ToolInterruptedByUser)],
    ]);
  });

  it.each([
    { held: "a live-taken steer", liveTaken: true, ran: names },
    { held: "an undelivered steer", liveTaken: false, ran: [] as string[] },
    {
      held: "a steer waiting for the tool",
      liveTaken: false,
      ran: [] as string[],
      timing: "after-tool" as const,
    },
    {
      held: "another session's message ahead of a person's",
      liveTaken: false,
      ran: [] as string[],
      timing: "after-step" as const,
    },
  ])("decides a later batch with $held", async (scenario) => {
    const { liveTaken, ran, timing } = scenario;
    const log: string[] = [];
    const live = { role: "user" as const, content: "held steer", timestamp: 1 };
    const later = { role: "user" as const, content: "arrived later", timestamp: 3 };
    const early = { ...makeCall("early"), async: true as const };
    const calls = [early, ...names.map((name) => makeCall(name))];
    const earlySettled = createDeferred();
    const turns = [
      [{ type: "text" as const, text: "ok" }],
      [{ type: "text" as const, text: "done" }],
    ];
    const requests: Message[][] = [];
    const { agent } = captureAgent([makeTool("early"), ...trackedTools(log)], {
      streamFn: (_model, context, options) => {
        requests.push(context.messages.slice());
        const stream = createAssistantMessageEventStream();
        if (requests.length > 1) {
          finishMessageStream(stream, makeAssistantMessage(turns.shift() ?? []));
          return stream;
        }
        void Promise.resolve().then(async () => {
          if (liveTaken || timing === "after-tool") {
            options?.onActiveResponse?.({
              steer: async () => true,
              needsContinuation: () => false,
            });
          }
          agent.admitSteeringMessage(live, timing)();
          await Promise.resolve();
          await Promise.resolve();
          stream.push({ type: "start", partial: makeAssistantMessage([]) });
          stream.push({
            type: "toolcall_end",
            contentIndex: 0,
            toolCall: early,
            partial: makeAssistantMessage([early]),
          });
          await earlySettled.promise;
          await setImmediate();
          agent.steer(later);
          finishMessageStream(stream, makeAssistantMessage(calls));
        });
        return stream;
      },
    });
    agent.subscribe((event) => {
      if (
        event.type === "message_end" &&
        event.message.role === "toolResult" &&
        event.message.toolCallId === "early"
      ) {
        earlySettled.resolve();
      }
    });
    await agent.prompt("read three files");

    expect(log.slice(0, 2)).toEqual(liveTaken ? parallelStart : []);
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results.slice(1)).toMatchObject(expectedResults(ran));
    expect(requests).toHaveLength(3);
    expect(requests[1]?.at(-1)).toMatchObject({ content: "held steer" });
    expect(requests[2]?.at(-1)).toMatchObject({ content: "arrived later" });
  });
});
