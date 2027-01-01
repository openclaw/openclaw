import type { Message } from "@openclaw/llm-core";
import { expect, it } from "vitest";
import {
  model,
  createTurnSequenceStream,
  makeAssistantMessage,
  makeCall,
  makeTool,
  reply,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import { setInternalToolRepeatPolicy } from "../../packages/agent-core/src/internal-hooks.js";
import { SqliteTranscriptMutationConflictError } from "../config/sessions/session-mutation-conflict-error.js";
import { Agent, runAgentLoop, convertToLlm, type AgentMessage } from "./agent-core.js";
import { restoreSplitResponses } from "./provider-stream-shared.js";

it.each(
  ["agent", "loop"].flatMap((entry) =>
    [false, true].flatMap((asyncCall) =>
      [0, 1].map((attempts) => ({ entry, asyncCall, attempts })),
    ),
  ),
)(
  "saves one complete SDK response (entry=$entry, async=$asyncCall, recovery=$attempts)",
  async ({ entry, asyncCall, attempts }) => {
    const call = { ...makeCall("read", "lookup"), ...(asyncCall ? { async: true as const } : {}) };
    const first = {
      ...makeAssistantMessage([
        { type: "text" as const, text: "Checking." },
        call,
        { type: "text" as const, text: "Unconfirmed." },
      ]),
      responseId: "first",
      endTurn: false,
      usage: { ...makeAssistantMessage([]).usage, totalTokens: 7 },
    };
    const answer = {
      ...makeAssistantMessage([{ type: "text" as const, text: "Confirmed." }]),
      responseId: "second",
    };
    const requests: AgentMessage[][] = [];
    const saved: AgentMessage[] = [];
    const native: AgentMessage[] = [];
    const executed: string[] = [];
    const tools = [makeTool("read", executed)];
    const streamFn: NonNullable<ConstructorParameters<typeof Agent>[0]>["streamFn"] = (
      _model,
      context,
    ) => {
      requests.push(context.messages);
      return requests.length === 1
        ? reply(
            first,
            asyncCall
              ? [
                  { type: "start", partial: { ...first, content: [] } },
                  {
                    type: "toolcall_end",
                    contentIndex: 1,
                    toolCall: call,
                    partial: { ...first, content: first.content.slice(0, 2) },
                  },
                ]
              : [],
          )
        : reply(answer);
    };
    const record = (event: Parameters<Parameters<typeof runAgentLoop>[3]>[0]) => {
      if (event.type === "message_end") {
        native.push(structuredClone(event.message));
        if (event.message.role !== "assistant") {
          saved.push(structuredClone(event.message));
        }
      }
    };
    const complete = (message: Extract<AgentMessage, { role: "assistant" }>) => {
      saved.push(structuredClone(message));
    };
    if (entry === "agent") {
      const agent = new Agent({
        initialState: { model, tools },
        streamFn,
        onResponseCompleted: complete,
      });
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: attempts });
      agent.subscribe(record);
      await agent.prompt("Read.");
      expect(agent.state.messages).toEqual(native);
    } else {
      const result = await runAgentLoop(
        [{ role: "user", content: "Read.", timestamp: 1 }],
        { systemPrompt: "", messages: [], tools },
        {
          model,
          toolRepeatGuard: true,
          toolRepeatRecoveryAttempts: attempts,
          onResponseCompleted: complete,
          convertToLlm,
        },
        record,
        undefined,
        streamFn,
      );
      expect(result).toEqual(native);
    }
    const assistants = saved.filter((row) => row.role === "assistant");
    expect(assistants).toHaveLength(2);
    expect(assistants[0]).toMatchObject({
      responseId: "first",
      content: first.content,
      endTurn: false,
      usage: { totalTokens: 7 },
    });
    expect(assistants[1]).toMatchObject({ responseId: "second", content: answer.content });
    expect(executed).toEqual(["read"]);
    expect(requests).toHaveLength(2);
    const latest = new Map(assistants.map((row) => [row.responseId, row]));
    const retained = saved.filter(
      (row) => row.role !== "assistant" || latest.get(row.responseId) === row,
    );
    let replay: AgentMessage[] = [];
    const reopened = new Agent({
      initialState: { model, messages: retained, tools },
      streamFn: (_model, context) => {
        replay = context.messages;
        return reply(answer);
      },
    });
    await reopened.prompt("Continue.");
    const at = replay.findIndex((row) => row.role === "assistant" && row.responseId === "first");
    expect(replay[at]).toMatchObject({ content: first.content });
    expect(replay[at + 1]).toMatchObject({ role: "toolResult", toolCallId: "lookup" });
    expect(executed).toEqual(["read"]);
  },
);

it("does not resume a settled SDK response after a terminal async tool", async () => {
  let requests = 0;
  const call = { ...makeCall("read", "async-read"), async: true as const };
  const response = {
    ...makeAssistantMessage([call, { type: "text" as const, text: "Finished." }]),
    stopReason: "stop" as const,
    endTurn: true,
    responseId: "complete",
  };
  const saved: AgentMessage[] = [];
  const agent = new Agent({
    onResponseCompleted: (message) => {
      saved.push(structuredClone(message));
    },
    initialState: {
      model,
      tools: [
        {
          ...makeTool("read"),
          execute: async () => ({ content: [], details: {}, terminate: true as const }),
        },
      ],
    },
    streamFn: () => {
      requests++;
      return reply(response);
    },
  });
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
  await agent.prompt("Read.");
  expect(requests).toBe(1);
  expect(saved.filter((row) => row.role === "assistant")).toHaveLength(1);
  expect(saved.at(-1)).toMatchObject({
    role: "assistant",
    content: response.content,
    endTurn: true,
  });
  await expect(agent.continue()).rejects.toMatchObject({
    code: "openclaw_transcript_not_continuable",
  });
  expect(requests).toBe(1);
});

it.each([0, 1])(
  "lets an SDK listener stop a synchronous call before execution (recovery=%i)",
  async (attempts) => {
    const executed: string[] = [];
    const call = makeCall("read", "lookup");
    const agent = new Agent({
      initialState: { model, tools: [makeTool("read", executed)] },
      streamFn: createTurnSequenceStream([[call], [{ type: "text", text: "Unexpected" }]]),
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: attempts });
    const rows: AgentMessage[] = [];
    agent.subscribe((event) => {
      if (event.type === "message_end") {
        rows.push(event.message);
        if (event.message.role === "assistant") {
          agent.abort();
        }
      }
    });
    await agent.prompt("Read.");
    expect(rows[1]).toMatchObject({ role: "assistant", content: [call] });
    expect(executed).toEqual([]);
  },
);

it("continues a paused SDK response once with its own results even when IDs are reused", async () => {
  const executed: string[] = [];
  const requests: Message[][] = [];
  const tools = [makeTool("read", executed), makeTool("search", executed)];
  const draft = { type: "text" as const, text: "Still checking." };
  const saved: AgentMessage[] = [];
  const agent = new Agent({
    initialState: { model, tools },
    onResponseCompleted: (message) => {
      saved.push(structuredClone(message));
    },
    prepareNextTurnWithContext: ({ toolResults }) =>
      toolResults.length ? { stop: true } : undefined,
    streamFn: createTurnSequenceStream(
      [
        [makeCall("read", "same"), draft],
        [makeCall("search", "same"), draft],
        [{ type: "text", text: "Done." }],
      ],
      requests,
    ),
  });
  setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
  agent.subscribe((event) => {
    if (event.type === "message_end" && event.message.role !== "assistant") {
      saved.push(structuredClone(event.message));
    }
  });
  await agent.prompt("Check.");
  expect(requests).toHaveLength(1);
  await agent.continue();
  expect(requests).toHaveLength(2);
  await agent.continue();
  expect(executed).toEqual(["read", "search"]);
  const pairs = [
    { role: "assistant", content: [{ type: "toolCall", name: "read" }, draft] },
    { role: "toolResult", toolName: "read" },
    { role: "assistant", content: [{ type: "toolCall", name: "search" }, draft] },
    { role: "toolResult", toolName: "search" },
  ];
  expect(requests[2]?.slice(1)).toMatchObject(pairs);
  const ordered = convertToLlm(requests[2] ?? []);
  expect(restoreSplitResponses(ordered)).toEqual(ordered);
  const reopened = new Agent({
    initialState: { model, tools, messages: saved },
    streamFn: createTurnSequenceStream([[{ type: "text", text: "Reopened." }]], requests),
  });
  await reopened.prompt("Continue.");
  expect(requests[3]?.slice(1, 5)).toMatchObject(pairs);
  expect(executed).toEqual(["read", "search"]);
});

it("does not combine a failed persistence callback with the next Agent response", async () => {
  const failure = new SqliteTranscriptMutationConflictError("test-response");
  const completed: AgentMessage[] = [];
  const answer = { type: "text" as const, text: "Fresh answer." };
  const agent = new Agent({
    initialState: { model },
    streamFn: createTurnSequenceStream([[{ type: "text", text: "Abandoned." }], [answer]]),
    onResponseCompleted: (message) => {
      completed.push(message);
    },
  });
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      throw failure;
    }
  });
  await expect(agent.prompt("First.")).rejects.toBe(failure);
  unsubscribe();
  await agent.prompt("Second.");
  expect(completed).toMatchObject([{ role: "assistant", content: [answer] }]);
});

it("keeps an unpublished tool prefix out of the response callback on a sink failure", async () => {
  const failure = new Error("Result sink failed");
  const completed: AgentMessage[] = [];
  const call = makeCall("read", "lookup");
  const run = runAgentLoop(
    [{ role: "user", content: "Read.", timestamp: 1 }],
    { systemPrompt: "", messages: [], tools: [makeTool("read")] },
    {
      model,
      convertToLlm,
      toolRepeatRecoveryAttempts: 1,
      onResponseCompleted: (message) => {
        completed.push(message);
      },
    },
    (event) => {
      if (event.type === "message_end" && event.message.role === "toolResult") {
        throw failure;
      }
    },
    undefined,
    createTurnSequenceStream([[call, { type: "text", text: "Draft." }]]),
  );
  await expect(run).rejects.toBe(failure);
  expect(completed).toEqual([]);
});

it.each(
  [false, true].flatMap((streamed) => [false, true].map((terminal) => ({ streamed, terminal }))),
)(
  "reopens a saved tool response (streamed=$streamed, terminal=$terminal)",
  async ({ streamed, terminal }) => {
    const saved: AgentMessage[] = [];
    const executed: string[] = [];
    const tools = [
      {
        ...makeTool("read"),
        execute: async () => {
          executed.push("read");
          return { content: [], details: {}, terminate: terminal };
        },
      },
    ];
    const requests: Message[][] = [];
    const call = { ...makeCall("read", "lookup"), ...(streamed ? { async: true as const } : {}) };
    const response = makeAssistantMessage([call]);
    const agent = new Agent({
      initialState: { model, tools },
      streamFn: (_model, context) => {
        requests.push(context.messages);
        return reply(
          response,
          streamed
            ? [
                { type: "start", partial: { ...response, content: [] } },
                { type: "toolcall_end", toolCall: call, contentIndex: 0, partial: response },
              ]
            : [],
        );
      },
      prepareNextTurnWithContext: terminal ? undefined : () => ({ stop: true }),
      onResponseCompleted: (message) => {
        saved.push(structuredClone(message));
      },
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 0 });
    agent.subscribe((event) => {
      if (event.type === "message_end" && event.message.role !== "assistant") {
        saved.push(structuredClone(event.message));
      }
    });
    await agent.prompt("Read.");
    expect(saved.at(-1)).toMatchObject({
      role: "assistant",
      content: [call],
      stopReason: streamed ? "stop" : "toolUse",
    });
    const reopen = (messages: AgentMessage[]) =>
      new Agent({
        initialState: { model, tools, messages },
        streamFn: createTurnSequenceStream([[{ type: "text", text: "Done." }]], requests),
      });
    await expect(
      reopen(saved.filter((row) => row.role !== "toolResult")).continue(),
    ).rejects.toMatchObject({ code: "openclaw_transcript_not_continuable" });
    const resumed = reopen(saved);
    if (terminal) {
      expect.soft(saved.at(-1)).toMatchObject({ openclawToolTurnEnded: true });
      await expect
        .soft(resumed.continue())
        .rejects.toMatchObject({ code: "openclaw_transcript_not_continuable" });
      expect(requests).toHaveLength(1);
    } else {
      await resumed.continue();
      expect(resumed.state.messages.at(-1)).toMatchObject({ content: [{ text: "Done." }] });
      expect(requests).toHaveLength(2);
      expect(requests[1]?.slice(1)).toMatchObject([
        { role: "assistant", content: [call] },
        { role: "toolResult", toolCallId: call.id },
      ]);
    }
    expect(executed).toEqual(["read"]);
  },
);

it("restores only a matching legacy async round for an explicit SDK replay", () => {
  const call = { ...makeCall("read", "early"), async: true as const };
  const prefix = { ...makeAssistantMessage([call]), turnId: "legacy" };
  const result = {
    role: "toolResult" as const,
    toolCallId: call.id,
    toolName: call.name,
    content: [],
    isError: false,
    timestamp: 2,
  };
  const tail = {
    ...makeAssistantMessage([{ type: "text", text: "Found." }]),
    turnId: prefix.turnId,
  };
  const saved = [prefix, result, tail];
  const original = structuredClone(saved);
  const restored = restoreSplitResponses(saved);
  expect(restored).toEqual([{ ...tail, content: [call, ...tail.content] }, result]);
  expect(saved).toEqual(original);
  expect(restoreSplitResponses(restored)).toEqual(restored);
  for (const separate of [
    [prefix, tail],
    [prefix, { ...result, toolCallId: "other" }, tail],
    [prefix, result, { ...tail, turnId: "other" }],
    [{ ...prefix, content: [makeCall("read", call.id)] }, result, tail],
  ]) {
    expect(restoreSplitResponses(separate)).toEqual(separate);
  }
});

it.each([0, 1])(
  "keeps the repeat stop on the lifecycle stream only (recovery=%i)",
  async (attempts) => {
    const completed: AgentMessage[] = [];
    const requests: Message[][] = [];
    const executed: string[] = [];
    const notices: string[] = [];
    const agent = new Agent({
      initialState: { model, tools: [makeTool("read", executed)] },
      streamFn: createTurnSequenceStream(
        Array.from({ length: 20 + attempts }, (_, i) => [makeCall("read", String(i))]),
        requests,
      ),
      onResponseCompleted: (message) => {
        completed.push(message);
      },
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: attempts });
    agent.subscribe((event) => {
      if (
        (event.type === "message_end" || event.type === "turn_end") &&
        event.message.role === "assistant" &&
        event.message.errorCode === "tool_repeat_limit"
      ) {
        notices.push(event.type);
      }
    });
    await agent.prompt("Read.");
    expect(notices).toEqual(["message_end", "turn_end"]);
    expect(requests).toHaveLength(20 + attempts);
    expect(executed).toHaveLength(19);
    expect(completed).toHaveLength(requests.length);
    expect(completed).not.toContainEqual(
      expect.objectContaining({ errorCode: "tool_repeat_limit" }),
    );
  },
);
