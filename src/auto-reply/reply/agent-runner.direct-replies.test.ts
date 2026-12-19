import path from "node:path";
import { expect, it, vi } from "vitest";
import { buildPreparedCliRunContext } from "../../agents/cli-runner.test-helpers.js";
import { buildCliRunResult } from "../../agents/cli-runner/cli-run-settlement.js";
import { createCliToolTracking } from "../../agents/cli-runner/execute-tool-tracking.js";
import { prepareCliRunTerminalReply } from "../../agents/cli-runner/terminal-reply.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import {
  expectComplete,
  resolveSourceSendTurn,
} from "../../agents/embedded-agent-runner/run/terminal-resolution.test-support.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { ReplyPayload } from "../reply-payload.js";
import {
  rootDir,
  runCliAgentMock,
  runEmbeddedAgentMock,
  setupAgentRunnerTestHooks,
} from "./agent-runner.misc.runreplyagent.test-support.js";
import { createBaseRun } from "./agent-runner.runreplyagent.test-support.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";

await vi.hoisted(async () => {
  await import("./agent-runner.misc.runreplyagent.test-support.js");
});

setupAgentRunnerTestHooks();

async function runEmptyDirectReply({
  payloads = [],
  error,
  agentEvents = [],
  config = {},
  runResult,
  cliRunResult,
  runState = {},
  ...opts
}: {
  payloads?: ReplyPayload[];
  error?: { kind: "tool_result_mismatch"; message: string };
  agentEvents?: Parameters<NonNullable<RunEmbeddedAgentInternalParams["onAgentEvent"]>>[0][];
  config?: OpenClawConfig;
  /** A result produced by the real embedded runner, returned as is. */
  runResult?: EmbeddedAgentRunResult;
  /** A result produced by the real CLI settlement; runs the turn on a CLI backend. */
  cliRunResult?: EmbeddedAgentRunResult;
  runState?: ReplyOperationRunState;
  onBlockReply?: (payload: unknown) => Promise<void> | void;
  onAgentRunTerminalOutcome?: (outcome: "completed" | "failed" | "aborted") => void;
}) {
  const sessionEntry = { sessionId: "session", updatedAt: Date.now(), totalTokens: 50_000 };
  // Run on the model that produced the supplied result so no fallback notice is added.
  const agentMeta = (runResult ?? cliRunResult)?.meta.agentMeta;
  if (cliRunResult) {
    runCliAgentMock.mockResolvedValueOnce(cliRunResult);
  }
  runEmbeddedAgentMock.mockImplementationOnce(async (params: RunEmbeddedAgentInternalParams) => {
    for (const event of agentEvents) {
      await params.onAgentEvent?.(event);
    }
    return (
      runResult ?? {
        payloads,
        meta: {
          agentMeta: { provider: "anthropic", model: "claude" },
          finalAssistantVisibleText: "",
          ...(error ? { error } : {}),
        },
      }
    );
  });

  return createBaseRun({
    run: {
      agentId: "main",
      agentDir: path.join(rootDir, "agent"),
      config,
      reasoningLevel: "on",
      ...(agentMeta ? { provider: agentMeta.provider, model: agentMeta.model } : {}),
    },
    reply: {
      opts: { ...opts, [REPLY_OPERATION_RUN_STATE]: runState },
      sessionEntry,
      sessionStore: { main: sessionEntry },
      sessionKey: "main",
      ...(agentMeta ? { defaultModel: `${agentMeta.provider}/${agentMeta.model}` } : {}),
    },
  }).run();
}

/**
 * The CLI result for a turn whose only source send was "Working on it." with final=false.
 * The resuming already_pending yield that follows interrupts the CLI turn with empty output.
 */
function cliProgressOnlyResult() {
  const context = buildPreparedCliRunContext({ provider: "claude-cli" });
  Object.assign(context.params, {
    messageChannel: "whatsapp",
    messageProvider: "whatsapp",
    currentChannelId: "group:123",
    sourceReplyDeliveryMode: "automatic",
    terminalReplyExpectation: "required",
  });
  const tracking = createCliToolTracking(context);
  const name = "mcp__openclaw__message";
  tracking.handleCliToolUseStart({
    toolCallId: "send-1",
    name,
    kind: "mcp_tool_use",
    args: {
      action: "send",
      channel: "whatsapp",
      target: "group:123",
      message: "Working on it.",
      final: false,
    },
  });
  tracking.handleCliToolResult({
    toolCallId: "send-1",
    name,
    isError: false,
    result: {
      details: {
        deliveryStatus: "sent",
        sourceReply: { text: "Working on it." },
        messageDelivery: {
          status: "settled",
          partialDelivery: false,
          createdThreadIds: [],
          sourceReplyDelivered: true,
        },
      },
    },
  });
  const output = tracking.withExecutionEvidence({ text: "" });
  expect(output.messagingToolSentTargets).toEqual([
    expect.objectContaining({ to: "group:123", sourceReplyFinal: false }),
  ]);
  return buildCliRunResult({
    context,
    output,
    preparedReply: prepareCliRunTerminalReply(context, output),
    usedHistoryPrompt: false,
    userTurnHandled: true,
    sessionBindingDisabled: true,
    preparedContextAgentMeta: {},
  });
}

it.each<ReplyPayload | undefined>([
  undefined,
  { text: "[[reply_to_current]]" },
  { text: "internal reasoning", isReasoning: true },
  { text: "internal commentary", isCommentary: true },
])("prepares a missing-answer fallback for non-visible output %j", async (payload) => {
  const onBlockReply = vi.fn();
  const onAgentRunTerminalOutcome = vi.fn();
  const result = await runEmptyDirectReply({
    payloads: payload ? [payload] : [],
    onBlockReply,
    onAgentRunTerminalOutcome,
    config: { channels: { whatsapp: { replyToMode: "first" } } },
  });
  expect(result).toMatchObject({
    isError: true,
    replyToId: "msg",
    text: "No answer was returned. Ask again if you still need one.",
  });
  expect(onBlockReply).not.toHaveBeenCalled();
  expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith("failed");
});

it.each(["The release is 8f3c2a1 on pre-prod; details follow.", "Working on it."])(
  "leaves the reply pending on the armed child wake after a non-final send (%s)",
  async (text) => {
    const onAgentRunTerminalOutcome = vi.fn();
    const runState: ReplyOperationRunState = {};
    const resolved = await resolveSourceSendTurn(text);
    expectComplete(resolved);
    const result = await runEmptyDirectReply({
      runResult: resolved.result,
      runState,
      onAgentRunTerminalOutcome,
    });
    expect(result).toBeUndefined();
    expect(runState.replyCompletion?.outcome).toBe("pending");
    expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith("completed");
  },
);

it.each([
  ["no armed wake ended the turn", { wakeArmed: false }, "No answer was returned."],
  [
    "a failure ended the turn",
    { failure: new Error("session store write failed") },
    "couldn't finish this request",
  ],
] as const)("keeps the notice after a non-final send when %s", async (_case, turn, notice) => {
  const onAgentRunTerminalOutcome = vi.fn();
  const resolved = await resolveSourceSendTurn("Working on it.", turn);
  expectComplete(resolved);
  const result = await runEmptyDirectReply({
    runResult: resolved.result,
    onAgentRunTerminalOutcome,
  });
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining(notice) });
  expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith("failed");
});

it("keeps the CLI notice after a progress-only send", async () => {
  const onAgentRunTerminalOutcome = vi.fn();
  const runState: ReplyOperationRunState = {};
  const result = await runEmptyDirectReply({
    cliRunResult: cliProgressOnlyResult(),
    runState,
    onAgentRunTerminalOutcome,
  });
  expect(runCliAgentMock).toHaveBeenCalledOnce();
  expect(result).toMatchObject({
    isError: true,
    text: "No answer was returned. Ask again if you still need one.",
  });
  expect(runState.replyCompletion?.outcome).toBe("missing");
  expect(onAgentRunTerminalOutcome).toHaveBeenCalledExactlyOnceWith("failed");
});

it.each([
  { summaryRefused: undefined, text: "/new or a larger model" },
  { summaryRefused: true, text: "Context trimmed because the summarizer refused" },
  {
    summaryRefused: undefined,
    historyDropped: true,
    text: "Older conversation history was not in view",
  },
])(
  "returns degraded warnings without a dispatcher (refused=$summaryRefused)",
  async ({ summaryRefused, historyDropped, text }) => {
    const result = await runEmptyDirectReply({
      payloads: [{ text: "continued answer" }],
      agentEvents: [
        { stream: "compaction", data: { phase: "start" } },
        {
          stream: "compaction",
          data: {
            phase: "end",
            completed: true,
            qualityDegraded: true,
            summaryRefused,
            historyDropped,
          },
        },
      ],
    });
    expect(result).toEqual([
      expect.objectContaining({
        text: expect.stringContaining(text),
        isCompactionNotice: true,
      }),
      expect.objectContaining({ text: "continued answer" }),
    ]);
  },
);

it("surfaces terminal direct failures after runtime compaction progress", async () => {
  const onBlockReply = vi.fn();
  const result = await runEmptyDirectReply({
    error: { kind: "tool_result_mismatch", message: "terminal failure after notice" },
    agentEvents: [
      { stream: "compaction", data: { phase: "start" } },
      { stream: "compaction", data: { phase: "end", completed: true } },
    ],
    config: { agents: { defaults: { compaction: { notifyUser: true } } } },
    onBlockReply,
  });

  expect(onBlockReply).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({ isError: true });
});

it("surfaces empty direct replies when runtime compaction notice delivery fails", async () => {
  const result = await runEmptyDirectReply({
    agentEvents: [{ stream: "compaction", data: { phase: "start" } }],
    config: { agents: { defaults: { compaction: { notifyUser: true } } } },
    onBlockReply: vi.fn().mockRejectedValue(new Error("delivery failed")),
  });

  expect(result).toMatchObject({
    isError: true,
    text: "No answer was returned. Ask again if you still need one.",
  });
});
