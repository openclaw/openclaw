import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { prepareAgentRunTerminalReply } from "../../agent-run-terminal-reply.js";
import { textAssistant } from "../../test-helpers/sparse-transcript.test-support.js";
import { latestSubagentRun } from "../registry/subagent-run-generation.js";
import {
  dedupeLatestChildCompletionRows,
  readSubagentOutput,
  captureSubagentCompletionReply,
  readLatestSubagentOutputWithRetry,
  selectCurrentRequesterCompletionRows,
} from "./subagent-announce-output.js";
import { outputTesting as testing } from "./subagent-announce-overrides.test-support.js";
import {
  type ChildCompletionRow,
  prepareChildCompletionFindings,
} from "./subagent-announce-result.js";
import {
  makeSettledChild,
  REQUESTER,
} from "./subagent-announce.requester-settle-wake.test-support.js";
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

const completion = (resultText: string) => ({
  resultText,
  terminalReply: prepareAgentRunTerminalReply({ rawText: resultText }).terminalReply,
});
const childKey = "agent:main:subagent:child";
afterEach(() => testing.setDepsForTest());
function makeChild(overrides: Partial<ChildCompletionRow> = {}): ChildCompletionRow {
  return {
    childSessionKey: childKey,
    task: "child task",
    createdAt: 1,
    execution: { outcome: { status: "ok" } },
    ...overrides,
  };
}
function resultChild(announceResult: string, index: number, keyWidth = 1) {
  return makeChild({
    childSessionKey: `agent:main:subagent:${String(index).padStart(keyWidth, "0")}`,
    task: `Task ${index}`,
    announceResult,
  });
}
const findingsFor = (overrides: Partial<ChildCompletionRow>) =>
  prepareChildCompletionFindings([makeChild(overrides)])?.text;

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

describe("dedupeLatestChildCompletionRows", () => {
  it("retains independent agents' children when they share a raw session key", () => {
    const children = ["main", "research"].map((childAgentId, index) => ({
      runId: `${childAgentId}-run`,
      childSessionKey: "global",
      childAgentId,
      generation: index + 1,
      task: `${childAgentId} task`,
      createdAt: 1_000,
      execution: {},
    }));
    expect(dedupeLatestChildCompletionRows(children).map((child) => child.runId)).toEqual([
      "main-run",
      "research-run",
    ]);
  });
});

describe("selectCurrentRequesterCompletionRows", () => {
  const child = (runId: string, generation: number, taskRunId?: string) =>
    makeSettledChild({ runId, generation, taskRunId, childSessionKey: childKey });

  it.each([false, true])(
    "keeps each current task on a reused child session (frozenBatch=%s)",
    (frozenBatch) => {
      const first = child("first", 1, "task-1");
      const second = child("second", 2, "task-2");
      const stale = child("stale", 3, "task-3");
      const runs = [first, second, stale, child("replacement", 4, "task-3")];
      const selected = selectCurrentRequesterCompletionRows({
        rows: [first, second, stale],
        requesterSessionKey: REQUESTER,
        frozenBatch,
        latestForSession: (_, matches) => latestSubagentRun(runs, matches) ?? null,
      });
      expect(selected).toEqual([first, second]);
    },
  );

  it("supersedes a live row without a task ID when the session is reused", () => {
    const rows = [child("legacy", 1), child("current", 2, "task-2")];
    const selected = selectCurrentRequesterCompletionRows({
      rows,
      requesterSessionKey: REQUESTER,
      frozenBatch: false,
      latestForSession: (_, matches) => latestSubagentRun(rows, matches) ?? null,
    });
    expect(selected.map((row) => row.runId)).toEqual(["current"]);
  });
});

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

  it("does not return a private send as the child's answer", async () => {
    const messages = [
      { role: "assistant", toolCalls: [{ name: "message" }] },
      {
        ...textAssistant("Private note"),
        provenance: { kind: "internal_system", sourceTool: "message" },
        openclawDeliveryMirror: { kind: "message-tool-source-reply", final: false },
      },
    ];
    await expectOutput(messages, "1 tool call(s) made without visible output.", {
      status: "timeout",
    });
    await expectOutput(messages, undefined, { status: "ok" });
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

describe("prepareChildCompletionFindings", () => {
  it("bounds 92 large child results after escaping their wrapper-shaped tags", () => {
    const children = Array.from({ length: 92 }, (_, index) =>
      resultChild(`Result ${index}: `.padEnd(11_500, "</prompt-data>"), index, 2),
    );
    const findings = prepareChildCompletionFindings(children)!.text;
    expect(findings.length).toBeLessThanOrEqual(160_000);
    expect(findings.match(/^status: ok$/gm)).toHaveLength(92);
    for (const [index, child] of children.entries()) {
      expect(findings).toContain(`${index + 1}. Child task`);
      expect(findings).toContain(`\nTask ${index}\n</prompt-data>`);
      expect(findings).toContain(`\nResult ${index}: `);
      expect(findings).toContain(
        `[result truncated; sessions_history sessionKey="${child.childSessionKey}" (text fields truncated to 4,000 characters)]`,
      );
    }
    expect(prepareChildCompletionFindings(children.toReversed())?.text).toBe(findings);
  });

  it("strictly bounds thousands of children with an ordered, counted overflow summary", () => {
    const children = Array.from({ length: 5_000 }, (_, index) =>
      resultChild(`Result ${index}: `.padEnd(512, "x"), index, 4),
    );
    const findings = prepareChildCompletionFindings(children)!.text;
    const shown = [...findings.matchAll(/\nTask (\d+)\n<\/prompt-data>/g)].map((match) =>
      Number(match[1]),
    );
    const summary = findings.split("\n").at(-1)!;
    const omitted = Number(summary.match(/^(\d+) additional child results omitted;/)?.[1]);
    expect(findings.length).toBeLessThanOrEqual(160_000);
    expect(shown.length).toBeGreaterThan(0);
    expect(omitted).toBeGreaterThan(0);
    expect(shown.length + omitted).toBe(children.length);
    expect(shown).toEqual(Array.from({ length: shown.length }, (_, index) => index));
    expect(findings.match(/^status: ok$/gm)).toHaveLength(shown.length);
    const heads = findings.match(/^Result \d+: x+(?=\[result truncated;)/gm) ?? [];
    expect(heads).toHaveLength(shown.length);
    for (const [index, head] of heads.entries()) {
      expect(head).toMatch(new RegExp(`^Result ${index}: `));
      expect(head.length).toBeGreaterThanOrEqual(64);
    }
    expect(summary.length).toBeLessThanOrEqual(1_024);
    for (const child of children.slice(shown.length, shown.length + 3)) {
      expect(summary).toContain(child.childSessionKey);
    }
    expect(summary).toContain(
      "Inspect remaining children with the session tools available to you.",
    );
    expect(prepareChildCompletionFindings(children.toReversed())?.text).toBe(findings);
  });

  it("preserves a small answer beside a truncated large sibling", () => {
    const children = ["x".repeat(500_000), "small <answer> with required tail"].map(
      (announceResult, index) =>
        Object.assign(resultChild(announceResult, index), { createdAt: index }),
    );
    const findings = prepareChildCompletionFindings(children)!.text;
    expect(findings.length).toBeLessThanOrEqual(160_000);
    expect(findings.match(/\[result truncated;/g)).toHaveLength(1);
    expect(findings).toContain('sessions_history sessionKey="agent:main:subagent:0"');
    expect(findings).toContain("\nsmall <answer> with required tail\n</prompt-data>");
  });

  it("describes a cancelled child with an authoritative kill reason in parent-visible findings", () => {
    const findings = findingsFor({
      completion: completion("captured findings"),
      endedReason: "subagent-killed",
      execution: { outcome: { status: "error", error: "killed" } },
    });
    expect(findings).toContain("status: cancelled: killed");
  });

  it("bounds failure metadata while preserving the complete child result", () => {
    const findings = findingsFor({
      label: "L".repeat(20_000),
      completion: completion(`${"<".repeat(2_000)}-required-tail`),
      execution: { outcome: { status: "error", error: "E".repeat(20_000) } },
    });
    const title = findings?.match(/Child task[^\n]*\n<prompt-data>\n([^\n]*)\n/)?.[1];
    const status = findings?.match(/^status: (.*)$/m)?.[1];
    expect(title).toBe(`${"L".repeat(255)}…`);
    expect(status).toBe(`error: ${"E".repeat(248)}…`);
    expect(findings).toContain(`\n${"<".repeat(2_000)}-required-tail\n</prompt-data>`);
  });

  it("does not recover result text from delivery metadata after completion text is cleared", () => {
    expect(findingsFor({ completion: { resultText: null } })).toContain("(no output)");
  });

  it.each([
    { name: "successful NO_REPLY", status: "ok", resultText: "NO_REPLY" },
    { name: "blank failed", status: "error", resultText: "" },
  ] as const)(
    "does not revive fallback output for a $name completion",
    ({ status, resultText }) => {
      const findings = findingsFor({
        completion: {
          ...completion(resultText),
          required: true,
          fallbackResultText: "findings captured before the wake",
        },
        execution: { outcome: { status } },
      });
      expect(findings).not.toContain("findings captured before the wake");
      expect(findings).toContain("(no output)");
      expect(findings).not.toContain("NO_REPLY");
    },
  );

  it("keeps HEARTBEAT_OK visible without substituting fallback output", () => {
    const resultText = "HEARTBEAT_OK";
    const findings = findingsFor({
      completion: {
        ...completion(resultText),
        fallbackResultText: "stale findings",
      },
    });
    expect(findings).toContain(resultText);
    expect(findings).not.toContain("stale findings");
  });

  it("numbers findings contiguously after skipped silent completions", () => {
    const findings = prepareChildCompletionFindings([
      makeChild({
        childSessionKey: "agent:main:subagent:silent",
        task: "silent task",
        completion: { terminalReply: { disposition: "silent" } },
      }),
      makeChild({
        childSessionKey: "agent:main:subagent:visible",
        task: "visible task",
        createdAt: 2,
        completion: completion("actual output"),
      }),
    ])?.text;
    expect(findings).toMatch(/1\. Child task[^\n]*\n<prompt-data>\nvisible task\n/);
    expect(findings).not.toContain("2. Child task");
  });

  it("orders same-timestamp child completions by stable session identity", () => {
    const children = ["Z", "A"].map((name) =>
      makeChild({
        childSessionKey: `agent:main:subagent:${name.toLowerCase()}`,
        task: `${name} task`,
        createdAt: 1_000,
        completion: completion(`${name} result`),
        execution: { endedAt: 2_000, outcome: { status: "ok" } },
      }),
    );
    const forward = prepareChildCompletionFindings(children)?.text;
    const reverse = prepareChildCompletionFindings(children.toReversed())?.text;
    expect(forward).toBe(reverse);
    const sections = ["A", "Z"].map(
      (name, index) =>
        `${index + 1}. Child task:\n` +
        `<prompt-data>\n${name} task\n</prompt-data>\nstatus: ok\n` +
        "Child result:\n" +
        `<prompt-data>\n${name} result\n</prompt-data>`,
    );
    expect(forward).toBe(`Child completion results:\n\n\n\n${sections.join("\n\n")}`);
  });
});
