import { Script } from "node:vm";
import { extractToolPayload as extractQaToolPayload } from "openclaw/plugin-sdk/tool-payload";
import { describe, expect, it } from "vitest";
import { nestedToolHistoryFixture } from "../test/nested-tool-activity-fixture.js";
import { createQaBusState } from "./bus-state.js";
import type { QaNativeSubagentRun } from "./execution-identity-storage-inspection.js";
import { resolveQaLiveTurnTimeoutMs } from "./live-timeout.js";
import { readQaScenarioById } from "./scenario-catalog.js";
import { requireFlowScenario } from "./scenario-catalog.test-utils.js";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";

const completionParentSessionKey = "agent:qa:qa-channel:direct:alice";
const completionChildSessionKey = "agent:qa:subagent:completion-child";
const completionAttemptStartedAt = 1_000;
const completionChildEndedAt = completionAttemptStartedAt + 10;
const completionParentTranscriptCursor = 7;
const completionProofMarker = "ISSUE109025_COMPLETION_EXEC_OK:fixture-marker";
const completionSpawnToolCallId = "completion-spawn";
const completionYieldToolCallId = "completion-yield";
const completionExecToolCallId = "completion-exec";

type CompletionSuccessfulToolEvent = {
  name: string;
  timestamp: number;
  toolCallId: string;
};

type CompletionRunFixture = Omit<QaNativeSubagentRun, "childSessionKey"> & {
  childSessionKey?: string;
};

type CompletionParentReplyFixture = {
  includeExecToolCall?: boolean;
  mirror?: "delivery" | "delivery-marker" | "gateway-injected" | "message-tool";
  phase?: "commentary" | "final_answer";
  providerIdentity?: boolean;
  role?: "assistant" | "toolResult";
  text: string;
};

type CompletionParentOutboundFixture = {
  accountId?: string;
  conversationId?: string;
  text?: string;
};

const deliveredCompletionRun = {
  runId: "completion-child-run",
  childSessionKey: completionChildSessionKey,
  createdAt: completionAttemptStartedAt + 1,
  delivery: { status: "delivered" },
  execution: {
    status: "terminal",
    endedAt: completionChildEndedAt,
    outcome: { status: "ok" },
  },
  label: "issue-109025-completion-child-00000000",
  requesterSessionKey: completionParentSessionKey,
} satisfies QaNativeSubagentRun;

function runCompletionPolicyFlow(
  params: {
    childFinalText?: string;
    delayedParentReplyHistoryReads?: number;
    spawnDirectory?: "matched" | "unmatched";
    parentExecCompletedAt?: number;
    parentExecCommand?: string;
    parentExecMode?: "direct" | "code-mode";
    parentExecCustomType?: string;
    parentExecToolCallId?: string;
    parentOutbound?: CompletionParentOutboundFixture | null;
    parentReply?: CompletionParentReplyFixture | null;
    parentSpawnCompletedAt?: number;
    parentYieldCompletedAt?: number;
    priorSuccessfulParentToolCalls?: Record<string, number>;
    priorParentOutbound?: CompletionParentOutboundFixture;
    priorRequesterInbound?: boolean;
    proofCompletionText?: string;
    proofModifiedAt?: number;
    successfulChildReads?: number;
    successfulParentToolEvents?: CompletionSuccessfulToolEvent[];
    successfulParentToolCalls?: Record<string, number>;
    runLookupError?: Error;
    runs?: CompletionRunFixture[];
  } = {},
) {
  const state = createQaBusState();
  const gatewayCalls: Array<{ method: string; request: { sessionKey?: string } }> = [];
  const runRequesterSessionKeys: string[] = [];
  const transcriptSessionKeys: string[] = [];
  const transcriptReadOptions: unknown[] = [];
  const workspaceWrites: Array<{ content: string; filePath: string }> = [];
  let generatedUuidCount = 0;
  const parentToolCalls = {
    sessions_spawn: 1,
    sessions_yield: 1,
    exec: 1,
  };
  const spawnTool = { id: "openclaw:core:sessions_spawn", name: "sessions_spawn" };
  const directoryCalls = params.spawnDirectory
    ? [
        {
          toolName: "tool_describe",
          toolCallId: "describe",
          input: { input: { id: " sessions_spawn " } },
          result: {
            details: { persistedDetailsTruncated: true, name: spawnTool.name },
            content: [{ type: "text", text: JSON.stringify(spawnTool) }],
          },
          successful: true,
        },
        {
          toolName: "dispatch_action",
          toolCallId: "dispatch",
          input: { id: " openclaw:core:sessions_spawn " },
          result: { details: { tool: spawnTool } },
          successful: true,
        },
      ]
    : [];
  const successfulParentToolCalls = params.successfulParentToolCalls ?? {
    ...parentToolCalls,
    ...Object.fromEntries(directoryCalls.map((call) => [call.toolName, 1])),
  };
  const successfulParentToolEvents = params.successfulParentToolEvents ?? [
    ...directoryCalls.map((call) => ({
      name: call.toolName,
      toolCallId: call.toolCallId,
      timestamp: completionAttemptStartedAt,
    })),
    {
      name: "sessions_spawn",
      timestamp: params.parentSpawnCompletedAt ?? completionAttemptStartedAt + 1,
      toolCallId: completionSpawnToolCallId,
    },
    {
      name: "sessions_yield",
      timestamp: params.parentYieldCompletedAt ?? completionChildEndedAt - 1,
      toolCallId: completionYieldToolCallId,
    },
    {
      name: "exec",
      timestamp: params.parentExecCompletedAt ?? completionChildEndedAt + 1,
      toolCallId: completionExecToolCallId,
    },
  ];
  const successfulChildReads = params.successfulChildReads ?? 4;
  const parentReply =
    params.parentReply === undefined
      ? { phase: "final_answer" as const, text: completionProofMarker }
      : params.parentReply;

  const result = runLoadedScenarioFlow("issue-109025-completion-policy-live", {
    state,
    onWaitForOutboundMessage: ({ state: currentState }) => {
      if (
        params.parentOutbound === null ||
        !parentReply ||
        parentReply.role === "toolResult" ||
        parentReply.phase === "commentary" ||
        parentReply.mirror ||
        parentReply.includeExecToolCall
      ) {
        return;
      }
      currentState.addOutboundMessage({
        accountId: params.parentOutbound?.accountId ?? "qa-channel",
        to: `dm:${params.parentOutbound?.conversationId ?? "issue-109025-completion"}`,
        text: params.parentOutbound?.text ?? parentReply.text,
      });
    },
    api: {
      Date: { now: () => completionAttemptStartedAt },
      env: {
        providerMode: "live-frontier",
        cfg: { session: {} },
        gateway: {
          workspaceDir: "/qa",
          call: async (method: string, request: { sessionKey?: string }) => {
            gatewayCalls.push({ method, request });
            if (method !== "chat.history" || request.sessionKey !== completionParentSessionKey) {
              throw new Error(`unexpected completion gateway call: ${method}`);
            }
            const inboundText =
              state
                .getSnapshot()
                .messages.findLast(
                  (message) =>
                    message.direction === "inbound" &&
                    message.conversation.id === "issue-109025-completion",
                )?.text ?? "";
            const childReply = workspaceWrites.at(-1)?.content.trim();
            const deliveredExecCommand = childReply?.match(
              /REQUESTER_ACTION: Call exec exactly once with this command: (.+) Then reply with exactly the command's trimmed stdout\.$/u,
            )?.[1];
            if (!inboundText || !deliveredExecCommand) {
              throw new Error("completion fixture is missing its command or child marker");
            }
            const execToolCall = {
              type: "toolCall",
              id: params.parentExecToolCallId ?? completionExecToolCallId,
              name: "exec",
              arguments: {
                command: params.parentExecCommand ?? deliveredExecCommand,
              },
            };
            const parentReplyIsVisible =
              parentReply && gatewayCalls.length > (params.delayedParentReplyHistoryReads ?? 0);
            const execMessages =
              params.parentExecMode === "code-mode"
                ? [
                    {
                      role: "assistant",
                      content: [
                        {
                          type: "toolCall",
                          id: "exec-qa",
                          name: "exec",
                          arguments: {
                            code: `text(await tools.exec(${JSON.stringify(execToolCall.arguments)}));`,
                          },
                        },
                      ],
                    },
                    {
                      ...nestedToolHistoryFixture({
                        toolName: "exec",
                        toolCallId: execToolCall.id,
                        input: execToolCall.arguments,
                        text: completionProofMarker,
                      }),
                      customType: params.parentExecCustomType ?? "openclaw.nested-tool.v1",
                    },
                  ]
                : [{ role: "assistant", content: [execToolCall] }];
            return {
              messages: [
                ...execMessages,
                ...(parentReplyIsVisible
                  ? [
                      {
                        role: parentReply.role ?? "assistant",
                        ...(parentReply.phase ? { phase: parentReply.phase } : {}),
                        ...(parentReply.mirror === "delivery"
                          ? { model: "delivery-mirror", provider: "openclaw" }
                          : {}),
                        ...(parentReply.mirror === "delivery-marker"
                          ? { openclawDeliveryMirror: { kind: "channel-final" } }
                          : {}),
                        ...(parentReply.mirror === "gateway-injected"
                          ? { model: "gateway-injected", provider: "openclaw" }
                          : {}),
                        ...(parentReply.mirror === "message-tool"
                          ? { openclawMessageToolMirror: { toolName: "message" } }
                          : {}),
                        ...(parentReply.providerIdentity
                          ? {
                              __openclaw: { mirrorIdentity: "completion:assistant" },
                              model: "gpt-5.4",
                              provider: "openai",
                            }
                          : {}),
                        content: [
                          {
                            type: "text",
                            text: parentReply.text,
                            ...(parentReply.phase
                              ? {
                                  textSignature: JSON.stringify({
                                    v: 1,
                                    id: "completion-reply",
                                    phase: parentReply.phase,
                                  }),
                                }
                              : {}),
                          },
                          ...(parentReply.includeExecToolCall ? [execToolCall] : []),
                        ],
                      },
                    ]
                  : []),
              ],
            };
          },
        },
      },
      buildAgentSessionKey: () => completionParentSessionKey,
      path: { join: (...parts: string[]) => parts.join("/") },
      randomUUID: () => {
        const uuid = `00000000-0000-4000-8000-${String(generatedUuidCount).padStart(12, "0")}`;
        generatedUuidCount += 1;
        return uuid;
      },
      fs: {
        readFile: async () => {
          const childMarker =
            workspaceWrites.at(-1)?.content.match(/^(CHILD_DONE:[0-9a-f-]+)/u)?.[1] ?? "";
          const completionText =
            params.proofCompletionText === undefined ||
            params.proofCompletionText === "__DELIVERED_CHILD_TOKEN__"
              ? childMarker
              : params.proofCompletionText;
          return `${completionProofMarker}\n${completionText}\n`;
        },
        stat: async () => ({ mtimeMs: params.proofModifiedAt ?? completionChildEndedAt + 1 }),
        writeFile: async (filePath: string, content: string) => {
          workspaceWrites.push({ content, filePath });
        },
      },
      readGatewayLogs: () => "",
      extractQaToolPayload,
      readSessionToolActivity: async () => [
        ...directoryCalls,
        {
          toolName: "sessions_spawn",
          parentToolCallId: params.spawnDirectory === "matched" ? "dispatch" : "other",
          successful: true,
        },
      ],
      readSessionTranscriptSummary: async (
        _env: unknown,
        sessionKey: string,
        options?: { afterEventCursor?: number; allowEmpty?: boolean },
      ) => {
        transcriptSessionKeys.push(sessionKey);
        transcriptReadOptions.push(options);
        if (sessionKey === completionParentSessionKey) {
          if (options?.allowEmpty) {
            if (params.priorRequesterInbound) {
              state.addInboundMessage({
                accountId: "qa-channel",
                conversation: { id: "previous-requester", kind: "direct" },
                senderId: "previous-requester",
                senderName: "Previous requester",
                text: "old inbound turn",
              });
            }
            if (params.priorParentOutbound) {
              state.addOutboundMessage({
                accountId: params.priorParentOutbound.accountId ?? "qa-channel",
                to: `dm:${params.priorParentOutbound.conversationId ?? "issue-109025-completion"}`,
                text: params.priorParentOutbound.text ?? completionProofMarker,
              });
            }
            return {
              assistantToolCallCounts: params.priorSuccessfulParentToolCalls ?? {},
              eventCursor: completionParentTranscriptCursor,
              successfulToolCallCounts: params.priorSuccessfulParentToolCalls ?? {},
            };
          }
          return {
            assistantToolCallCounts: parentToolCalls,
            finalText: parentReply?.role !== "toolResult" ? (parentReply?.text ?? "") : "",
            successfulToolCallCounts:
              options?.afterEventCursor === completionParentTranscriptCursor
                ? successfulParentToolCalls
                : { ...params.priorSuccessfulParentToolCalls, ...successfulParentToolCalls },
            successfulToolCallEvents: successfulParentToolEvents,
          };
        }
        if (sessionKey === completionChildSessionKey) {
          const terminalFileContents = workspaceWrites.at(-1)?.content.trim();
          return {
            assistantToolCallCounts: { read: successfulChildReads },
            successfulToolCallCounts: { read: successfulChildReads },
            finalText:
              params.childFinalText ??
              (terminalFileContents?.startsWith("CHILD_DONE:")
                ? terminalFileContents
                : "CHILD_DONE"),
          };
        }
        throw new Error(`unexpected completion transcript session: ${sessionKey}`);
      },
      readNativeQaSubagentRuns: async (_env: unknown, requesterSessionKey: string) => {
        runRequesterSessionKeys.push(requesterSessionKey);
        if (params.runLookupError) {
          throw params.runLookupError;
        }
        return params.runs ?? [deliveredCompletionRun];
      },
    },
  });

  return {
    gatewayCalls,
    result,
    state,
    runRequesterSessionKeys,
    transcriptReadOptions,
    transcriptSessionKeys,
    workspaceWrites,
  };
}

describe("live transport scenario timeouts", () => {
  it("uses the model-aware timeout for the Telegram compact tools reply", () => {
    const scenario = requireFlowScenario(readQaScenarioById("telegram-tools-compact-command"));
    const waitForReply = scenario.execution.flow?.steps
      .flatMap((step) => step.actions)
      .find(
        (action) => typeof action === "object" && action !== null && "waitForOutbound" in action,
      );

    expect(waitForReply).toMatchObject({
      waitForOutbound: {
        timeoutMs: { expr: "liveTurnTimeoutMs(env, 60000)" },
      },
    });
    expect(waitForReply).not.toHaveProperty("waitForOutbound.textIncludes");
  });

  it("reports the unexpected Telegram compact tools reply", async () => {
    await expect(
      runLoadedScenarioFlow("telegram-tools-compact-command", {
        onWaitForOutboundMessage: ({ state }) => {
          state.addOutboundMessage({
            accountId: "qa-channel",
            to: "channel:telegram-command-room",
            text: "Couldn't load available tools right now. Try again in a moment.",
          });
        },
      }),
    ).rejects.toThrow(
      "tools reply missing expected text: Couldn't load available tools right now. Try again in a moment.",
    );
  });
});

describe("live subagent scenario timeouts", () => {
  it.each([
    ["issue-109025-completion-policy-live", "expectedFinalMarker"],
    ["issue-109025-completion-policy-live", "completedChild"],
    ["issue-109025-completion-policy-live", "parentTranscript"],
    ["issue-109025-completion-policy-live", "parentHistory"],
    ["issue-109025-sender-policy-live", "childRow"],
  ])("uses the model-aware completion timeout for %s", (id, savedEvidence) => {
    const scenario = requireFlowScenario(readQaScenarioById(id));
    const completionWait = scenario.execution.flow?.steps
      .flatMap((step) => step.actions)
      .find(
        (action) =>
          typeof action === "object" &&
          action !== null &&
          "call" in action &&
          action.call === "waitForCondition" &&
          "saveAs" in action &&
          action.saveAs === savedEvidence,
      );

    expect(scenario.execution.config?.requiredProviderMode).toBe("live-frontier");
    expect(scenario.execution.retryCount).toBe(0);
    expect(completionWait).toMatchObject({
      call: "waitForCondition",
      saveAs: savedEvidence,
      args: [expect.any(Object), { expr: "liveTurnTimeoutMs(env, 60000)" }, 250],
    });
  });

  it("applies the GPT-5 live floor without extending the mock fallback", () => {
    expect(
      resolveQaLiveTurnTimeoutMs(
        {
          providerMode: "live-frontier",
          primaryModel: "openai/gpt-5.4",
          alternateModel: "openai/gpt-5.4",
        },
        60_000,
      ),
    ).toBe(360_000);
    expect(
      resolveQaLiveTurnTimeoutMs(
        {
          providerMode: "mock-openai",
          primaryModel: "mock-openai/gpt-5.6-luna",
          alternateModel: "mock-openai/gpt-5.6-luna",
        },
        60_000,
      ),
    ).toBe(60_000);
  });

  it.each([
    { reason: "missing child run", runs: [] },
    {
      reason: "stale child run",
      runs: [{ ...deliveredCompletionRun, createdAt: completionAttemptStartedAt - 1 }],
    },
    {
      reason: "different child label",
      runs: [{ ...deliveredCompletionRun, label: "another-child" }],
    },
    {
      reason: "different requester session",
      runs: [{ ...deliveredCompletionRun, requesterSessionKey: "agent:qa:someone-else" }],
    },
    {
      reason: "unfinished child run",
      runs: [
        {
          ...deliveredCompletionRun,
          execution: { ...deliveredCompletionRun.execution, status: "running" },
        },
      ],
    },
    {
      reason: "failed child run",
      runs: [
        {
          ...deliveredCompletionRun,
          execution: { ...deliveredCompletionRun.execution, outcome: { status: "error" } },
        },
      ],
    },
    {
      reason: "missing child outcome",
      runs: [
        {
          ...deliveredCompletionRun,
          execution: { ...deliveredCompletionRun.execution, outcome: undefined },
        },
      ],
    },
    {
      reason: "undelivered child completion",
      runs: [{ ...deliveredCompletionRun, delivery: { status: "pending" } }],
    },
    {
      reason: "missing child session identity",
      runs: [{ ...deliveredCompletionRun, childSessionKey: undefined }],
    },
    {
      reason: "missing child completion timestamp",
      runs: [
        {
          ...deliveredCompletionRun,
          execution: { ...deliveredCompletionRun.execution, endedAt: undefined },
        },
      ],
    },
  ])("rejects a $reason despite matching Gateway completion text", async ({ runs }) => {
    await expect(runCompletionPolicyFlow({ runs }).result).rejects.toThrow(
      "test condition was not met",
    );
  });

  it.each<{
    failure: string;
    successfulParentToolCalls: Record<string, number>;
    tool: string;
  }>([
    {
      tool: "sessions_spawn",
      successfulParentToolCalls: { sessions_yield: 1, exec: 1 },
      failure: "parent did not spawn a subagent",
    },
    {
      tool: "sessions_yield",
      successfulParentToolCalls: { sessions_spawn: 1, exec: 1 },
      failure: "parent did not yield before completion",
    },
    {
      tool: "exec",
      successfulParentToolCalls: { sessions_spawn: 1, sessions_yield: 1 },
      failure: "parent did not execute the completion command",
    },
  ])("rejects an attempted but unsuccessful parent $tool", async (fixture) => {
    await expect(runCompletionPolicyFlow(fixture).result).rejects.toThrow(fixture.failure);
  });

  it.each<{
    parentReply: CompletionParentReplyFixture | null;
    reason: string;
  }>([
    { reason: "no final requester reply", parentReply: null },
    {
      reason: "only the exec tool result",
      parentReply: { role: "toolResult", text: completionProofMarker },
    },
    {
      reason: "commentary instead of a final answer",
      parentReply: { phase: "commentary", text: completionProofMarker },
    },
    {
      reason: "commentary attached to another exec tool call",
      parentReply: {
        includeExecToolCall: true,
        phase: "commentary",
        text: completionProofMarker,
      },
    },
    {
      reason: "a final answer with the wrong marker",
      parentReply: { phase: "final_answer", text: `${completionProofMarker}-wrong` },
    },
    {
      reason: "a delivery-mirror bookkeeping row",
      parentReply: { mirror: "delivery", phase: "final_answer", text: completionProofMarker },
    },
    {
      reason: "a delivery-mirror marker without provider provenance",
      parentReply: {
        mirror: "delivery-marker",
        phase: "final_answer",
        text: completionProofMarker,
      },
    },
    {
      reason: "a gateway-injected bookkeeping row",
      parentReply: {
        mirror: "gateway-injected",
        phase: "final_answer",
        text: completionProofMarker,
      },
    },
    {
      reason: "a message-tool mirror",
      parentReply: { mirror: "message-tool", phase: "final_answer", text: completionProofMarker },
    },
  ])("rejects exec output with $reason", async ({ parentReply }) => {
    await expect(runCompletionPolicyFlow({ parentReply }).result).rejects.toThrow(
      "test condition was not met",
    );
  });

  it.each<{
    parentOutbound: CompletionParentOutboundFixture | null;
    reason: string;
  }>([
    { reason: "no outbound message", parentOutbound: null },
    {
      reason: "the wrong requester conversation",
      parentOutbound: { conversationId: "someone-else" },
    },
    {
      reason: "a different final marker",
      parentOutbound: { text: `${completionProofMarker}-wrong` },
    },
    {
      reason: "the wrong QA channel account",
      parentOutbound: { accountId: "another-account" },
    },
  ])("rejects a real final requester reply with $reason", async ({ parentOutbound }) => {
    await expect(runCompletionPolicyFlow({ parentOutbound }).result).rejects.toThrow(
      "waiting for outbound marker",
    );
  });

  it("does not reuse a matching outbound reply from before the current inbound turn", async () => {
    await expect(
      runCompletionPolicyFlow({ parentOutbound: null, priorParentOutbound: {} }).result,
    ).rejects.toThrow("waiting for outbound marker");
  });

  it("does not borrow successful tools from a previous requester turn", async () => {
    const { result } = runCompletionPolicyFlow({
      priorSuccessfulParentToolCalls: { sessions_yield: 1, exec: 1 },
      successfulParentToolCalls: { sessions_spawn: 1 },
    });

    await expect(result).rejects.toThrow("parent did not yield before completion");
  });

  it("rejects an exec proof written before the child actually completed", async () => {
    await expect(
      runCompletionPolicyFlow({ proofModifiedAt: completionChildEndedAt - 1 }).result,
    ).rejects.toThrow("completion command ran before the child finished");
  });

  it("rejects a parent that yielded only after the child had already completed", async () => {
    await expect(
      runCompletionPolicyFlow({ parentYieldCompletedAt: completionChildEndedAt + 1 }).result,
    ).rejects.toThrow("parent did not successfully yield before child completion");
  });

  it("rejects a yield result that predates the successful spawn", async () => {
    await expect(
      runCompletionPolicyFlow({
        parentSpawnCompletedAt: completionChildEndedAt - 1,
        parentYieldCompletedAt: completionChildEndedAt - 2,
      }).result,
    ).rejects.toThrow("parent successful tool timeline was not chronological");
  });

  it("rejects an exec result that predates child completion", async () => {
    await expect(
      runCompletionPolicyFlow({ parentExecCompletedAt: completionChildEndedAt - 1 }).result,
    ).rejects.toThrow("parent successful tool timeline was not chronological");
  });

  it("rejects a missing authenticated successful yield timestamp", async () => {
    await expect(
      runCompletionPolicyFlow({
        successfulParentToolEvents: [
          {
            name: "sessions_spawn",
            timestamp: completionAttemptStartedAt + 1,
            toolCallId: completionSpawnToolCallId,
          },
          {
            name: "exec",
            timestamp: completionChildEndedAt + 1,
            toolCallId: completionExecToolCallId,
          },
        ],
      }).result,
    ).rejects.toThrow("parent successful tool timeline was incomplete");
  });

  it("rejects a non-finite authenticated successful yield timestamp", async () => {
    await expect(
      runCompletionPolicyFlow({ parentYieldCompletedAt: Number.NaN }).result,
    ).rejects.toThrow("parent successful tool timeline was incomplete");
  });

  it("rejects successful parent results persisted outside spawn-yield-exec order", async () => {
    await expect(
      runCompletionPolicyFlow({
        successfulParentToolEvents: [
          {
            name: "sessions_spawn",
            timestamp: completionAttemptStartedAt + 1,
            toolCallId: completionSpawnToolCallId,
          },
          {
            name: "exec",
            timestamp: completionChildEndedAt + 1,
            toolCallId: completionExecToolCallId,
          },
          {
            name: "sessions_yield",
            timestamp: completionChildEndedAt - 1,
            toolCallId: completionYieldToolCallId,
          },
        ],
      }).result,
    ).rejects.toThrow("parent successful tool timeline was incomplete");
  });

  it.each(["direct", "code-mode"] as const)(
    "rejects a %s exec tool call that does not match the successful result identity",
    async (parentExecMode) => {
      await expect(
        runCompletionPolicyFlow({ parentExecMode, parentExecToolCallId: "another-exec-call" })
          .result,
      ).rejects.toThrow("parent exec did not use the exact delivered-completion command");
    },
  );

  it("rejects premature parent exec with a guessed completion token", async () => {
    await expect(
      runCompletionPolicyFlow({ proofCompletionText: "CHILD_DONE:guessed-before-delivery" }).result,
    ).rejects.toThrow("completion proof did not contain the delivered child marker");
  });

  it.each(["direct", "code-mode"] as const)(
    "rejects %s inline filesystem discovery even when the exec proof forges the child marker",
    async (parentExecMode) => {
      await expect(
        runCompletionPolicyFlow({
          parentExecMode,
          parentExecCommand: `node -e 'require("node:fs").readFileSync("guessed-chain")'`,
          proofCompletionText: "__DELIVERED_CHILD_TOKEN__",
        }).result,
      ).rejects.toThrow("parent exec did not use the exact delivered-completion command");
    },
  );

  it("rejects a Code Mode nested exec with the wrong command despite matching output", async () => {
    await expect(
      runCompletionPolicyFlow({
        parentExecMode: "code-mode",
        parentExecCommand: "printf wrong-command",
      }).result,
    ).rejects.toThrow("parent exec did not use the exact delivered-completion command");
  });

  it("rejects an unrelated custom row with the exact exec ID and command", async () => {
    await expect(
      runCompletionPolicyFlow({
        parentExecMode: "code-mode",
        parentExecCustomType: "unrelated",
      }).result,
    ).rejects.toThrow("parent exec did not use the exact delivered-completion command");
  });

  it("rejects an alternate parent read tool that could discover the child marker", async () => {
    await expect(
      runCompletionPolicyFlow({
        successfulParentToolCalls: { sessions_spawn: 1, sessions_yield: 1, exec: 1, read: 1 },
      }).result,
    ).rejects.toThrow("parent used an unexpected successful tool");
  });

  it.each(["sessions_yield", "exec"])(
    "rejects repeated successful parent %s calls",
    async (tool) => {
      await expect(
        runCompletionPolicyFlow({
          successfulParentToolCalls: { sessions_spawn: 1, sessions_yield: 1, exec: 1, [tool]: 2 },
        }).result,
      ).rejects.toThrow(`parent did not call ${tool} exactly once`);
    },
  );

  it("surfaces native run snapshot failures without converting them into retry timeouts", async () => {
    await expect(
      runCompletionPolicyFlow({ runLookupError: new Error("native run snapshot unavailable") })
        .result,
    ).rejects.toThrow("native run snapshot unavailable");
  });

  it.each([
    {
      reason: "wrong child final reply",
      childFinalText: "CHILD_DONE but not the required exact reply",
      failure: "child did not finish with the exact completion reply",
    },
    {
      reason: "incomplete successful read chain",
      successfulChildReads: 3,
      failure: "child did not successfully read the complete chain",
    },
  ])("rejects a delivered child with the $reason", async (fixture) => {
    await expect(runCompletionPolicyFlow(fixture).result).rejects.toThrow(fixture.failure);
  });

  it.each(["direct", "code-mode"] as const)(
    "accepts a current requester-owned delivered child with complete %s transcript proof",
    async (parentExecMode) => {
      const {
        gatewayCalls,
        result,
        state,
        runRequesterSessionKeys,
        transcriptReadOptions,
        transcriptSessionKeys,
      } = runCompletionPolicyFlow({ parentExecMode });

      await expect(result).resolves.toMatchObject({ status: "pass" });
      expect(gatewayCalls).toEqual([
        {
          method: "chat.history",
          request: { sessionKey: completionParentSessionKey, limit: 100, maxChars: 131_072 },
        },
      ]);
      expect(runRequesterSessionKeys).toEqual([completionParentSessionKey]);
      expect(transcriptSessionKeys).toEqual([
        completionParentSessionKey,
        completionParentSessionKey,
        completionChildSessionKey,
      ]);
      expect(transcriptReadOptions).toEqual([
        { allowEmpty: true },
        { afterEventCursor: completionParentTranscriptCursor },
        undefined,
      ]);
      expect(state.getSnapshot().messages[0]?.text).toContain("CHILD_DONE");
      expect(state.getSnapshot().messages[1]).toMatchObject({
        accountId: "qa-channel",
        conversation: { id: "issue-109025-completion", kind: "direct" },
        direction: "outbound",
        text: completionProofMarker,
      });
    },
  );

  it("credits a deferred spawn only when its receipt belongs to the dispatcher", async () => {
    await expect(
      runCompletionPolicyFlow({ spawnDirectory: "matched" }).result,
    ).resolves.toMatchObject({ status: "pass" });
    await expect(runCompletionPolicyFlow({ spawnDirectory: "unmatched" }).result).rejects.toThrow(
      "parent used an unexpected successful tool",
    );
  });

  it("waits until the exact final requester reply is visible after the exec result", async () => {
    const { gatewayCalls, result } = runCompletionPolicyFlow({ delayedParentReplyHistoryReads: 2 });

    await expect(result).resolves.toMatchObject({ status: "pass" });
    expect(gatewayCalls).toHaveLength(3);
  });

  it("accepts a genuine OpenAI final reply with provider mirror-correlation metadata", async () => {
    await expect(
      runCompletionPolicyFlow({
        parentReply: {
          phase: "final_answer",
          providerIdentity: true,
          text: completionProofMarker,
        },
      }).result,
    ).resolves.toMatchObject({ status: "pass" });
  });

  it("delivers the current reply after mixed prior inbound and outbound history", async () => {
    await expect(
      runCompletionPolicyFlow({
        priorParentOutbound: { text: "prior requester reply" },
        priorRequesterInbound: true,
      }).result,
    ).resolves.toMatchObject({ status: "pass" });
  });

  it("keeps each chain hop independent and its terminal answer outside the prompt", async () => {
    const { result, state, workspaceWrites } = runCompletionPolicyFlow();

    await expect(result).resolves.toMatchObject({ status: "pass" });
    expect(workspaceWrites).toHaveLength(5);

    const [helperWrite, ...chainWrites] = workspaceWrites;
    const helperFileName = helperWrite?.filePath.split("/").at(-1);
    expect(helperFileName).toMatch(/^issue-109025-completion-exec-[0-9a-f-]+\.cjs$/u);
    expect(helperWrite?.content).toContain("ISSUE109025_COMPLETION_EXEC_OK");
    expect(helperWrite?.content).not.toContain("__CHILD_COMPLETION_TOKEN__");
    expect(() => new Script(helperWrite?.content ?? "")).not.toThrow();

    const chainFileNames = chainWrites.map(({ filePath }) => filePath.split("/").at(-1));
    const chainUuids = chainFileNames.map(
      (fileName) =>
        fileName?.match(
          /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/u,
        )?.[0],
    );
    expect(chainUuids.every((uuid) => uuid !== undefined)).toBe(true);
    expect(new Set(chainUuids).size).toBe(4);
    expect(chainWrites.slice(0, -1).map(({ content }) => content.trim())).toEqual(
      chainFileNames.slice(1),
    );

    const terminalReply = chainWrites.at(-1)?.content.trim() ?? "";
    const terminalToken = terminalReply.match(/^CHILD_DONE:[0-9a-f-]+/u)?.[0];
    expect(terminalToken).toBeDefined();
    expect(terminalReply).toContain("REQUESTER_ACTION: Call exec exactly once with this command:");
    expect(terminalReply).toContain("Then reply with exactly the command's trimmed stdout.");
    const inboundText = state.getSnapshot().messages[0]?.text ?? "";
    expect(inboundText).toContain(chainFileNames[0]);
    expect(terminalReply).toContain(
      `node ${JSON.stringify(helperFileName)} ${JSON.stringify(terminalToken)}`,
    );
    expect(inboundText).not.toContain(helperFileName);
    expect(inboundText).not.toContain("__CHILD_COMPLETION_TOKEN__");
    expect(inboundText).not.toContain("node -e");
    for (const chainFileName of chainFileNames.slice(1)) {
      expect(inboundText).not.toContain(chainFileName);
    }
    expect(inboundText).not.toContain(terminalReply);
    expect(inboundText).not.toContain(terminalToken);
  });

  it("accepts authenticated spawn, yield, completion, and exec in the same millisecond", async () => {
    await expect(
      runCompletionPolicyFlow({
        parentExecCompletedAt: completionChildEndedAt,
        parentSpawnCompletedAt: completionChildEndedAt,
        parentYieldCompletedAt: completionChildEndedAt,
        proofModifiedAt: completionChildEndedAt,
      }).result,
    ).resolves.toMatchObject({ status: "pass" });
  });
});
