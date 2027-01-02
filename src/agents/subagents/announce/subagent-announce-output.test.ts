import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { textAssistant } from "../../test-helpers/sparse-transcript.test-support.js";
import {
  readSubagentOutput,
  captureSubagentCompletionReply,
  readLatestSubagentOutputWithRetry,
} from "./subagent-announce-output.js";
import { outputTesting as testing } from "./subagent-announce-overrides.test-support.js";
import * as announceRuntime from "./subagent-announce.runtime.js";

describe("captureSubagentCompletionReply", () => {
  const sessionKey = "agent:main:subagent:child";
  const sessionTarget = {
    agentId: "main",
    sessionKey,
    sessionId: "child",
    storePath: "/tmp/sessions-main.json",
  };
  const readMessages = vi.fn(async (): Promise<unknown[]> => []);
  const readHistory = vi.fn(() => {
    throw new Error("Unexpected Gateway history read");
  });
  const capture = (waitForReply?: boolean) =>
    captureSubagentCompletionReply(sessionKey, { sessionTarget, waitForReply });

  beforeEach(() => {
    vi.useFakeTimers();
    readMessages.mockReset().mockResolvedValue([]);
    readHistory.mockClear();
    testing.setDepsForTest({
      readSessionMessagesAsync: readMessages,
      callGateway: async () => readHistory(),
    });
  });
  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    testing.setDepsForTest();
    vi.useRealTimers();
  });

  it("returns immediate assistant output without polling", async () => {
    readMessages.mockResolvedValue([textAssistant("Immediate completion")]);
    await expect(capture()).resolves.toBe("Immediate completion");
    expect(readMessages).toHaveBeenCalledOnce();
  });

  it("captures the final assistant reply at the deadline", async () => {
    const startedAt = performance.now();
    readMessages.mockImplementation(async () =>
      performance.now() - startedAt >= 50 ? [textAssistant("Requester-visible final result")] : [],
    );
    const pending = capture();
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBe("Requester-visible final result");
    expect(performance.now() - startedAt).toBe(50);
  });

  it("charges slow output reads against the bounded retry deadline", async () => {
    const startedAt = performance.now();
    readMessages.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 30);
      });
      return [];
    });
    const pending = capture();
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();
    expect(readMessages).toHaveBeenCalledTimes(3);
    expect(performance.now() - startedAt).toBe(98);
  });

  it("does not poll when waiting is disabled", async () => {
    await expect(capture(false)).resolves.toBeUndefined();
    expect(readMessages).toHaveBeenCalledOnce();
  });

  it("does not read output with an exhausted retry budget", async () => {
    await expect(
      readLatestSubagentOutputWithRetry({ sessionKey, maxWaitMs: 0 }),
    ).resolves.toBeUndefined();
    expect(readHistory).not.toHaveBeenCalled();
  });
});

const childKey = "agent:main:subagent:child";
afterEach(() => testing.setDepsForTest());
type OutputDeps = NonNullable<Parameters<typeof testing.setDepsForTest>[0]>;

function installOutputDeps(params: {
  messages: Array<unknown>;
  transcriptMessages?: Array<unknown>;
}) {
  const callGateway = vi.fn(async () => ({ messages: params.messages }));
  const readSessionMessagesAsync = vi.fn(async () => params.transcriptMessages ?? []);
  testing.setDepsForTest({
    callGateway: callGateway as unknown as OutputDeps["callGateway"],
    readSessionMessagesAsync:
      readSessionMessagesAsync as unknown as OutputDeps["readSessionMessagesAsync"],
  });
  return { callGateway, readSessionMessagesAsync };
}

async function expectOutput(
  messages: unknown[],
  expected?: string,
  outcome?: Parameters<typeof readSubagentOutput>[1],
) {
  installOutputDeps({ messages });
  await expect(readSubagentOutput(childKey, outcome)).resolves.toBe(expected);
}

function sessionsYieldTurn(message = "Waiting for subagent completion.") {
  return [
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "text", text: message },
        { type: "toolCall", id: "call-yield", name: "sessions_yield", arguments: { message } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "call-yield",
      toolName: "sessions_yield",
      content: [{ type: "text", text: JSON.stringify({ status: "yielded", message }, null, 2) }],
      details: { status: "yielded", message },
    },
  ];
}

describe("readSubagentOutput", () => {
  it("summarizes each collector page before asking for the next one", async () => {
    const sessionTarget = {
      agentId: "main",
      sessionKey: "agent:main:subagent:collector",
      sessionId: "collector",
      storePath: "sessions.json",
    };
    const deps = installOutputDeps({ messages: [textAssistant("wrong source")] });
    const readContent = vi.fn(() => "captured at the boundary");
    const pages = vi.spyOn(announceRuntime, "readCollectorTranscriptPages");
    onTestFinished(() => pages.mockRestore());
    pages.mockImplementation(async function* () {
      yield {
        messages: [
          {
            role: "assistant",
            timestamp: 99,
            __openclaw: { recordTimestampMs: 100 },
            get content() {
              return readContent();
            },
            toolCalls: [{ name: "sessions_yield" }],
          },
        ],
      };
      expect(readContent).toHaveBeenCalled();
      yield {
        messages: [
          { role: "tool", timestamp: 200, details: { status: "yielded" } },
          { role: "user", timestamp: 201 },
          {
            ...textAssistant("different turn"),
            timestamp: 150,
            __openclaw: { recordTimestampMs: 99 },
          },
          textAssistant("undated"),
        ],
      };
    });
    const options = { sessionTarget, completedCollectorTurn: { startedAt: 100, endedAt: 200 } };
    await expect(readSubagentOutput(sessionTarget.sessionKey, undefined, options)).resolves.toBe(
      "captured at the boundary",
    );
    expect(pages).toHaveBeenCalledWith(sessionTarget);
    expect(deps.callGateway).not.toHaveBeenCalled();
    expect(deps.readSessionMessagesAsync).not.toHaveBeenCalled();

    pages.mockImplementation(async function* () {
      yield { messages: [{ role: "assistant", timestamp: 100, toolCalls: [{ name: "read" }] }] };
      yield { messages: [{ role: "assistant", timestamp: 200, toolCalls: [{ name: "exec" }] }] };
    });
    await expect(
      readSubagentOutput(sessionTarget.sessionKey, { status: "timeout" }, options),
    ).resolves.toBe("2 tool call(s) made without visible output.");
  });

  it("refuses unowned raw history and sends the recorded owner for scoped reads", async () => {
    const deps = installOutputDeps({ messages: [textAssistant("owned answer")] });
    await expect(readSubagentOutput("global")).resolves.toBeUndefined();
    expect(deps.callGateway).not.toHaveBeenCalled();
    await expect(readSubagentOutput("global", undefined, { childAgentId: "worker" })).resolves.toBe(
      "owned answer",
    );
    expect(deps.callGateway).toHaveBeenCalledWith({
      method: "chat.history",
      params: { sessionKey: "global", limit: 100, agentId: "worker" },
    });
    await expect(readSubagentOutput("agent:worker:subagent:owned")).resolves.toBe("owned answer");
    expect(deps.callGateway).toHaveBeenLastCalledWith({
      method: "chat.history",
      params: { sessionKey: "agent:worker:subagent:owned", limit: 100, agentId: "worker" },
    });
  });

  it("does not expose a top-level camelCase tool call yield turn as completion output", async () => {
    const assistant = {
      role: "assistant",
      content: "Waiting for child completion.",
      toolCalls: [{ name: "sessions_yield" }],
    };
    await expectOutput([assistant, { role: "tool", content: '{"status":"yielded"}' }], undefined, {
      status: "timeout",
    });
  });

  it("summarizes top-level tool_calls after a timeout", () =>
    expectOutput(
      [{ role: "assistant", tool_calls: [{ name: "read" }, { name: "exec" }] }],
      "2 tool call(s) made without visible output.",
      { status: "timeout" },
    ));

  it("returns final assistant output that arrives after a sessions_yield wait turn", () =>
    expectOutput(
      [
        ...sessionsYieldTurn(),
        {
          role: "system",
          content: [{ type: "text", text: "Compaction" }],
          __openclaw: { kind: "compaction" },
        },
        { ...textAssistant("Created /tmp/final-deck.pptx"), stopReason: "stop" },
      ],
      "Created /tmp/final-deck.pptx",
    ));

  it.each<[string, unknown[]]>([
    [
      "trailing tool-call progress",
      [
        textAssistant("Earlier progress is not the final answer."),
        {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "text", text: "Mapped the code path." },
            { type: "toolCall", id: "call-read", name: "read", arguments: {} },
          ],
        },
        {
          role: "toolResult",
          content: "tool result should not become the child result",
        },
      ],
    ],
    [
      "projected inter-session input",
      [
        textAssistant("Completed the old task."),
        {
          ...textAssistant("Start the next task."),
          provenance: { kind: "inter_session", sourceSessionKey: "agent:main:main" },
        },
      ],
    ],
    [
      "tool output before an empty assistant turn",
      [
        { role: "toolResult", content: "tool output only" },
        { role: "assistant", stopReason: "stop", content: [] },
      ],
    ],
  ])("does not expose %s as a completion", (_name, messages) => expectOutput(messages));

  it("reads recovered output from the private SQLite transcript before gateway history", async () => {
    const deps = installOutputDeps({
      messages: [textAssistant("stale visible output")],
      transcriptMessages: [{ ...textAssistant("fresh recovered output"), stopReason: "stop" }],
    });
    const sessionTarget = {
      agentId: "main",
      sessionId: "child-session",
      sessionKey: "agent:main:subagent:child",
      storePath: "/tmp/openclaw/agents/main/sessions/sessions.json",
    };
    await expect(
      readSubagentOutput(sessionTarget.sessionKey, undefined, { sessionTarget }),
    ).resolves.toBe("fresh recovered output");
    expect(deps.readSessionMessagesAsync).toHaveBeenCalledWith(sessionTarget, {
      mode: "recent",
      maxMessages: 100,
      maxBytes: 1024 * 1024,
    });
    expect(deps.callGateway).not.toHaveBeenCalled();
  });
});
