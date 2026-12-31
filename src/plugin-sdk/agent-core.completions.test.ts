import { expect, it } from "vitest";
import {
  captureAgent,
  makeAssistantMessage,
  makeCall,
  makeTool,
  reply,
} from "../../packages/agent-core/src/agent-loop.test-support.js";
import { setInternalToolRepeatPolicy } from "../../packages/agent-core/src/internal-hooks.js";
import { Agent, runAgentLoop, convertToLlm, type AgentMessage } from "./agent-core.js";

it.each(
  ["agent", "loop"].flatMap((entry) =>
    [false, true].flatMap((asyncCall) =>
      [0, 1].map((attempts) => ({ entry, asyncCall, attempts })),
    ),
  ),
)(
  "saves one complete SDK response (entry=$entry, async=$asyncCall, recovery=$attempts)",
  async ({ entry, asyncCall, attempts }) => {
    const model = captureAgent([]).agent.state.model;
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
        saved.push(structuredClone(event.message));
      }
    };
    if (entry === "agent") {
      const agent = new Agent({ initialState: { model, tools }, streamFn });
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: attempts });
      agent.subscribe(record);
      await agent.prompt("Read.");
      expect(agent.state.messages.filter((row) => row.role === "assistant")).toHaveLength(2);
    } else {
      const result = await runAgentLoop(
        [{ role: "user", content: "Read.", timestamp: 1 }],
        { systemPrompt: "", messages: [], tools },
        {
          model,
          toolRepeatGuard: true,
          toolRepeatRecoveryAttempts: attempts,
          convertToLlm,
        },
        record,
        undefined,
        streamFn,
      );
      expect(result.filter((row) => row.role === "assistant")).toHaveLength(2);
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
    const reopened = new Agent({
      initialState: { model, messages: saved, tools },
      streamFn: (_model, context) => {
        const assistant = context.messages.find(
          (row) => row.role === "assistant" && row.responseId === "first",
        );
        expect(assistant).toMatchObject({ content: first.content });
        const at = context.messages.indexOf(assistant!);
        expect(context.messages[at + 1]).toMatchObject({
          role: "toolResult",
          toolCallId: "lookup",
        });
        return reply(answer);
      },
    });
    await reopened.prompt("Continue.");
    expect(executed).toEqual(["read"]);
  },
);

it("does not resume a settled SDK response after a terminal async tool", async () => {
  const model = captureAgent([]).agent.state.model;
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
  agent.subscribe((event) => {
    if (event.type === "message_end") {
      saved.push(structuredClone(event.message));
    }
  });
  await agent.prompt("Read.");
  expect(requests).toBe(1);
  expect(saved.filter((row) => row.role === "assistant")).toHaveLength(1);
  expect(agent.state.messages.at(-1)).toMatchObject({
    role: "assistant",
    content: response.content,
    endTurn: true,
  });
  await expect(agent.continue()).rejects.toMatchObject({
    code: "openclaw_transcript_not_continuable",
  });
  expect(requests).toBe(1);
});
