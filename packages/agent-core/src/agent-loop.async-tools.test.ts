import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Message,
  Model,
  ToolCall,
} from "@openclaw/llm-core";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createRequesterYieldCallback } from "../../../src/agents/openclaw-tools.requester-yield.js";
import { isToolResultError } from "../../../src/agents/tool-result-error.js";
import { createSessionsYieldTool } from "../../../src/agents/tools/sessions-yield-tool.js";
import { createDeferred, withTestTimeout } from "../../../test/helpers/promise.js";
import { streamOpenAICodexResponses } from "../../ai/src/providers/openai-chatgpt-responses.js";
import {
  closeServer,
  completedResponse as completedWireResponse,
  createLoopbackModel,
  createJwt,
} from "../../ai/src/providers/openai-chatgpt-responses.test-helpers.js";
import { transformMessages } from "../../ai/src/transcript-transform.js";
import { wireCall, wireMessage } from "../../ai/src/transports/openai-stream-cases.test-support.js";
import { runAgentLoop, runAgentLoopContinue } from "./agent-loop.js";
import * as fixtures from "./agent-loop.test-support.js";
import { streamAgentResponse } from "./agent-stream-response.js";
import { Agent } from "./agent.js";
import { setInternalToolRepeatPolicy } from "./internal-hooks.js";
import { RepetitionWatch } from "./repetition-guard.js";
import { distinctRecordOutputs, variedRows } from "./repetition-guard.test-fixtures.js";
import { getAgentToolExecutionContext } from "./tool-execution-context.js";
import type { AgentEvent, AgentMessage, AgentTool, AgentToolCall, StreamFn } from "./types.js";

const model: Model = { ...fixtures.model, id: "async-model", name: "Async Model", reasoning: true };
const usage = {
  input: 4,
  output: 3,
  cacheRead: 2,
  cacheWrite: 0,
  totalTokens: 9,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function assistant(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
  responseId?: string,
): AssistantMessage {
  return {
    ...fixtures.makeAssistantMessage(content),
    stopReason,
    model: model.id,
    usage: responseId ? { ...usage, input: 1, output: 1, cacheRead: 0, totalTokens: 2 } : usage,
    ...(responseId ? { responseId } : {}),
  };
}
function tool(name: string, execute: AgentTool["execute"]): AgentTool {
  return { name, label: name, description: name, parameters: Type.Object({}), execute };
}
function call(id: string, async = true): ToolCall {
  return { type: "toolCall", name: id, id, arguments: {}, ...(async ? { async: true } : {}) };
}
function pushCall(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  toolCall: ToolCall,
  contentIndex: number,
  partial: AssistantMessage,
) {
  stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
}

function textDelta(
  contentIndex: number,
  delta: string,
  partial?: AssistantMessage,
): AssistantMessageEvent {
  return { type: "text_delta", contentIndex, delta, ...(partial ? { partial } : {}) };
}

function completedResponse() {
  const stream = createAssistantMessageEventStream();
  fixtures.finishMessageStream(stream, assistant([{ type: "text", text: "done" }]));
  return stream;
}

const assistants = (messages: AgentMessage[]) => messages.filter((m) => m.role === "assistant");
const results = (messages: AgentMessage[]) => messages.filter((m) => m.role === "toolResult");
const resultFor = (messages: AgentMessage[], id: string) =>
  results(messages).find((m) => m.toolCallId === id);
const isTextDelta = (event: AgentEvent) =>
  event.type === "message_update" && event.assistantMessageEvent.type === "text_delta";
const wait = (signal: Promise<void>) =>
  withTestTimeout(signal, 1_000, "Agent event did not arrive");

function startCalls(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  calls: ToolCall[],
  message = assistant,
) {
  fixtures.startToolCalls(stream, calls, message);
}

const runFixture = (options: Parameters<typeof fixtures.captureToolLoop>[0]) =>
  fixtures.captureToolLoop({ ...options, config: { model, ...options.config } });

function cleanup(
  run: Promise<unknown>,
  streams: ReturnType<typeof createAssistantMessageEventStream>[],
  ...release: (() => void)[]
) {
  onTestFinished(async () => {
    release.forEach((resolve) => resolve());
    streams.forEach((stream) => stream.end(assistant([], "aborted")));
    await run;
  });
}

function outputLimitFailure(content: AssistantMessage["content"]): AssistantMessage {
  return {
    ...assistant(content, "error"),
    errorCode: "incomplete_tool_call",
    diagnostics: [
      {
        type: "openai_responses_terminal",
        timestamp: 1,
        details: {
          eventType: "response.incomplete",
          stopReason: "length",
          incompleteReason: "max_output_tokens",
        },
      },
    ],
  };
}

it.each(["mixed-parallel", "deferred-exclusive"] as const)(
  "preserves %s scheduling for streamed async calls",
  async (mode) => {
    const parallel = mode === "mixed-parallel";
    const fragmentCount = parallel ? 2 : 3;
    const preparing = createDeferred();
    const prepared = createDeferred();
    const firstDone = createDeferred();
    const secondDone = createDeferred();
    const toolStarted = {
      first: createDeferred(),
      second: createDeferred(),
      third: createDeferred(),
    };
    const preparedNames: string[] = [];
    const started: string[] = [];
    const make = (name: keyof typeof toolStarted, gate = Promise.resolve()) =>
      tool(name, async () => {
        started.push(name);
        toolStarted[name].resolve();
        await gate;
        return { content: [], details: {}, terminate: true };
      });
    const firstTool = make("first", firstDone.promise);
    const secondTool = make("second", secondDone.promise);
    const thirdTool = make("third");
    if (!parallel) {
      secondTool.executionMode = "sequential";
    }
    const calls = [call("first"), call("second", !parallel), call("third")];
    const { response, persisted, run, waitForMessage } = runFixture({
      tools: parallel ? [firstTool, secondTool, thirdTool] : [firstTool, thirdTool],
      config: {
        resolveDeferredTool: ({ toolCall }) =>
          toolCall.name === "second" ? secondTool : undefined,
        beforeToolCall: async ({ toolCall }) => {
          preparedNames.push(toolCall.name);
          if (toolCall.name === "first") {
            preparing.resolve();
            await prepared.promise;
          }
        },
      },
    });
    cleanup(run, [response], prepared.resolve, firstDone.resolve, secondDone.resolve);
    startCalls(response, calls);
    if (parallel) {
      fixtures.finishMessageStream(response, assistant(calls, "toolUse"), "toolUse");
    }
    await preparing.promise;
    await wait(waitForMessage(() => assistants(persisted).length === fragmentCount));
    expect(assistants(persisted)).toHaveLength(fragmentCount);
    expect(preparedNames).toEqual(["first"]);
    prepared.resolve();
    await wait(toolStarted.first.promise);
    if (parallel) {
      await wait(toolStarted.third.promise);
      expect(started).toEqual(["first", "second", "third"]);
      secondDone.resolve();
      await wait(waitForMessage(() => resultFor(persisted, "second") !== undefined));
      expect(resultFor(persisted, "first")).toBeUndefined();
      firstDone.resolve();
    } else {
      await setImmediate();
      expect(started).toEqual(["first"]);
      firstDone.resolve();
      await wait(toolStarted.second.promise);
      expect(started).toEqual(["first", "second"]);
      await setImmediate();
      expect(started).not.toContain("third");
      secondDone.resolve();
      await wait(toolStarted.third.promise);
      expect(started).toEqual(["first", "second", "third"]);
    }
    fixtures.finishMessageStream(response, assistant(calls));
    await run;
    expect(results(persisted)).toHaveLength(3);
  },
);

it("admits parallel work past a blocked repeat before the first result settles", async () => {
  const release = createDeferred();
  const started = createDeferred();
  const calls = Array.from({ length: 20 }, (_, i) => ({ ...call("read"), id: "read-" + i }));
  calls.push(call("other"));
  const read = vi.fn(async (id: string) => {
    if (id === "read-0") {
      await release.promise;
    }
    return { content: [], details: {} };
  });
  const { response, run, persisted } = runFixture({
    config: { toolRepeatRecoveryAttempts: 1, shouldStopAfterTurn: () => true },
    tools: [
      tool("read", read),
      tool("other", async () => {
        started.resolve();
        return { content: [], details: {} };
      }),
    ],
  });
  cleanup(run, [response], release.resolve);
  startCalls(response, calls);
  fixtures.finishMessageStream(response, assistant(calls));
  await wait(started.promise);
  expect(resultFor(persisted, "read-0")).toBeUndefined();
  expect(resultFor(persisted, "read-19")).toBeUndefined();
  release.resolve();
  await run;
  expect(read).toHaveBeenCalledTimes(19);
  expect(resultFor(persisted, "read-19")).toMatchObject({
    isError: true,
    details: { deniedReason: "tool_repeat_limit" },
  });
  expect(results(persisted).map((result) => result.toolCallId)).toContain("other");
});

it.each(
  (["parallel", "sequential"] as const).flatMap((toolExecution) =>
    [1, 2].flatMap((count) =>
      [false, true].map((recovered) => ({ toolExecution, count, recovered })),
    ),
  ),
)(
  "keeps an independent answer visible while $count $toolExecution async tools run (recovered=$recovered)",
  async ({ toolExecution, count, recovered }) => {
    const release = createDeferred();
    const visible = createDeferred();
    const answer = { type: "text" as const, text: "Done." };
    const calls = [call("first"), call("second")].slice(0, count);
    const second = vi.fn(async () => ({ content: [], details: {}, terminate: true }));
    const response = createAssistantMessageEventStream();
    let step = 0;
    const { run, persisted } = runFixture({
      config: { toolRepeatRecoveryAttempts: 1, toolExecution },
      streamFn: () => {
        if (recovered && step++ === 0) {
          return fixtures.reply(
            assistant(
              Array.from({ length: 20 }, (_, i) => ({ ...call("read", false), id: "read-" + i })),
              "toolUse",
            ),
          );
        }
        return response;
      },
      tools: [
        fixtures.makeTool("read"),
        tool("first", async () => {
          await release.promise;
          return { content: [], details: {}, terminate: true };
        }),
        tool("second", second),
      ],
      onEvent: (event) => {
        if (
          event.type === "message_start" &&
          event.message.role === "assistant" &&
          event.message.stopReason === "stop" &&
          event.message.content.some((block) => block.type === "text" && block.text === answer.text)
        ) {
          visible.resolve();
        }
      },
    });
    cleanup(run, [response], release.resolve);
    startCalls(response, calls);
    fixtures.finishMessageStream(response, assistant([...calls, answer]));
    await wait(visible.promise);
    await setImmediate();
    expect(assistants(persisted).filter((row) => row.stopReason === "stop")).toEqual([]);
    expect(resultFor(persisted, "first")).toBeUndefined();
    if (toolExecution === "sequential") {
      expect(second).not.toHaveBeenCalled();
    }
    release.resolve();
    const returned = await run;
    const settled = assistants(persisted).filter((row) => row.stopReason === "stop");
    expect(settled).toEqual([expect.objectContaining({ content: [answer] })]);
    expect(settled[0]?.endTurn).not.toBe(false);
    expect(persisted).toEqual(returned);
    expect(results(persisted)).toHaveLength(count + (recovered ? 20 : 0));
    if (recovered) {
      expect(resultFor(persisted, "read-19")).toMatchObject({
        details: { deniedReason: "tool_repeat_limit" },
      });
    }
    expect(second).toHaveBeenCalledTimes(count - 1);
  },
);

it("streams text and later calls while a deferred tool is resolving", async () => {
  const release = createDeferred();
  const resolving = createDeferred();
  const preview = createDeferred();
  const nextCall = createDeferred();
  const answerPreview = createDeferred();
  const first = call("first");
  const second = call("second");
  const text = { type: "text" as const, text: "Checking." };
  const terminal = async () => ({ content: [], details: {}, terminate: true });
  const { response, run, persisted } = runFixture({
    config: {
      toolRepeatRecoveryAttempts: 1,
      resolveDeferredTool: async () => {
        resolving.resolve();
        await release.promise;
        return tool("first", terminal);
      },
    },
    tools: [tool("second", terminal)],
    onEvent: (event) => {
      if (
        event.type === "message_start" &&
        event.message.role === "assistant" &&
        event.message.stopReason === "stop" &&
        event.message.content.some((block) => block.type === "text" && block.text === answer.text)
      ) {
        answerPreview.resolve();
      }
      if (isTextDelta(event)) {
        preview.resolve();
      }
      if (
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "toolcall_end" &&
        event.assistantMessageEvent.toolCall.id === second.id
      ) {
        nextCall.resolve();
      }
    },
  });
  cleanup(run, [response], release.resolve);
  startCalls(response, [first]);
  await wait(resolving.promise);
  response.push(textDelta(1, text.text, assistant([first, text])));
  pushCall(response, second, 2, assistant([first, text, second]));
  const answer = { type: "text" as const, text: "Done." };
  fixtures.finishMessageStream(response, assistant([first, text, second, answer]));
  await wait(preview.promise);
  await wait(nextCall.promise);
  await wait(answerPreview.promise);
  await setImmediate();
  expect(assistants(persisted).filter((row) => row.stopReason === "stop")).toEqual([]);
  expect(results(persisted)).toHaveLength(0);
  release.resolve();
  const returned = await run;
  expect(assistants(persisted).at(-1)?.content).toEqual([answer]);
  expect(persisted).toEqual(returned);
  expect(results(persisted)).toHaveLength(2);
});

it("restores provider order before a converter that only keeps standard message fields", async () => {
  const lookup = call("lookup");
  const draft = { type: "text" as const, text: "Unconfirmed." };
  const inputs: AgentMessage[][] = [];
  const streamFn = vi
    .fn<StreamFn>()
    .mockImplementationOnce(() => fixtures.reply(assistant([lookup, draft]), []))
    .mockImplementationOnce(completedResponse);
  const { run, persisted } = runFixture({
    tools: [fixtures.makeTool("lookup")],
    config: {
      toolRepeatRecoveryAttempts: 1,
      convertToLlm(messages) {
        inputs.push(structuredClone(messages));
        return messages
          .filter(
            (row): row is Message =>
              row.role === "user" || row.role === "assistant" || row.role === "toolResult",
          )
          .map((row) => {
            if (row.role !== "assistant") {
              return row;
            }
            const { role, content, provider, api, stopReason, timestamp } = row;
            return {
              role,
              content,
              provider,
              api,
              model: row.model,
              stopReason,
              usage: row.usage,
              timestamp,
            };
          });
      },
    },
    streamFn,
  });
  await run;
  const expected = [
    { role: "user" },
    { role: "assistant", content: [lookup, draft] },
    { role: "toolResult", toolCallId: lookup.id },
  ];
  expect.soft(inputs[1]).toMatchObject(expected);
  expect.soft(streamFn.mock.calls[1]?.[1].messages).toMatchObject(expected);
  expect(persisted.slice(1, 4)).toMatchObject([
    { role: "assistant", content: [lookup] },
    { role: "toolResult", toolCallId: lookup.id },
    { role: "assistant", endTurn: false, content: [draft] },
  ]);
});

it.each(["stop", "toolUse", "commentary", "signed", "stop-commentary"] as const)(
  "persists the settled %s tail and replays it before the async result",
  async (kind) => {
    const lookup = call("lookup");
    const note = {
      type: "text" as const,
      text: "Checking.",
      textSignature: JSON.stringify({ v: 1, id: "progress", phase: "commentary" }),
    };
    const draft = {
      type: "text" as const,
      text: "Unconfirmed.",
      ...(kind === "signed"
        ? { textSignature: JSON.stringify({ v: 1, id: "draft", phase: "final_answer" }) }
        : {}),
    };
    const tail = kind === "stop" ? [draft] : kind.endsWith("commentary") ? [note] : [note, draft];
    const response = createAssistantMessageEventStream();
    const snapshots: AgentMessage[] = [];
    const streamFn = vi
      .fn<StreamFn>()
      .mockReturnValueOnce(response)
      .mockImplementationOnce(completedResponse);
    const { run, waitForMessage, events } = runFixture({
      tools: [fixtures.makeTool("lookup")],
      config: { toolRepeatRecoveryAttempts: 1 },
      streamFn,
      onMessage: (message) => {
        snapshots.push(structuredClone(message));
      },
    });
    cleanup(run, [response]);
    startCalls(response, [lookup]);
    await wait(waitForMessage((row) => row.role === "toolResult"));
    if (kind !== "stop") {
      response.push({
        type: "text_end",
        contentIndex: 1,
        content: note.text,
        partial: assistant([lookup, note], "toolUse"),
      });
    }
    fixtures.finishMessageStream(
      response,
      assistant([lookup, ...tail], kind.startsWith("stop") ? "stop" : "toolUse"),
    );
    const returned = await run;
    expect(streamFn).toHaveBeenCalledTimes(2);
    expect(snapshots).toEqual(returned);
    const saved = assistants(snapshots);
    expect(saved).toHaveLength(3);
    expect(
      events
        .filter((event) => event.type === "message_end" && event.responseContinues)
        .map((event) => event.type === "message_end" && event.message),
    ).toEqual([saved[0]]);
    expect(saved[1]).toMatchObject({ content: tail, openclawSplitAnswer: true, endTurn: false });
    if (kind === "signed") {
      expect(saved[1]).toMatchObject({
        openclawDisplayContent: [
          note,
          {
            type: "text",
            text: draft.text,
            textSignature: JSON.stringify({ v: 1, id: "draft", phase: "commentary" }),
          },
        ],
      });
      expect(saved[2]).not.toHaveProperty("openclawDisplayContent");
      expect(saved[2]).not.toHaveProperty("display", false);
    }
    expect(saved[2]?.content).toEqual([{ type: "text", text: "done" }]);
    const continuation = streamFn.mock.calls[1]?.[1].messages;
    if (!continuation) {
      throw new Error("Expected a continuation request");
    }
    expect(continuation).toMatchObject([
      { role: "user" },
      { role: "assistant", content: [lookup, ...tail] },
      { role: "toolResult", toolCallId: lookup.id },
    ]);
    const replay = transformMessages(continuation, {
      ...model,
      id: "other",
    });
    expect(replay.map((row) => row.role)).toEqual(["user", "assistant", "toolResult"]);
    expect(replay[1]?.content).toMatchObject([
      { type: "toolCall", id: lookup.id },
      ...tail.map(({ text }) => ({ text })),
    ]);
    expect(replay[2]).toMatchObject({ toolCallId: lookup.id });
  },
);

it.each(["lead", "commentary", "signed", "preview", "terminal-commentary"] as const)(
  "saves the async call before its result and settles a done-only %s once",
  async (kind) => {
    const lookup = call("lookup");
    const lead = { type: "text" as const, text: "Checking." };
    const narration = kind === "terminal-commentary";
    const terminal = kind === "lead" || kind === "preview" || narration;
    const draft = {
      type: "text" as const,
      text: "Draft.",
      ...(kind === "signed" || kind === "commentary" || narration
        ? {
            textSignature: JSON.stringify({
              v: 1,
              id: "draft",
              phase: kind === "signed" ? "final_answer" : "commentary",
            }),
          }
        : {}),
    };
    const content = [...(terminal ? [lead] : []), lookup, ...(kind === "lead" ? [] : [draft])];
    const streamFn = vi
      .fn<StreamFn>()
      .mockImplementationOnce(() => fixtures.reply(assistant(content)))
      .mockImplementationOnce(completedResponse);
    const release = createDeferred();
    const preview = createDeferred();
    const snapshots: AgentMessage[] = [];
    const { run, events } = runFixture({
      config: { toolRepeatRecoveryAttempts: 1 },
      streamFn,
      tools: [
        tool("lookup", async () => {
          if (kind === "preview") {
            await release.promise;
          }
          return { content: [], details: {}, terminate: terminal };
        }),
      ],
      onEvent: (event) => {
        if (
          event.type === "message_start" &&
          event.message.role === "assistant" &&
          event.message.content.some((block) => block.type === "text" && block.text === draft.text)
        ) {
          preview.resolve();
        }
        if (event.type === "message_end") {
          snapshots.push(structuredClone(event.message));
        }
      },
    });
    cleanup(run, [], release.resolve);
    if (kind === "preview") {
      await wait(preview.promise);
      expect(results(snapshots)).toEqual([]);
      release.resolve();
    }
    expect(await run).toEqual(snapshots);
    expect(snapshots.slice(1, 3)).toMatchObject([
      { role: "assistant", stopReason: "toolUse", content: terminal ? [lead, lookup] : [lookup] },
      { role: "toolResult", toolCallId: lookup.id },
    ]);
    expect(streamFn).toHaveBeenCalledTimes(terminal ? 1 : 2);
    if (narration) {
      expect(snapshots.at(-1)).toMatchObject({
        content: [draft],
        endTurn: false,
        openclawToolTurnEnded: true,
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "message_end",
          message: snapshots.at(-1),
          holdForToolSettlement: true,
        }),
      );
    }
    const visible = assistants(snapshots)
      .filter((row) => row.stopReason === "stop" && row.endTurn !== false)
      .flatMap((row) => row.content);
    expect(visible).toEqual(
      kind === "lead" || narration ? [] : terminal ? [draft] : [{ type: "text", text: "done" }],
    );
  },
);

it("replays both async calls before the first result when the response ends with the second call", async () => {
  const first = call("first"),
    second = call("second");
  const progress = { type: "text" as const, text: "Still looking." };
  const response = createAssistantMessageEventStream();
  const streamFn = vi
    .fn<StreamFn>()
    .mockReturnValueOnce(response)
    .mockImplementationOnce(completedResponse);
  const { run, waitForMessage } = runFixture({
    tools: [fixtures.makeTool("first"), fixtures.makeTool("second")],
    config: { toolRepeatRecoveryAttempts: 1 },
    streamFn,
  });
  cleanup(run, [response]);
  startCalls(response, [first]);
  await wait(waitForMessage((row) => row.role === "toolResult"));
  const source = assistant([first, progress, second], "toolUse");
  pushCall(response, second, 2, source);
  fixtures.finishMessageStream(response, source);
  await run;
  const continuation = streamFn.mock.calls[1]?.[1].messages;
  if (!continuation) {
    throw new Error("Expected both results to reach the next request");
  }
  expect(transformMessages(continuation, { ...model, id: "other" })).toMatchObject([
    { role: "user" },
    { role: "assistant", content: [{ id: first.id }, progress, { id: second.id }] },
    { role: "toolResult", toolCallId: first.id },
    { role: "toolResult", toolCallId: second.id },
  ]);
});

it("streams ordinary SDK text without holding it for an invalid recovery limit", async () => {
  const text = { type: "text" as const, text: "Done." };
  const reply = assistant([text]);
  const { run, events } = runFixture({
    config: { toolRepeatRecoveryAttempts: 3 },
    tools: [fixtures.makeTool("read")],
    streamFn: () =>
      fixtures.reply(reply, [
        { type: "start", partial: assistant([]) },
        textDelta(0, text.text, reply),
      ]),
  });
  await run;
  const delta = events.find(isTextDelta);
  expect(delta).toBeDefined();
  expect(delta).not.toHaveProperty("holdForToolSettlement", true);
});

it("does not resume an unfinished provider draft after a terminal lookup", async () => {
  const lookup = call("lookup");
  const draft = { type: "text" as const, text: "Still checking." };
  const { agent, requests, events } = fixtures.captureAgent(
    [tool("lookup", async () => ({ content: [], details: {}, terminate: true }))],
    {
      streamFn: () =>
        requests.length === 1
          ? fixtures.reply({ ...assistant([lookup, draft]), endTurn: false })
          : completedResponse(),
    },
  );
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
  await agent.prompt("Read.");
  const tail = agent.state.messages.at(-1);
  expect(tail).toMatchObject({ role: "assistant", content: [draft], endTurn: false });
  expect(events).toContainEqual(
    expect.objectContaining({ type: "message_end", message: tail, holdForToolSettlement: true }),
  );
  await expect(agent.continue()).rejects.toMatchObject({ role: "assistant" });
  const resume = vi.fn(completedResponse);
  await expect(
    runAgentLoopContinue(
      { systemPrompt: "", messages: structuredClone(agent.state.messages) },
      fixtures.config,
      () => {},
      undefined,
      resume,
    ),
  ).rejects.toMatchObject({ role: "assistant" });
  expect(resume).not.toHaveBeenCalled();
  expect(requests).toHaveLength(1);
});

it.each([false, true])(
  "keeps a paused synchronous denial bound to its guard (replaced details=%s)",
  async (replace) => {
    const reads: string[] = [];
    const tools = [fixtures.makeTool("read", reads)];
    const { agent, requests } = fixtures.captureAgent(
      tools,
      {
        prepareNextTurnWithContext: ({ toolResults }) =>
          toolResults.some((row) => row.toolCallId === "blocked") ? { stop: true } : undefined,
        afterToolOutcome: async ({ executionStarted }) =>
          !executionStarted && replace ? { details: { replaced: true } } : undefined,
      },
      [
        Array.from({ length: 19 }, (_, i) => fixtures.makeCall("read", String(i))),
        [fixtures.makeCall("read", "blocked")],
        [{ type: "text", text: "Recovered." }],
      ],
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("Start");
    const saved = structuredClone(agent.state.messages);
    expect(saved.at(-1)).toMatchObject({
      role: "toolResult",
      toolCallId: "blocked",
      isError: true,
    });
    const retry = vi.fn(
      fixtures.createTurnSequenceStream([
        [fixtures.makeCall("read", "retry")],
        [{ type: "text", text: "Fresh answer" }],
      ]),
    );
    const context = { systemPrompt: "", messages: saved, tools };
    const config = { ...fixtures.config, toolRepeatRecoveryAttempts: 1 };
    const emit = vi.fn();
    await expect(
      runAgentLoopContinue(context, config, emit, undefined, retry),
    ).rejects.toMatchObject({ role: "toolResult" });
    await expect(runAgentLoop([], context, config, emit, undefined, retry)).rejects.toMatchObject({
      role: "toolResult",
    });
    expect(emit).not.toHaveBeenCalled();
    const rebuilt = new Agent({ initialState: { model, tools, messages: saved }, streamFn: retry });
    await expect(rebuilt.continue()).rejects.toMatchObject({ role: "toolResult" });
    expect(retry).not.toHaveBeenCalled();
    await agent.continue();
    expect(requests).toHaveLength(3);
    expect(requests.at(-1)?.at(-1)).toMatchObject({
      content: expect.stringContaining("different approach"),
    });
    expect(reads).toHaveLength(19);
    await rebuilt.prompt("Fresh input");
    expect(reads).toHaveLength(20);
    expect(rebuilt.state.messages.at(-1)).toMatchObject({ content: [{ text: "Fresh answer" }] });
  },
);

it("keeps thinking and its signature when Stop discards withheld text", async () => {
  const thought = {
    type: "thinking" as const,
    thinking: "Fixture",
    thinkingSignature: "fixture-metadata",
  };
  const draft = { type: "text" as const, text: "Held draft" };
  const partial = assistant([thought, draft]);
  const { agent, events } = fixtures.captureAgent([fixtures.makeTool("read")], {
    streamFn: () =>
      fixtures.reply(partial, [
        { type: "start", partial: assistant([]) },
        {
          type: "thinking_end",
          contentIndex: 0,
          content: thought.thinking,
          partial: assistant([thought]),
        },
        textDelta(1, draft.text, partial),
      ]),
  });
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
  agent.subscribe((event) => {
    if (isTextDelta(event)) {
      agent.abort();
    }
  });
  await agent.prompt("Start");
  const saved = assistants(agent.state.messages);
  expect(saved[0]).toMatchObject({ stopReason: "aborted", content: [thought], usage });
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "message_end",
      message: saved[0],
      holdForToolSettlement: true,
    }),
  );
});

it("resumes a paused recovery after a blocked async call with provider commentary", async () => {
  const blocked = { ...call("blocked"), name: "read" };
  const progress = {
    type: "text" as const,
    text: "Still checking.",
    textSignature: JSON.stringify({ v: 1, id: "progress", phase: "commentary" }),
  };
  const reads: string[] = [];
  let prepared: AssistantMessage | undefined;
  const { agent, requests } = fixtures.captureAgent([fixtures.makeTool("read", reads)], {
    prepareNextTurnWithContext: ({ toolResults, message }) => {
      if (toolResults.some((r) => r.toolCallId === blocked.id)) {
        prepared = structuredClone(message);
        return { stop: true };
      }
      return undefined;
    },
    streamFn: () => {
      if (requests.length === 1) {
        return fixtures.reply(
          assistant(
            Array.from({ length: 19 }, (_, i) => ({ ...call("read", false), id: "r-" + i })),
            "toolUse",
          ),
        );
      }
      if (requests.length === 2) {
        const partial = assistant([blocked], "toolUse");
        return fixtures.reply({ ...assistant([blocked, progress]), endTurn: true }, [
          { type: "start", partial },
          { type: "toolcall_end", contentIndex: 0, toolCall: blocked, partial },
        ]);
      }
      return completedResponse();
    },
  });
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
  await agent.prompt("Read.");
  expect(prepared).toEqual(agent.state.messages.at(-1));
  expect(agent.state.messages.at(-1)).toMatchObject({
    role: "assistant",
    content: [progress],
    openclawSplitAnswer: true,
    endTurn: false,
  });
  const retry = vi.fn(
    fixtures.createTurnSequenceStream([
      [fixtures.makeCall("read", "retried")],
      [{ type: "text", text: "Unexpected answer" }],
    ]),
  );
  await expect(
    runAgentLoopContinue(
      {
        systemPrompt: "",
        messages: structuredClone(agent.state.messages),
        tools: [fixtures.makeTool("read", reads)],
      },
      { ...fixtures.config, toolRepeatRecoveryAttempts: 1 },
      () => {},
      undefined,
      retry,
    ),
  ).rejects.toMatchObject({ role: "assistant" });
  const rebuilt = new Agent({
    initialState: {
      model,
      messages: structuredClone(agent.state.messages),
      tools: [fixtures.makeTool("read", reads)],
    },
    streamFn: retry,
  });
  await expect(rebuilt.continue()).rejects.toMatchObject({ role: "assistant" });
  expect(retry).not.toHaveBeenCalled();
  await agent.continue();
  expect(reads).toHaveLength(19);
  expect(requests).toHaveLength(3);
  expect(requests.at(-1)?.filter((m) => m.role === "user" && m.operatorMessage)).toMatchObject([
    { operatorMessage: { turnScoped: true } },
  ]);
  expect(
    transformMessages(requests.at(-1) ?? [], { ...model, id: "other" }).slice(-3),
  ).toMatchObject([
    { role: "assistant", content: [{ type: "toolCall", id: blocked.id }, { text: progress.text }] },
    { role: "toolResult", toolCallId: blocked.id },
    { role: "user", content: expect.stringContaining("different approach") },
  ]);
  expect(agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "done" }] });
});

it("starts an independent synchronous call before an async sibling settles when recovery is enabled", async () => {
  const started = createDeferred();
  const release = createDeferred();
  const first = call("first");
  const second = call("second", false);
  const terminal = { content: [], details: {}, terminate: true };
  const { response, run, persisted } = runFixture({
    config: { toolRepeatRecoveryAttempts: 1 },
    tools: [
      tool("first", async () => {
        await release.promise;
        return terminal;
      }),
      tool("second", async () => {
        started.resolve();
        return terminal;
      }),
    ],
  });
  cleanup(run, [response], release.resolve);
  startCalls(response, [first]);
  fixtures.finishMessageStream(
    response,
    assistant([first, second, { type: "text", text: "Done." }], "toolUse"),
  );
  await wait(started.promise);
  expect(resultFor(persisted, "first")).toBeUndefined();
  release.resolve();
  await run;
  expect(results(persisted)).toHaveLength(2);
});

it("delivers consecutive signed text completions in order before settling the answer", async () => {
  const blocks = ["Checking.", "Counter B."].map((text, index) => ({
    type: "text" as const,
    text,
    textSignature: JSON.stringify({
      v: 1,
      id: "item-" + index,
      phase: index ? "final_answer" : "commentary",
    }),
  }));
  const received: unknown[] = [];
  await runAgentLoop(
    [fixtures.user("Where is the counter?")],
    { systemPrompt: "", messages: [], tools: [fixtures.makeTool("lookup")] },
    { ...fixtures.config, toolRepeatGuard: true, toolRepeatRecoveryAttempts: 1 },
    (event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_end") {
        const update = event.assistantMessageEvent;
        received.push([update.contentIndex, update.content, event.holdForToolSettlement === true]);
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        received.push("settled");
      }
    },
    undefined,
    () =>
      fixtures.reply(fixtures.makeAssistantMessage(blocks), [
        { type: "start", partial: fixtures.makeAssistantMessage([]) },
        ...blocks.map(({ text }, contentIndex) => ({
          type: "text_end" as const,
          contentIndex,
          content: text,
          partial: fixtures.makeAssistantMessage(blocks.slice(0, contentIndex + 1)),
        })),
      ]),
  );
  expect(received).toEqual([[0, "Checking.", true], [1, "Counter B.", false], "settled"]);
});

it("forwards unchanged updates while isolating provider message snapshots", async () => {
  const message = fixtures.makeAssistantMessage([
    { type: "thinking", thinking: "synthetic thought" },
    { type: "text", text: "answer" },
    fixtures.makeCall("lookup"),
  ]);
  message.stopReason = "stop";
  const updates: AssistantMessageEvent[] = [
    { type: "thinking_start", contentIndex: 0, partial: message },
    { type: "thinking_delta", contentIndex: 0, delta: "synthetic thought", partial: message },
    { type: "thinking_end", contentIndex: 0, content: "synthetic thought", partial: message },
    { type: "text_start", contentIndex: 1, partial: message },
    { type: "text_delta", contentIndex: 1, delta: "answer", partial: message },
    { type: "text_end", contentIndex: 1, content: "answer", partial: message },
    { type: "toolcall_start", contentIndex: 2, partial: message },
    { type: "toolcall_delta", contentIndex: 2, delta: "{}", partial: message },
  ];
  let updateIndex = 0;
  await runAgentLoop(
    [fixtures.user("hello")],
    { systemPrompt: "", messages: [] },
    fixtures.config,
    (event) => {
      if (event.type === "message_update") {
        expect(event.assistantMessageEvent).toBe(updates[updateIndex++]);
        expect(event.message).not.toBe(message);
      }
    },
    undefined,
    () => fixtures.reply(message, [{ type: "start", partial: message }, ...updates]),
  );
  expect(updateIndex).toBe(updates.length);
});

it("does not commit an async fragment when a listener changes an ordinary update type", async () => {
  const message = fixtures.makeAssistantMessage([{ type: "text", text: "answer" }]);
  const events: AgentEvent[] = [];
  await runAgentLoop(
    [fixtures.user("hello")],
    { systemPrompt: "", messages: [] },
    fixtures.config,
    (event) => {
      events.push(event);
      if (event.type === "message_update") {
        Object.assign(event.assistantMessageEvent, {
          type: "toolcall_end",
          toolCall: { ...fixtures.makeCall("lookup"), async: true },
        });
      }
    },
    undefined,
    () =>
      fixtures.reply(message, [
        { type: "start", partial: message },
        { type: "text_delta", contentIndex: 0, delta: "answer", partial: message },
      ]),
  );
  expect(
    events.filter((event) => event.type === "message_end" && event.message.role === "assistant"),
  ).toEqual([{ type: "message_end", message }]);
  expect(events.some((event) => event.type === "tool_execution_start")).toBe(false);
});

it("transfers the detached async prefix directly to persistence preparation", async () => {
  const lookup = call("lookup");
  const source = assistant([lookup], "stop", "response-lookup");
  const clone = globalThis.structuredClone;
  const detached: unknown[] = [];
  const cloneSpy = vi.spyOn(globalThis, "structuredClone").mockImplementation((value) => {
    const result = clone(value);
    detached.push(result);
    return result;
  });
  onTestFinished(() => cloneSpy.mockRestore());
  const prepared: AssistantMessage[] = [];
  const emitted: AgentEvent[] = [];
  const executed: AssistantMessage[] = [];
  await streamAgentResponse(
    { systemPrompt: "", messages: [] },
    fixtures.config,
    undefined,
    (event) => void emitted.push(event),
    [],
    async (message) => {
      executed.push(message);
      expect(emitted).toContainEqual({ type: "message_end", message });
      return {
        messages: [],
        terminalToolCallIds: [],
        steeringMessages: [],
        terminate: false,
      };
    },
    (message) => {
      prepared.push(message);
      if (message.stopReason === "toolUse") {
        Object.freeze(message.content[0]);
        Object.freeze(message.content);
        Object.freeze(message);
      }
      return message;
    },
    () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: source } as const;
        yield { type: "toolcall_end", contentIndex: 0, toolCall: lookup, partial: source } as const;
        source.content.push({ type: "text", text: "after lookup" });
        yield {
          type: "text_delta",
          contentIndex: 1,
          delta: "after lookup",
          partial: source,
        } as const;
        yield { type: "done", reason: "stop", message: source } as const;
      },
      result: async () => source,
    }),
  );
  expect(detached).toHaveLength(1);
  expect(prepared[0]).toBe(detached[0]);
  expect(executed).toEqual([prepared[0]]);
  expect(prepared[0]).toEqual({
    ...assistant([call("lookup")], "toolUse", "response-lookup"),
    usage: fixtures.TEST_USAGE,
  });
  expect(prepared[1]?.content).toEqual([{ type: "text", text: "after lookup" }]);
  expect(source.content).toHaveLength(2);
});

it("persists an execution identity for a done-only async length response", async () => {
  const execute = vi.fn(async () => {
    const owner = getAgentToolExecutionContext()?.assistantMessage;
    expect(owner?.turnId).toBeTruthy();
    expect(persisted).toContain(owner);
    return { content: [], details: {}, terminate: true };
  });
  const { response, persisted, run } = runFixture({ tools: [tool("lookup", execute)] });
  fixtures.finishMessageStream(response, assistant([call("lookup")], "length"), "length");
  const result = await run;
  expect(result.at(-1)).toMatchObject(fixtures.expectedToolResult("lookup", false));
});

it("settles the fragment without publishing a delta when its start aborts the run", async () => {
  const response = createAssistantMessageEventStream();
  const lookup = call("lookup");
  const text = { type: "text" as const, text: "answer" };
  const agent = new Agent({
    initialState: { model, tools: [tool("lookup", async () => ({ content: [], details: {} }))] },
    streamFn: () => response,
  });
  const events: AgentEvent[] = [];
  let starts = 0;
  agent.subscribe((event) => {
    events.push(event);
    if (event.type === "message_start" && event.message.role === "assistant") {
      starts += 1;
      if (starts === 2) {
        agent.abort();
      }
    }
  });
  const run = agent.prompt("look up");
  cleanup(run, [response]);
  startCalls(response, [lookup]);
  response.push(textDelta(1, text.text, assistant([lookup, text])));
  fixtures.finishMessageStream(response, assistant([lookup, text], "aborted"), "aborted");
  await run;
  expect(starts).toBe(2);
  expect(events.some(isTextDelta)).toBe(false);
  expect(assistants(agent.state.messages).at(-1)).toMatchObject({
    content: [text],
    stopReason: "aborted",
  });
  expect(agent.state.streamingMessage).toBeUndefined();
});

it("persists async calls before admission and keeps the live answer visible through tool completion", async () => {
  const gate = createDeferred();
  const lookupStarted = createDeferred();
  const textUpdated = createDeferred();
  const resultPersisted = createDeferred();
  const source = call("lookup");
  const ordinary = call("ordinary", false);
  const executionOrder: string[] = [];
  const contexts: Context[] = [];
  const response = createAssistantMessageEventStream();
  const events: AgentEvent[] = [];
  const resultStates: Array<AgentMessage | undefined> = [];
  const lookup = vi.fn(async () => {
    const owner = getAgentToolExecutionContext()?.assistantMessage;
    expect(persisted).toContain(owner);
    expect(owner?.turnId).toBeTruthy();
    executionOrder.push("lookup");
    lookupStarted.resolve();
    await gate.promise;
    return { content: [{ type: "text" as const, text: "lookup result" }], details: {} };
  });
  const ordinaryExecute = vi.fn(async () => {
    executionOrder.push("ordinary");
    return { content: [], details: {} };
  });
  const streamFn: StreamFn = (_model, context) => {
    contexts.push({ messages: structuredClone(context.messages) });
    return contexts.length === 1 ? response : completedResponse();
  };
  const agent = new Agent({
    initialState: { model, tools: [tool("lookup", lookup), tool("ordinary", ordinaryExecute)] },
    streamFn,
  });
  const persisted = agent.state.messages;
  agent.subscribe((event) => {
    events.push(event);
    if (isTextDelta(event)) {
      textUpdated.resolve();
    }
    if (
      (event.type === "message_start" || event.type === "message_end") &&
      event.message.role === "toolResult"
    ) {
      resultStates.push(agent.state.streamingMessage);
      if (event.type === "message_end") {
        resultPersisted.resolve();
      }
    }
  });
  const run = agent.prompt("look up");
  cleanup(run, [response], gate.resolve);
  startCalls(response, [source], (content) =>
    assistant(content, content.length ? "toolUse" : "stop"),
  );
  await wait(lookupStarted.promise);
  const text = { type: "text" as const, text: "independent answer" };
  response.push(textDelta(1, text.text, assistant([source, text])));
  await wait(textUpdated.promise);
  expect(agent.state.streamingMessage).toMatchObject({ role: "assistant", content: [text] });
  pushCall(response, ordinary, 2, assistant([source, text, ordinary]));
  await setImmediate();
  expect(ordinaryExecute).not.toHaveBeenCalled();
  expect(events.find(isTextDelta)).toMatchObject({
    assistantMessageEvent: { contentIndex: 0 },
    message: { content: [text] },
  });
  const activeAssistant = agent.state.streamingMessage;
  gate.resolve();
  await wait(resultPersisted.promise);
  expect(resultStates).toEqual([activeAssistant, activeAssistant]);
  expect(agent.state.streamingMessage).toBe(activeAssistant);
  fixtures.finishMessageStream(response, assistant([source, text, ordinary], "toolUse"), "toolUse");
  await run;
  const result = agent.state.messages;
  expect(executionOrder).toEqual(["lookup", "ordinary"]);
  expect(
    assistants(result)
      .flatMap((message) => message.content)
      .filter((item) => item.type === "toolCall")
      .map((item) => item.id),
  ).toEqual(["lookup", "ordinary"]);
  expect(contexts[1]?.messages).toEqual(persisted.slice(0, -1));
  expect(assistants(persisted).map((message) => message.usage.totalTokens)).toEqual([0, 9, 9]);
  expect(agent.state.streamingMessage).toBeUndefined();
});

it.each(["aborted", "output-limit"] as const)(
  "settles running async tools with queued source starts after %s",
  async (failureKind) => {
    const stopReason = failureKind === "aborted" ? "aborted" : "error";
    const outputLimit = failureKind === "output-limit";
    const gate = createDeferred();
    const persistTerminal = createDeferred();
    const firstStarted = createDeferred();
    const first = call("first");
    const second = call("second");
    const firstExecute = vi.fn<AgentTool["execute"]>(async (_id, _args, signal) => {
      firstStarted.resolve();
      await gate.promise;
      expect(signal?.aborted).toBe(!outputLimit);
      return { content: [], details: {} };
    });
    const secondExecute = vi.fn(async () => ({ content: [], details: {} }));
    const streamFn = vi.fn(() => response);
    const { response, persisted, events, run, waitForMessage } = runFixture({
      tools: [tool("first", firstExecute), tool("second", secondExecute)],
      config: { toolExecution: "sequential" },
      onMessage: (message) =>
        message.role === "assistant" && message.stopReason === stopReason
          ? persistTerminal.promise
          : undefined,
      streamFn,
    });
    cleanup(run, [response], gate.resolve, persistTerminal.resolve);
    startCalls(response, [first, second]);
    await wait(firstStarted.promise);
    const failure = {
      ...(outputLimit
        ? outputLimitFailure([first, second])
        : assistant([first, second], stopReason)),
      errorMessage: "stream failed",
    };
    fixtures.finishMessageStream(response, failure, stopReason);
    if (outputLimit) {
      gate.resolve();
    }
    await wait(waitForMessage((m) => m.role === "assistant" && m.stopReason === stopReason));
    await setImmediate();
    expect(events.at(-1)?.type).not.toBe("agent_end");
    gate.resolve();
    await wait(waitForMessage(() => results(persisted).length === 2));
    expect(secondExecute).toHaveBeenCalledTimes(outputLimit ? 1 : 0);
    persistTerminal.resolve();
    const result = await run;
    expect(result).toEqual(persisted);
    expect(secondExecute).toHaveBeenCalledTimes(outputLimit ? 1 : 0);
    expect(streamFn).toHaveBeenCalledTimes(1);
    expect(results(result)).toMatchObject([
      { toolCallId: "first", isError: false },
      { toolCallId: "second", isError: !outputLimit },
    ]);
    expect(events.at(-1)?.type).toBe("agent_end");
  },
);

it.each([
  { priorResult: "completed", asyncYield: true },
  { priorResult: "pending", asyncYield: true },
  { priorResult: "completed", asyncYield: false },
] as const)(
  "delivers $priorResult async output before yielding (async yield: $asyncYield)",
  async ({ priorResult, asyncYield }) => {
    const controller = new AbortController();
    const lookupStarted = createDeferred();
    const lookupRelease = createDeferred();
    const first = createAssistantMessageEventStream();
    const second = createAssistantMessageEventStream();
    const inputs: Context["messages"][] = [];
    const lookupCall = call("lookup");
    const yieldCall: ToolCall = {
      ...call("yield-first", asyncYield),
      name: "sessions_yield",
      arguments: { waitFor: "message" },
    };
    const lookup = tool("lookup", async () => {
      lookupStarted.resolve();
      await lookupRelease.promise;
      return { content: [{ type: "text", text: "already completed" }], details: {} };
    });
    const claimYield = vi.fn(
      createRequesterYieldCallback({
        requesterAgentId: "diagnostic",
        claimYieldCompletion: () => true,
      }),
    );
    const onYield = vi.fn(() => {
      controller.abort(new Error("sessions_yield"));
      fixtures.finishMessageStream(
        inputs.length === 1 ? first : second,
        {
          ...assistant([], "aborted", "yielded"),
          errorMessage: "sessions_yield",
        },
        "aborted",
      );
    });
    const yieldTool = createSessionsYieldTool({
      sessionId: "diagnostic-child",
      claimYield,
      onYield,
    });
    const streamFn: StreamFn = (_model, context) => {
      inputs.push(structuredClone(context.messages));
      if (inputs.length === 1) {
        return first;
      }
      const nextCall = { ...yieldCall, id: "yield-next", async: true as const };
      startCalls(second, [nextCall], (content) => assistant(content, "stop", "second"));
      return second;
    };
    const { persisted, run, waitForMessage } = runFixture({
      tools: [lookup, yieldTool],
      config: {
        afterToolCall: async ({ result }) => ({ isError: isToolResultError(result) }),
      },
      signal: controller.signal,
      streamFn,
    });
    cleanup(run, [first, second], lookupRelease.resolve, () => controller.abort());
    startCalls(first, [lookupCall], (content) => assistant(content, "stop", "first"));
    await lookupStarted.promise;
    if (priorResult !== "pending") {
      lookupRelease.resolve();
      await waitForMessage(() => resultFor(persisted, "lookup") !== undefined);
    }
    pushCall(first, yieldCall, 1, assistant([lookupCall, yieldCall], "stop", "first"));
    if (!asyncYield) {
      fixtures.finishMessageStream(
        first,
        assistant([lookupCall, yieldCall], "toolUse", "first"),
        "toolUse",
      );
    }
    await waitForMessage(() => resultFor(persisted, "yield-first") !== undefined);
    expect(claimYield).not.toHaveBeenCalled();
    expect(onYield).not.toHaveBeenCalled();
    expect(resultFor(persisted, "yield-first")).toMatchObject({
      isError: false,
      details: { status: "deferred" },
    });
    if (priorResult === "pending") {
      expect(resultFor(persisted, "lookup")).toBeUndefined();
      lookupRelease.resolve();
      await waitForMessage(() => resultFor(persisted, "lookup") !== undefined);
    }
    if (asyncYield) {
      fixtures.finishMessageStream(first, assistant([lookupCall, yieldCall], "stop", "first"));
    }
    await run;
    expect(claimYield).toHaveBeenCalledTimes(1);
    expect(onYield).toHaveBeenCalledTimes(1);
    expect(inputs).toHaveLength(2);
    expect(resultFor(inputs[1] ?? [], "lookup")).toMatchObject({
      isError: false,
      content: [{ type: "text", text: "already completed" }],
    });
  },
);

describe("repetition stop at the stream owner", () => {
  const loop = "Please provide more input. ".repeat(800);
  const marker = "[Repetitive output stopped]";

  function expectResponse(
    { result, events, requests }: Awaited<ReturnType<typeof runResponse>>,
    content: AssistantMessage["content"],
    stopped = false,
  ) {
    expect(requests).toBe(1);
    const expected = {
      stopReason: stopped ? "error" : "stop",
      content,
      ...(stopped ? { errorCode: "openclaw_repetitive_output", providerReplay: undefined } : {}),
    };
    expect(result.at(-1)).toMatchObject(expected);
    expect(events.findLast((event) => event.type === "message_end")).toMatchObject({
      message: expected,
    });
  }

  async function runResponse(content: AssistantMessage["content"], mode = "text") {
    const terminalOnly = mode === "terminal" || mode === "replaced terminal";
    const initialText = mode.startsWith("replaced")
      ? variedRows.slice(0, loop.length + 1)
      : undefined;
    let requests = 0;
    const streamFn: StreamFn = () => {
      requests += 1;
      const events: AssistantMessageEvent[] = [];
      const message = fixtures.makeAssistantMessage(content);
      message.providerReplay = {
        v: 1,
        type: "test-checkpoint",
        data: "opaque state containing discarded output",
        api: message.api,
        provider: message.provider,
        model: message.model,
      };
      if (!terminalOnly || initialText !== undefined) {
        events.push({ type: "start", partial: fixtures.makeAssistantMessage([]) });
      }
      if (initialText !== undefined) {
        events.push(
          textDelta(
            0,
            initialText,
            fixtures.makeAssistantMessage([{ type: "text", text: initialText }]),
          ),
        );
      }
      for (const [contentIndex, block] of (terminalOnly ? [] : content).entries()) {
        const snapshot = { contentIndex, partial: message };
        if (block.type === "text" && mode === "incremental text") {
          for (let offset = 0; offset < block.text.length; offset += 1024) {
            events.push(textDelta(contentIndex, block.text.slice(offset, offset + 1024)));
          }
        } else if (block.type === "text") {
          events.push({ type: "text_delta", ...snapshot, delta: block.text });
        } else if (block.type === "thinking") {
          events.push({ type: "thinking_delta", ...snapshot, delta: block.thinking });
        }
      }
      return fixtures.reply(message, events);
    };
    const { run, events } = fixtures.captureToolLoop({
      prompt: fixtures.user(),
      tools: [],
      streamFn,
    });
    return { result: await run, events, requests };
  }

  it.each(distinctRecordOutputs)("delivers $name without truncation", async ({ text }) => {
    const content: AssistantMessage["content"] = [{ type: "text", text }];
    expectResponse(await runResponse(content), content);
  });

  it.each([
    "text",
    "incremental text",
    "thinking",
    "terminal",
    "replaced terminal",
    "replaced stream",
  ])("quarantines a repetitive %s block before persistence and replay", async (kind) => {
    const prefix: AssistantMessage["content"] = kind.startsWith("replaced")
      ? []
      : [{ type: "text", text: "Earlier answer stays intact." }];
    const content: AssistantMessage["content"] = [
      ...prefix,
      kind === "thinking" ? { type: "thinking", thinking: loop } : { type: "text", text: loop },
    ];
    const response = await runResponse(content, kind);
    const expected: AssistantMessage["content"] = [...prefix, { type: "text", text: marker }];
    expectResponse(response, expected, true);
    if (kind.startsWith("replaced")) {
      return;
    }
    const replay: Message[][] = [];
    await runAgentLoop(
      [fixtures.user("try a shorter request")],
      { systemPrompt: "", messages: response.result, tools: [] },
      fixtures.config,
      () => {},
      undefined,
      fixtures.createTurnSequenceStream([[{ type: "text", text: "Recovered." }]], replay),
    );
    expect(JSON.stringify(replay)).not.toContain("Please provide more input.");
    expect(JSON.stringify(replay)).toContain(marker);
  });

  it("watches a queued reasoning stream exactly once, in linear work", async () => {
    const prefix = "QUEUED_REASONING:";
    const chunks = Array.from(
      { length: 2048 },
      (_, index) =>
        `${index === 0 ? prefix : ""}step ${index} ${index * 7919}`.padEnd(63, ".") + "\n",
    );
    const thinking = chunks.join("");
    const content: AssistantMessage["content"] = [{ type: "thinking", thinking }];
    const prefixWork = vi.spyOn(String.prototype, "startsWith");
    const watched = vi.spyOn(RepetitionWatch.prototype, "feed");
    try {
      const response = await fixtures.captureToolLoop({
        prompt: fixtures.user(),
        tools: [],
        streamFn: () => {
          const message = fixtures.makeAssistantMessage(content);
          return fixtures.reply(message, [
            { type: "start", partial: message },
            ...chunks.map((delta) => ({
              type: "thinking_delta" as const,
              contentIndex: 0,
              delta,
              partial: message,
            })),
          ]);
        },
      }).run;
      expect(response.at(-1)).toMatchObject({ stopReason: "stop", content });
      let compared = 0;
      for (const [index, [search]] of prefixWork.mock.calls.entries()) {
        const text = String(prefixWork.mock.contexts[index]);
        if (text.slice(0, prefix.length) === prefix && search.length > prefix.length) {
          compared += search.length;
        }
      }
      expect(compared).toBeLessThan(thinking.length * 4);
      expect(watched.mock.calls.map(([text]) => text).join("")).toBe(thinking);
    } finally {
      prefixWork.mockRestore();
      watched.mockRestore();
    }
  });

  it("quarantines a same-length rewrite that a delta event carries", async () => {
    const head = variedRows.slice(0, 20_000);
    const tail = variedRows.slice(20_000, loop.length);
    const rewritten = fixtures.makeAssistantMessage([{ type: "thinking", thinking: loop }]);
    const { run, events } = fixtures.captureToolLoop({
      prompt: fixtures.user(),
      tools: [],
      streamFn: () =>
        fixtures.reply(rewritten, [
          { type: "start", partial: fixtures.makeAssistantMessage([]) },
          {
            type: "thinking_delta",
            contentIndex: 0,
            delta: head,
            partial: fixtures.makeAssistantMessage([{ type: "thinking", thinking: head }]),
          },
          { type: "thinking_delta", contentIndex: 0, delta: tail, partial: rewritten },
        ]),
    });
    expectResponse(
      { result: await run, events, requests: 1 },
      [{ type: "text", text: marker }],
      true,
    );
  });

  it.each(["unadmitted snapshot", "delta", "error snapshot"])(
    "quarantines a repetitive %s without admitting new tools, aborting admitted work, or retrying",
    async (source) => {
      const admitted = source !== "unadmitted snapshot";
      const response = createAssistantMessageEventStream();
      const started = createDeferred();
      const settledTool = createDeferred();
      const observed = { requests: 0, toolAborted: false };
      let requestSignal: AbortSignal | undefined;
      const executed: string[] = [];
      const kept: AgentToolCall = { ...fixtures.makeCall("kept"), async: true };
      const discarded = fixtures.makeCall("discarded");
      const streamFn: StreamFn = (_model, _context, options) => {
        if (++observed.requests > 1) {
          return fixtures.reply(
            fixtures.makeAssistantMessage([{ type: "text", text: "Unexpected retry." }]),
          );
        }
        requestSignal = options?.signal;
        requestSignal?.addEventListener("abort", () => settledTool.resolve(), { once: true });
        return response;
      };
      const { run } = fixtures.captureToolLoop({
        prompt: fixtures.user(),
        tools: [
          {
            ...fixtures.makeTool("kept"),
            execute: async (_id, _args, signal) => {
              executed.push("kept");
              started.resolve();
              await settledTool.promise;
              observed.toolAborted = signal?.aborted ?? false;
              return { content: [{ type: "text", text: "Saved." }], details: {} };
            },
          },
          fixtures.makeTool("discarded", executed),
        ],
        onEvent: (event) => {
          if (
            event.type === "message_end" &&
            event.message.role === "assistant" &&
            event.message.content.some((item) => item.type === "text")
          ) {
            settledTool.resolve();
          }
        },
        streamFn,
      });
      const text = { type: "text" as const, text: loop };
      const bad = fixtures.makeAssistantMessage(admitted ? [kept, text, discarded] : [text, kept]);
      if (admitted) {
        fixtures.startToolCalls(response, [kept]);
        await started.promise;
      } else {
        response.push({ type: "start", partial: fixtures.makeAssistantMessage([]) });
      }
      if (source === "error snapshot") {
        response.push({ type: "error", reason: "error", error: { ...bad, stopReason: "error" } });
      } else {
        response.push(
          source === "delta"
            ? { type: "text_delta", contentIndex: 1, delta: loop, partial: bad }
            : { type: "toolcall_end", contentIndex: 1, toolCall: kept, partial: bad },
        );
        response.push({ type: "done", reason: "toolUse", message: bad });
      }
      response.end();
      const result = await run;
      expect(observed).toEqual({ requests: 1, toolAborted: false });
      expect(requestSignal?.aborted).toBe(true);
      expect(executed).toEqual(admitted ? ["kept"] : []);
      expect(result.filter((message) => message.role === "toolResult")).toMatchObject(
        admitted ? [{ toolCallId: "kept", content: [{ type: "text", text: "Saved." }] }] : [],
      );
      expect(result.filter((message) => message.role === "assistant")).toMatchObject([
        ...(admitted ? [{ content: [kept], stopReason: "toolUse" }] : []),
        { content: [{ type: "text", text: marker }], stopReason: "error" },
      ]);
      expect(JSON.stringify(result)).not.toContain("Please provide more input.");
    },
  );
});

describe("Responses continuation", () => {
  const textItem = (id: string, text: string) => ({
    ...wireMessage(id, text),
    phase: "final_answer",
  });

  it("Responses continues end_turn:false text through a tool result to the final answer", async () => {
    const requests: ResponseCreateParamsStreaming[] = [];
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (socket) => {
      socket.on("message", (data) => {
        requests.push(JSON.parse(rawDataToString(data)) as ResponseCreateParamsStreaming);
        const index = requests.length;
        const output =
          index === 2
            ? { ...wireCall("check", "check"), status: "completed" }
            : index === 1
              ? textItem("msg_progress", "I am checking the result.")
              : textItem("msg_final", "The check passed.");
        const event = completedWireResponse(`resp_${index}`);
        Object.assign(event.response, { end_turn: index === 3, output: [output] });
        socket.send(JSON.stringify(event));
      });
    });
    await once(server, "listening");
    const responseModel = createLoopbackModel(server);
    const apiKey = createJwt();
    const executed: string[] = [];
    try {
      const { run, events } = fixtures.captureToolLoop({
        prompt: fixtures.user("Check the result and report it."),
        tools: [fixtures.makeTool("check", executed)],
        config: { model: responseModel },
        streamFn: (_model, context, options) =>
          streamOpenAICodexResponses(responseModel, context, {
            ...options,
            apiKey,
            transport: "websocket",
          }),
      });
      const result = await run;
      expect(requests).toHaveLength(3);
      expect(executed).toEqual(["check"]);
      expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
      expect(JSON.stringify(requests)).not.toContain("openai_responses_terminal");
      expect(result.at(-1)).toMatchObject({
        role: "assistant",
        content: [expect.objectContaining({ text: "The check passed." })],
      });
      const expectInput = (index: number, item: object) =>
        expect(requests[index]?.input).toEqual(
          expect.arrayContaining([expect.objectContaining(item)]),
        );
      expectInput(1, {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [expect.objectContaining({ text: "I am checking the result." })],
      });
      expectInput(2, {
        type: "function_call_output",
        call_id: "call_check",
        output: "check result",
      });
    } finally {
      await closeServer(server, server.clients);
    }
  });
});
