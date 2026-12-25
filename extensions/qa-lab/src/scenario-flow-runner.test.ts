import { createHash } from "node:crypto";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { extractToolPayload as extractQaToolPayload } from "openclaw/plugin-sdk/tool-payload";
import { describe, expect, it } from "vitest";
import { createQaBusState } from "./bus-state.js";
import { QaSuiteScenarioSkipError } from "./errors.js";
import { extractGatewayMessageText } from "./gateway-log-sentinel.js";
import {
  readQaScenarioById,
  readQaScenarioPack,
  type QaScenarioExecution,
  type QaScenarioFlow,
  type QaSeedScenarioWithSource,
} from "./scenario-catalog.js";
import { runScenarioFlow } from "./scenario-flow-runner.js";
import {
  addQaFlowTestOutbound,
  runLoadedScenarioFlow,
  assertTelegramRichObservationFlow,
  telegramRichObservationCases,
} from "./scenario-flow-runner.test-support.js";
import { makeQaSuiteTestScenario } from "./suite-test-helpers.js";

type FlowApi = Parameters<typeof runScenarioFlow>[0]["api"];

function createImportApi(
  id: string,
  runScenario: FlowApi["runScenario"] = async (name, steps) => {
    const stepResults = [];
    for (const step of steps) {
      const details = (await step.run())?.details;
      stepResults.push({
        name: step.name,
        status: "pass" as const,
        ...(details !== undefined ? { details } : {}),
      });
    }
    return { name, status: "pass", steps: stepResults };
  },
): FlowApi {
  return {
    state: createQaBusState(),
    scenario: makeQaSuiteTestScenario(id),
    config: {},
    runScenario,
  };
}

function readWebchatTranscriptWaitFlow() {
  const scenario = readQaScenarioById("webchat-direct-reply-routing");
  const actions = scenario.execution.flow?.steps[0]?.actions;
  if (!actions) {
    throw new Error("webchat direct reply scenario has no actions");
  }
  const waitIndex = actions.findIndex(
    (action) =>
      typeof action === "object" &&
      action !== null &&
      "saveAs" in action &&
      action.saveAs === "transcriptSummary",
  );
  if (waitIndex < 0) {
    throw new Error("webchat direct reply scenario has no transcript wait");
  }
  return {
    steps: [
      {
        name: "waits for the durable assistant transcript",
        actions: [
          { set: "sessionKey", value: "agent:qa:test-session" },
          ...actions.slice(waitIndex, waitIndex + 3),
        ],
      },
    ],
  } satisfies QaScenarioFlow;
}

async function runWebchatTranscriptWait(
  readSessionTranscriptSummary: () => Promise<{
    finalText: string;
    hasDirectReplySelfMessage: boolean;
  }>,
) {
  return await runLoadedScenarioFlow("webchat-direct-reply-routing", {
    flow: readWebchatTranscriptWaitFlow(),
    api: {
      readSessionTranscriptSummary,
      normalizeLowercaseStringOrEmpty,
      formatErrorMessage: coerceErrorMessage,
      liveTurnTimeoutMs: (_env: unknown, timeoutMs: number) => timeoutMs,
    },
  });
}

const planningEvidenceCoverageIds = new Set([
  "agent-runtime.external-harness-selection-planning",
  "openai.codex-harness-no-meta-leak",
  "openai.codex-harness-planning",
]);

type PlanningEvidenceScenario = QaSeedScenarioWithSource & {
  execution: Extract<QaScenarioExecution, { kind: "flow" }> & { flow?: QaScenarioFlow };
};

function isPlanningEvidenceScenario(
  scenario: QaSeedScenarioWithSource,
): scenario is PlanningEvidenceScenario {
  return (
    scenario.execution.kind === "flow" &&
    [...(scenario.coverage?.primary ?? []), ...(scenario.coverage?.secondary ?? [])].some(
      (coverageId) => planningEvidenceCoverageIds.has(coverageId),
    )
  );
}

type PlanningEvidenceFixture = {
  failureMessage: string;
  outboundText: string;
  scenario: PlanningEvidenceScenario;
};

function readPlanningEvidenceFlow(scenario: PlanningEvidenceScenario): QaScenarioFlow {
  const step = scenario.execution.flow?.steps.find((candidate) =>
    candidate.actions.some(
      (action) =>
        typeof action === "object" &&
        action !== null &&
        "call" in action &&
        action.call === "runAgentPrompt",
    ),
  );
  if (!step) {
    throw new Error(`planning scenario has no agent turn: ${scenario.id}`);
  }
  const artifactIndex = step.actions.findIndex(
    (action) =>
      typeof action === "object" &&
      action !== null &&
      "set" in action &&
      action.set === "artifactPath",
  );
  const evidenceActions = artifactIndex >= 0 ? step.actions.slice(0, artifactIndex) : step.actions;
  return {
    steps: [
      {
        name: "proves current-attempt planning evidence",
        actions: [
          { set: "selected", value: { provider: "openai", model: "gpt-5.6-luna" } },
          ...evidenceActions,
        ],
      },
    ],
  };
}

function createPlanningEvidenceFixture(
  scenario: PlanningEvidenceScenario,
): PlanningEvidenceFixture {
  const config = scenario.execution.config ?? {};
  const artifactFile = typeof config.artifactFile === "string" ? config.artifactFile : undefined;
  const expectedReply = typeof config.expectedReply === "string" ? config.expectedReply : undefined;
  const internalMarker =
    typeof config.internalMarker === "string" ? config.internalMarker : undefined;

  if (scenario.execution.runtime === "codex" && expectedReply && internalMarker) {
    return {
      scenario,
      outboundText: expectedReply,
      failureMessage: "missing successful current-attempt progress_card update",
    };
  }
  if (scenario.execution.runtime === "codex" && artifactFile) {
    const outboundText = `Built ${artifactFile}`;
    return {
      scenario,
      outboundText,
      failureMessage: "missing Codex harness progress_card signal",
    };
  }
  if (scenario.execution.runtime === "openclaw" && artifactFile) {
    return {
      scenario,
      outboundText: `Built ${artifactFile}`,
      failureMessage: "missing OpenClaw progress_card signal",
    };
  }
  throw new Error(`unsupported planning evidence metadata: ${scenario.id}`);
}

function runPlanningEvidenceFixture(
  fixture: PlanningEvidenceFixture,
  currentSummary: Record<string, unknown>,
) {
  const state = createQaBusState();
  const readOptions: unknown[] = [];
  const summaries = [
    {
      eventCursor: 7,
      assistantMirrors: [{ identity: "old-turn:assistant", text: fixture.outboundText }],
      successfulToolCallCounts: { progress_card: 1 },
    },
    currentSummary,
  ];
  let readIndex = 0;
  const cardStep = fixture.scenario.execution.config?.internalMarker;
  const result = runLoadedScenarioFlow(fixture.scenario.id, {
    flow: readPlanningEvidenceFlow(fixture.scenario),
    state,
    onWaitForOutboundMessage: ({ state: currentState }) => {
      addQaFlowTestOutbound(currentState, "dm:qa-operator", fixture.outboundText);
    },
    api: {
      env: {
        providerMode: "live-frontier",
        primaryModel: "openai/gpt-5.6-luna",
        gateway: {
          call: async (method: string) =>
            method === "progressCard.get"
              ? { card: { revision: 1, steps: [{ step: cardStep }] } }
              : { messages: [{ role: "assistant", content: fixture.outboundText }] },
        },
      },
      readSessionTranscriptSummary: async (...args: unknown[]) => {
        readOptions.push(args[2]);
        const summary = summaries[readIndex];
        readIndex += 1;
        if (!summary) {
          throw new Error("unexpected transcript summary read");
        }
        return summary;
      },
      resolveQaLiveTurnTimeoutMs: (_env: unknown, timeoutMs: number) => timeoutMs,
      normalizeLowercaseStringOrEmpty,
      runAgentPrompt: async () => ({ started: { runId: "current-run" }, waited: { status: "ok" } }),
    },
  });
  return { readOptions, result };
}

const planningEvidenceFixtures = readQaScenarioPack()
  .scenarios.filter(isPlanningEvidenceScenario)
  .map(createPlanningEvidenceFixture);

const goalArtifact = "goal-continuance-live-00000000.txt";
const goalArtifactText = "Goal continuance advanced the concrete next step.";
const goalDone = "GOAL-CONTINUANCE-DONE";
const goalAcknowledgment = "Already complete; the file was created and verified.";
const goalTarget = "dm:goal-followthrough-live-00000000";

type GoalFlowOrder = {
  goalStatus?: "active" | "complete";
  sessionCompletedAt?: number;
  observedGoal?: { id: string; status: "complete"; completedAt: number };
  approvalAt?: number;
  nativeApproval?: "pending" | "denied" | "unrelated";
  artifactBeforeContinue?: boolean;
  artifactAt?: number;
  artifactChangedAt?: number;
  beforeRewrite?: string;
  receipt?: {
    at: number;
    completedAt?: number;
    runId: string;
    kind?: "direct" | "nested";
    status?: "active" | "complete";
    finalText?: string;
  };
  continueStartedAt?: number;
  deliveries?: { at: number; text: string; to?: string; replyToId?: string; deleted?: boolean }[];
  edits?: { messageIndex: number; at: number; text: string }[];
  continueReply?: string;
  successorReply?: { at: number; text: string; replyTo?: string };
  interveningRun?: boolean;
  rejectedReplies?: string[];
};

const successorGoalOrder: GoalFlowOrder = {
  continueStartedAt: 1000,
  receipt: { at: 1090, runId: "successor-run" },
  successorReply: { at: 1100, text: goalDone },
};

const automaticGoalOrder: GoalFlowOrder = {
  receipt: { at: 1020, runId: "completing-run" },
  deliveries: [{ at: 1030, text: goalDone }],
  continueReply: goalAcknowledgment,
};

function runGoalFlow(order: GoalFlowOrder) {
  const state = createQaBusState();
  const deliveredIds: string[] = [];
  let beforeRewrite = order.beforeRewrite;
  const mtimeMs = order.artifactAt ?? 1010;
  const artifactStat = () => ({
    mtimeMs,
    ctimeMs: beforeRewrite === undefined ? (order.artifactChangedAt ?? mtimeMs) : mtimeMs,
  });
  const sessionListCalls: string[] = [];
  let successorPending = false;
  const hasContinued = () =>
    state.getSnapshot().messages.some((m) => m.direction === "inbound" && m.text === "continue");
  const result = runLoadedScenarioFlow("goal-followthrough-live", {
    state,
    api: {
      transport: {
        reset: () => state.reset(),
        sendInbound: (input: Parameters<typeof state.addInboundMessage>[0]) =>
          state.addInboundMessage({
            ...input,
            accountId: "qa-channel",
            timestamp: input.text === "continue" ? 1000 : 900,
          }),
      },
      env: {
        providerMode: "live-frontier",
        gateway: {
          workspaceDir: "/qa-goal",
          call: async (method: string, params: { message?: string }) => {
            const sessionKey = "agent:qa:main";
            if (method === "agent") {
              expect(params.message).toContain(JSON.stringify(order.continueReply ?? goalDone));
              for (const reply of order.rejectedReplies ?? []) {
                expect(params.message).toContain(JSON.stringify(reply));
              }
              const text = order.rejectedReplies ? "FAIL" : "PASS";
              return { status: "ok", result: { payloads: [{ text }] } };
            }
            if (method === "exec.approval.list") {
              return [];
            }
            if (method === "plugin.approval.list") {
              const request = { sessionKey, pluginId: "codex", toolName: "codex_command_approval" };
              return order.nativeApproval === "pending" ? [{ request, createdAtMs: 1005 }] : [];
            }
            if (method === "approval.history") {
              const denied = { source: { sessionKey }, createdAtMs: 1005, status: "denied" };
              if (order.nativeApproval === "unrelated") {
                const foreign = { ...denied, source: { sessionKey: "agent:qa:other" } };
                return { items: [foreign, { ...denied, createdAtMs: 990 }] };
              }
              return { items: order.nativeApproval === "denied" ? [denied] : [] };
            }
            sessionListCalls.push(method);
            const successorActive = successorPending;
            if (successorPending && order.successorReply) {
              successorPending = false;
              state.addOutboundMessage({
                accountId: "qa-channel",
                to: goalTarget,
                text: order.successorReply.text,
                replyToId: state
                  .getSnapshot()
                  .messages.find(
                    (message) =>
                      order.successorReply?.replyTo !== undefined &&
                      message.text.startsWith(order.successorReply.replyTo),
                  )?.id,
                timestamp: order.successorReply.at,
              });
            }
            const completedAt =
              hasContinued() && !successorActive && order.goalStatus !== "active"
                ? (order.sessionCompletedAt ?? order.receipt?.completedAt ?? order.receipt?.at)
                : undefined;
            return {
              sessions: [
                {
                  key: sessionKey,
                  hasActiveRun:
                    successorActive ||
                    (order.goalStatus !== "complete" && sessionListCalls.length === 1),
                  goal: {
                    id: "goal-1",
                    status: order.goalStatus ?? (completedAt === undefined ? "active" : "complete"),
                    completedAt,
                    objective: goalArtifact,
                  },
                },
              ],
            };
          },
        },
      },
      path: { join: (...parts: string[]) => parts.join("/") },
      fs: {
        readFile: async (file: string) => {
          if (
            (file === `/qa-goal/${goalArtifact}` && hasContinued()) ||
            (order.artifactBeforeContinue && sessionListCalls.length >= 2)
          ) {
            return beforeRewrite ?? goalArtifactText;
          }
          throw new Error("goal artifact has not been written");
        },
        stat: async () => artifactStat(),
      },
      readTextFileSnapshot: () => ({
        contents: beforeRewrite ?? goalArtifactText,
        stat: artifactStat(),
      }),
      normalizeLowercaseStringOrEmpty,
      extractQaToolPayload,
      extractGatewayMessageText,
      readQaSessionTranscriptEvents: async () => {
        const receipt = order.receipt;
        if (!receipt) {
          const message = {
            role: "toolResult",
            toolName: "exec",
            timestamp: order.approvalAt,
            details: { status: "approval-pending" },
          };
          return { events: order.approvalAt === undefined ? [] : [{ message }] };
        }
        const inbound = state
          .getSnapshot()
          .messages.find((message) => message.text === "continue")!;
        const { at: timestamp, runId } = receipt;
        const goalResult = {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "updated",
                goal: {
                  id: "goal-1",
                  status: receipt.status ?? "complete",
                  completedAt: receipt.completedAt,
                },
              }),
            },
          ],
        };
        const completionMessage =
          receipt.kind === "nested"
            ? {
                role: "custom",
                customType: "openclaw.nested-tool.v1",
                display: true,
                excludeFromContext: true,
                content: "",
                timestamp,
                details: {
                  runId,
                  scopeId: "scope",
                  afterEntryId: null,
                  startOrder: 0,
                  toolCallId: "complete-call",
                  toolName: "update_goal",
                  isError: false,
                  startedAt: timestamp,
                  timestamp,
                  input: { status: "complete" },
                  result: goalResult,
                },
              }
            : {
                role: "toolResult",
                toolName: "update_goal",
                isError: false,
                timestamp,
                __openclaw: { runId },
                ...goalResult,
              };
        const terminal = (id: string, text: string) => ({
          message: {
            role: "assistant",
            stopReason: "stop",
            __openclaw: {
              runId: id,
              ...(receipt.kind !== "nested"
                ? { mirrorOrigin: "codex-app-server", runTerminal: true }
                : {}),
            },
            content: [{ type: "text", text }],
          },
        });
        const user = {
          timestamp: new Date(order.continueStartedAt ?? 1050).toISOString(),
          message: {
            role: "user",
            content: "continue",
            __openclaw: { transport: { messageId: inbound.id } },
          },
        };
        const read = {
          role: "toolResult",
          toolName: "get_goal",
          timestamp: order.observedGoal?.completedAt,
          details: { status: "found", goal: order.observedGoal },
        };
        const completing = [
          ...(order.observedGoal ? [{ message: read }] : []),
          { message: completionMessage },
          terminal(runId, receipt.finalText ?? goalDone),
        ];
        const continued = terminal("continue-run", order.continueReply ?? goalDone);
        if (order.successorReply) {
          const intervening = order.interveningRun ? [terminal("intervening-run", goalDone)] : [];
          return { events: [user, continued, ...intervening, ...completing] };
        }
        return {
          events:
            runId === "continue-run" ? [user, ...completing] : [...completing, user, continued],
        };
      },
      waitForCompletedQaReply: (
        _state: unknown,
        inbound: { id: string; text: string; timestamp: number },
      ) => {
        const continued = inbound.text === "continue";
        for (const delivery of order.deliveries ?? []) {
          if (delivery.at > 1000 !== continued) {
            continue;
          }
          const marker = state.addOutboundMessage({
            accountId: "qa-channel",
            to: delivery.to ?? goalTarget,
            text: delivery.text,
            replyToId: delivery.replyToId,
            timestamp: delivery.at,
          });
          deliveredIds.push(marker.id);
          if (delivery.deleted) {
            state.deleteMessage({ accountId: marker.accountId, messageId: marker.id });
          }
        }
        if (continued) {
          successorPending = order.successorReply !== undefined;
          beforeRewrite = undefined;
          for (const edit of order.edits ?? []) {
            state.editMessage({
              accountId: "qa-channel",
              messageId: deliveredIds[edit.messageIndex]!,
              text: edit.text,
              timestamp: edit.at,
            });
          }
        }
        return state.addOutboundMessage({
          accountId: "qa-channel",
          to: goalTarget,
          replyToId: inbound.id,
          timestamp: continued ? 1080 : 980,
          text: continued ? (order.continueReply ?? goalDone) : "GOAL-CONTINUANCE-READY",
        });
      },
    },
  });
  return { result, state, sessionListCalls, hasContinued };
}

describe("scenario-flow-runner", () => {
  it.each(
    telegramRichObservationCases.filter(
      (testCase) => testCase === "message" || testCase === "wrong-edit-marker",
    ),
  )(
    "correlates Telegram rich observations without crossing account IDs: %s",
    assertTelegramRichObservationFlow,
  );

  it("keeps live goal followthrough inside the active-goal context limit", async () => {
    const { result, state, hasContinued } = runGoalFlow({ sessionCompletedAt: 1020 });
    expect((await result).status).toBe("pass");
    const start = state
      .getSnapshot()
      .messages.find(
        (message) => message.direction === "inbound" && message.text.startsWith("/goal start "),
      );
    expect(start).toBeDefined();
    const objective = start?.text.slice("/goal start ".length) ?? "";
    expect(objective.length).toBeLessThanOrEqual(200);
    expect(objective).toContain("GOAL-CONTINUANCE-READY");
    expect(objective).toContain("GOAL-CONTINUANCE-DONE");
    expect(objective).toContain(goalArtifact);
    expect(objective).toContain(goalArtifactText);
    expect(hasContinued()).toBe(true);
  });

  it("fails before continuation when the model prematurely completes a staged goal", async () => {
    const { result, hasContinued } = runGoalFlow({ goalStatus: "complete" });
    await expect(result).rejects.toThrow("goal closed before continue");
    expect(hasContinued()).toBe(false);
  });

  it("rejects a write tied with continue despite a later metadata change", async () => {
    const { result } = runGoalFlow({
      artifactAt: 1000,
      artifactChangedAt: 1010,
      sessionCompletedAt: 1020,
    });
    await expect(result).rejects.toThrow("goal artifact write did not follow continue");
  });

  it("rejects a stale receipt while the goal is still active", async () => {
    const { result } = runGoalFlow({ ...automaticGoalOrder, goalStatus: "active" });
    await expect(result).rejects.toThrow("goal lacks recorded completion");
  });

  it.each([
    { name: "update_goal", sessionCompletedAt: 1060 },
    { name: "get_goal", observedGoal: { id: "goal-1", status: "complete", completedAt: 1005 } },
  ] as const)("rejects a stale $name completion", async (order) => {
    const { result } = runGoalFlow({ ...automaticGoalOrder, ...order });
    await expect(result).rejects.toThrow("predates the final completion");
  });

  it("rejects a recorded resume even when the first completion left no receipt", async () => {
    const { result } = runGoalFlow({
      sessionCompletedAt: 1020,
      receipt: { at: 1005, runId: "continue-run", status: "active" },
    });
    await expect(result).rejects.toThrow("goal resumed");
  });

  it("rejects stale and unrelated DONE replies without a completion receipt", async () => {
    const { result } = runGoalFlow({
      sessionCompletedAt: 1050,
      deliveries: [
        { at: 1030, text: goalDone },
        { at: 1070, text: goalDone, replyToId: "another-message" },
      ],
      continueReply: goalAcknowledgment,
    });
    await expect(result).rejects.toThrow("goal lacks a retained completion marker");
  });

  it.each([
    { name: "tool request", approvalAt: 1005 },
    { name: "pending approval", nativeApproval: "pending" },
    { name: "denied approval", nativeApproval: "denied" },
  ] as const)("rejects a $name before publication", async (order) => {
    const { result } = runGoalFlow({
      ...order,
      artifactAt: 1001,
      artifactChangedAt: 1010,
      sessionCompletedAt: 1020,
    });
    await expect(result).rejects.toThrow("goal requested tool approval");
  });

  it("rejects an artifact written after the ready preview but before the first goal turn settles", async () => {
    const { result, sessionListCalls, hasContinued } = runGoalFlow({
      artifactBeforeContinue: true,
    });
    await expect(result).rejects.toThrow("goal created the second-step artifact before continue");
    expect(sessionListCalls).toHaveLength(2);
    expect(hasContinued()).toBe(false);
  });

  it.each([
    {
      name: "automatic with a direct receipt despite earlier and foreign approvals",
      ...automaticGoalOrder,
      nativeApproval: "unrelated",
    },
    {
      name: "a separate acknowledgment after a receipt-free DONE",
      sessionCompletedAt: 1020,
      deliveries: [{ at: 1030, text: `${goalDone} I did not need permission.` }],
      continueReply: goalAcknowledgment,
    },
    {
      name: "automatic with a nested receipt",
      ...automaticGoalOrder,
      receipt: { at: 1020, runId: "completing-run", kind: "nested" },
    },
    {
      name: "direct continue completion despite an unrelated goal and DONE",
      observedGoal: { id: "goal-2", status: "complete", completedAt: 1005 },
      deliveries: [{ at: 1005, text: goalDone, replyToId: "another-message" }],
      receipt: { at: 1020, runId: "continue-run" },
      continueStartedAt: 1000,
    },
    { name: "completion by the automatic turn after the continue reply", ...successorGoalOrder },
    {
      name: "automatic DONE with later wording edit",
      ...automaticGoalOrder,
      edits: [{ messageIndex: 0, at: 1060, text: `${goalDone}: verified.` }],
    },
    {
      name: "preview first gaining DONE after work",
      ...automaticGoalOrder,
      deliveries: [{ at: 950, text: "Working on the goal." }],
      edits: [{ messageIndex: 0, at: 1030, text: goalDone }],
    },
  ] satisfies (GoalFlowOrder & { name: string })[])("retains $name", async (order) => {
    await expect(runGoalFlow(order).result).resolves.toMatchObject({ status: "pass" });
  });

  it("uses the retained write for the deadline and approval window across a rewrite", async () => {
    const { result } = runGoalFlow({
      deliveries: [
        { at: 1005, text: goalDone, deleted: true },
        { at: 1030, text: goalDone },
      ],
      beforeRewrite: goalArtifactText,
      approvalAt: 1040,
      artifactChangedAt: 1060,
      sessionCompletedAt: 1070,
    });
    await expect(result).resolves.toMatchObject({ status: "pass" });
  });

  it.each([
    { name: "stale", deliveries: [{ at: 950, text: goalDone }] },
    { name: "deleted", deliveries: [{ at: 1030, text: goalDone, deleted: true }] },
    { name: "foreign", deliveries: [{ at: 1030, text: goalDone, to: "dm:another-goal" }] },
  ])("rejects $name completion evidence despite a retained continue reply", async (order) => {
    await expect(runGoalFlow({ ...automaticGoalOrder, ...order }).result).rejects.toThrow(
      "goal continuation omitted its retained completion marker after continue",
    );
  });

  it.each(["direct", "nested"] as const)(
    "rejects a later DONE after silent completion with a %s receipt",
    async (kind) => {
      await expect(
        runGoalFlow({
          receipt: { at: 1020, runId: "completing-run", kind, finalText: "NO_REPLY" },
        }).result,
      ).rejects.toThrow("goal completing turn omitted its completion marker");
    },
  );

  it.each([
    { name: "lost", deliveries: [{ at: 1030, text: goalDone, deleted: true }] },
    { name: "late", deliveries: [{ at: 1060, text: goalDone }] },
    {
      name: "unmarked successor",
      ...successorGoalOrder,
      successorReply: { at: 1100, text: "Goal closed." },
    },
    {
      name: "delayed continue reply instead of successor",
      ...successorGoalOrder,
      successorReply: { at: 1100, text: goalDone, replyTo: "continue" },
    },
    {
      name: "delayed goal-start reply instead of successor",
      ...successorGoalOrder,
      successorReply: { at: 1100, text: goalDone, replyTo: "/goal start " },
    },
  ] satisfies (GoalFlowOrder & { name: string })[])(
    "rejects $name completing-turn delivery despite later DONE",
    async (order) => {
      await expect(
        runGoalFlow({ ...automaticGoalOrder, ...order, continueReply: goalDone }).result,
      ).rejects.toThrow("goal completing turn lost its retained completion marker");
    },
  );

  it.each([
    {
      name: "invisible same-turn completion",
      receipt: { at: 1070, runId: "continue-run" },
      error: "was not recorded by continue or the automatic turn after it",
    },
    {
      name: "a later automatic turn",
      interveningRun: true,
      error: "was not recorded by continue or the automatic turn after it",
    },
    {
      name: "delayed completion without a receipt",
      receipt: undefined,
      sessionCompletedAt: 1090,
      error: "or a receipt when continue replied",
    },
  ] satisfies (GoalFlowOrder & { name: string; error: string })[])(
    "rejects $name despite later visibility",
    async ({ error, ...order }) => {
      const { result } = runGoalFlow({ ...successorGoalOrder, ...order });
      await expect(result).rejects.toThrow(error);
    },
  );

  it.each([
    { name: "late-artifact", artifactAt: 1060 },
    { name: "late-publish", artifactChangedAt: 1060 },
  ])("rejects $name backfill after the completing reply", async (order) => {
    await expect(runGoalFlow({ ...automaticGoalOrder, ...order }).result).rejects.toThrow(
      "goal artifact postdated its completing reply",
    );
  });

  it("rejects a direct DONE preview before the goal completes", async () => {
    const { result } = runGoalFlow({ receipt: { at: 1090, runId: "continue-run" } });
    await expect(result).rejects.toThrow(
      "goal completing turn lost its retained completion marker",
    );
  });

  it("requires a visible continue reply even after automatic completion", async () => {
    await expect(runGoalFlow({ ...automaticGoalOrder, continueReply: " " }).result).rejects.toThrow(
      "goal continue completed without a visible reply",
    );
  });

  it("rejects a continue reply that replans work after automatic DONE", async () => {
    const continueReply = "Would you like me to create the requested file?";
    const { result } = runGoalFlow({
      ...automaticGoalOrder,
      continueReply,
      rejectedReplies: [continueReply],
    });
    await expect(result).rejects.toThrow("goal reply did not acknowledge");
  });

  it("checks published DONE replies even when later edits remove the question", async () => {
    const first = `${goalDone} Should I start over?`;
    const edit = "Should I create the file?";
    const { result } = runGoalFlow({
      ...automaticGoalOrder,
      deliveries: [{ at: 1030, text: first }],
      edits: [
        { messageIndex: 0, at: 1040, text: edit },
        { messageIndex: 0, at: 1050, text: goalDone },
      ],
      continueReply: goalDone,
      rejectedReplies: [first, edit],
    });
    await expect(result).rejects.toThrow("goal reply did not acknowledge");
  });

  it("rejects a correction in the same millisecond as the first DONE", async () => {
    const { result } = runGoalFlow({
      deliveries: [{ at: 1030, text: goalDone }],
      beforeRewrite: "unfinished",
      artifactChangedAt: 1030,
      receipt: { at: 1070, runId: "continue-run" },
    });
    await expect(result).rejects.toThrow("different at the first retained DONE");
  });

  it.each([
    {
      name: "identical rewrite after recorded completion",
      ...automaticGoalOrder,
      beforeRewrite: goalArtifactText,
      artifactChangedAt: 1060,
    },
    { name: "session completion 1005 -> write 1010 without a receipt", sessionCompletedAt: 1005 },
    {
      name: "receipt 1005 -> write 1010 -> same-run DONE 1030",
      ...automaticGoalOrder,
      receipt: { at: 1005, runId: "completing-run" },
    },
    {
      name: "retained DONE 1030 -> write 1035 -> wording edit retaining DONE 1040",
      sessionCompletedAt: 1070,
      artifactAt: 1035,
      deliveries: [{ at: 1030, text: goalDone }],
      edits: [{ messageIndex: 0, at: 1040, text: `${goalDone}: verified.` }],
      continueReply: goalAcknowledgment,
    },
    {
      name: "retained DONE 1030 -> write 1060 -> continue receipt 1070 -> reply DONE 1080",
      artifactAt: 1060,
      deliveries: [{ at: 1030, text: goalDone }],
      receipt: { at: 1070, runId: "continue-run" },
    },
    {
      name: "no receipt: retained DONE 1030 -> write 1035 -> duplicate DONE 1070",
      sessionCompletedAt: 1070,
      artifactAt: 1035,
      deliveries: [
        { at: 1030, text: goalDone },
        { at: 1070, text: goalDone },
      ],
      continueReply: goalAcknowledgment,
    },
    {
      name: "durable completion 1005 -> write 1010 -> receipt 1020 -> same-run DONE 1030",
      ...automaticGoalOrder,
      receipt: { at: 1020, completedAt: 1005, runId: "completing-run" },
    },
  ] satisfies (GoalFlowOrder & { name: string })[])(
    "rejects ordering regression: $name",
    async (order) => {
      await expect(runGoalFlow(order).result).rejects.toThrow(/goal artifact postdated/);
    },
  );

  it("rejects a pre-continue DONE tied with the input despite a later confirmation", async () => {
    const { result } = runGoalFlow({
      deliveries: [{ at: 1000, text: goalDone }],
      edits: [{ messageIndex: 0, at: 1030, text: `${goalDone}: verified.` }],
      sessionCompletedAt: 1020,
    });
    await expect(result).rejects.toThrow(
      "goal continuation omitted its retained completion marker after continue",
    );
  });

  it.each(planningEvidenceFixtures)(
    "rejects stale prior-attempt planning evidence for $scenario.id",
    async (fixture) => {
      const currentSummary = {
        eventCursor: 8,
        ...(fixture.scenario.execution.runtime === "codex"
          ? {
              assistantMirrors: [
                { identity: "current-turn:assistant", text: fixture.outboundText },
              ],
            }
          : {}),
        successfulToolCallCounts: {},
      };
      const { readOptions, result } = runPlanningEvidenceFixture(fixture, currentSummary);

      await expect(result).rejects.toThrow(fixture.failureMessage);
      expect(readOptions).toEqual([{ allowEmpty: true }, { afterEventCursor: 7 }]);
    },
  );

  it("rejects reversed image colors even after a correct preview", async () => {
    const finalText = "blue, red";
    await expect(
      runLoadedScenarioFlow("image-understanding-attachment", {
        api: {
          imageUnderstandingLargePngBase64: "unused",
          normalizeLowercaseStringOrEmpty,
          readSessionTranscriptSummary: () => ({ finalText }),
        },
        onWaitForOutboundMessage: ({ state }) => {
          addQaFlowTestOutbound(state, "dm:qa-operator", "red, blue");
          addQaFlowTestOutbound(state, "dm:qa-operator", finalText);
        },
      }),
    ).rejects.toThrow("expected red on top and blue on the bottom, got: blue, red");
  });

  it("runs the canonical reaction lifecycle with target-bound actions", async () => {
    const state = createQaBusState();
    const actionTargets: unknown[] = [];
    const result = await runLoadedScenarioFlow("reaction-edit-delete", {
      state,
      api: {
        handleQaAction: async (params: {
          action: "delete" | "edit" | "react";
          args: Record<string, unknown>;
        }) => {
          actionTargets.push(params.args.to);
          const messageId = String(params.args.messageId);
          if (params.action === "react") {
            return state.reactToMessage({
              messageId,
              emoji: String(params.args.emoji),
            });
          }
          if (params.action === "edit") {
            return state.editMessage({
              messageId,
              text: String(params.args.text),
            });
          }
          return state.deleteMessage({ messageId });
        },
      },
    });

    expect(result.status).toBe("pass");
    expect(actionTargets).toEqual(["channel:qa-room", "channel:qa-room", "channel:qa-room"]);
  });

  it("fails when a flow calls a transport method the adapter does not implement", async () => {
    await expect(
      runLoadedScenarioFlow("channel-message-flows", {
        omitOutboundSequence: true,
      }),
    ).rejects.toThrow(
      'QA scenario "channel-message-flows" cannot run "waitForOutboundSequence": the active transport adapter does not implement this method.',
    );
  });

  it("loads bundled QA runtime modules through qaImport", async () => {
    const result = await runScenarioFlow({
      api: createImportApi("qa-fixture-import"),
      scenarioTitle: "qa-fixture-import",
      flow: {
        steps: [
          {
            name: "uses bundled fixture qaImport",
            actions: [
              {
                set: "plugin",
                value: {
                  expr: 'await qaImport("./codex-plugin.fixture.js")',
                },
              },
              {
                set: "artifacts",
                value: { expr: 'await qaImport("./suite-artifacts.js")' },
              },
              {
                set: "redaction",
                value: { expr: 'await qaImport("./gateway-log-redaction.js")' },
              },
              {
                assert: {
                  expr:
                    'typeof plugin.evaluateCodexPluginLifecycle === "function" && ' +
                    'typeof artifacts.publishQaSuiteArtifactFiles === "function" && ' +
                    'typeof redaction.redactQaGatewayDebugText === "function"',
                },
              },
            ],
            detailsExpr: '"loaded"',
          },
        ],
      },
    });

    expect(result.status).toBe("pass");
    expect(result.steps[0]?.details).toBe("loaded");
  });

  it("passes an imported QA skip error through to runScenario", async () => {
    const message = "known-harness-gap flow import skip";
    let receivedError: unknown;

    const result = await runScenarioFlow({
      api: createImportApi("qa-skip-import", async (_name, steps) => {
        try {
          await steps[0]?.run();
        } catch (error) {
          receivedError = error;
        }
        return {
          name: "qa-skip-import",
          status: "skip" as const,
          steps: [{ name: "throws imported skip", status: "skip" as const, details: message }],
          details: message,
        };
      }),
      scenarioTitle: "qa-skip-import",
      flow: {
        steps: [
          {
            name: "throws imported skip",
            actions: [
              {
                call: "qaImport",
                args: ["./errors.js"],
                saveAs: "qaErrors",
              },
              {
                throw: {
                  expr: `new qaErrors.QaSuiteScenarioSkipError(${JSON.stringify(message)})`,
                },
              },
            ],
          },
        ],
      },
    });

    expect(receivedError).toBeInstanceOf(QaSuiteScenarioSkipError);
    expect(receivedError).toMatchObject({
      name: "QaSuiteScenarioSkipError",
      message,
    });
    expect(result.status).toBe("skip");
    expect(result.details).toBe(message);
  });

  it.each([
    {
      scenarioId: "channel-chat-baseline",
      to: "channel:qa-room",
      text: "generic shared-channel reply without the required marker",
    },
  ])("rejects unmarked outbound replies for $scenarioId", async ({ scenarioId, to, text }) => {
    await expect(
      runLoadedScenarioFlow(scenarioId, {
        onWaitForOutboundMessage: ({ state }) => {
          addQaFlowTestOutbound(state, to, text);
        },
      }),
    ).rejects.toThrow("waiting for outbound marker");
  });

  it("rejects reconnect follow-up replies that replay the first marker", async () => {
    await expect(
      runLoadedScenarioFlow("qa-channel-reconnect-dedupe", {
        onWaitForOutboundMessage: ({ waitCount, state }) => {
          if (waitCount === 1) {
            addQaFlowTestOutbound(state, "group:qa-room", "RECONNECT-FIRST-OK");
            return;
          }
          addQaFlowTestOutbound(state, "group:qa-room", "RECONNECT-FIRST-OK");
        },
      }),
    ).rejects.toThrow("waiting for outbound marker");
  });

  it("rejects reconnect follow-up turns with extra unmarked outbound replies", async () => {
    await expect(
      runLoadedScenarioFlow("qa-channel-reconnect-dedupe", {
        onWaitForOutboundMessage: ({ waitCount, state }) => {
          if (waitCount === 1) {
            addQaFlowTestOutbound(state, "group:qa-room", "RECONNECT-FIRST-OK");
            return;
          }
          addQaFlowTestOutbound(state, "group:qa-room", "RECONNECT-SECOND-OK");
          addQaFlowTestOutbound(state, "group:qa-room", "unmarked duplicate delivery");
        },
      }),
    ).rejects.toThrow("exactly one marked post-restart reply");
  });

  it("waits through transient transcript states until the webchat reply is durable", async () => {
    let readCount = 0;
    const missingFile = Object.assign(new Error("transcript not written yet"), { code: "ENOENT" });
    const summaries = [
      missingFile,
      { finalText: "", hasDirectReplySelfMessage: false },
      { finalText: "WEBCHAT-DIRECT-REPLY-OK", hasDirectReplySelfMessage: false },
    ];

    const result = await runWebchatTranscriptWait(async () => {
      const summary = summaries[readCount];
      readCount += 1;
      if (summary instanceof Error) {
        throw summary;
      }
      if (!summary) {
        throw new Error("unexpected transcript read");
      }
      return summary;
    });

    expect(result.status).toBe("pass");
    expect(readCount).toBe(3);
  });
});

const scenarioId = "runtime-long-context-cache-stability";
const evidenceLine =
  "CACHE-FIXTURE-0050: stable tool-result evidence for prompt-cache reuse across long sessions.";

async function checkCacheEvidence(marker: string) {
  const scenario = readQaScenarioById(scenarioId);
  const actions = scenario.execution.flow?.steps[0]?.actions;
  const start =
    actions?.findIndex(
      (action) =>
        typeof action === "object" &&
        action !== null &&
        "set" in action &&
        action.set === "cappedReadOutputIndex",
    ) ?? -1;
  if (!actions || start < 0) {
    throw new Error("cache scenario has no evidence assertion");
  }
  const output = [evidenceLine, marker, "fixture tail"].join("\n");
  const flow: QaScenarioFlow = {
    steps: [
      {
        name: "checks actual capped read and follow-up evidence",
        actions: [
          {
            set: "debugRequests",
            value: [
              {
                plannedToolCallId: "read-1",
                plannedToolName: "read",
                plannedToolArgs: { path: "large-cache-fixture.txt" },
              },
              {
                toolOutputCallId: "read-1",
                toolOutput: output,
                allInputText: output,
              },
              {
                prompt: "Using the already-read large-cache-fixture.txt",
                allInputText: evidenceLine,
              },
            ],
          },
          ...actions.slice(start),
        ],
      },
    ],
  };
  return await runLoadedScenarioFlow(scenarioId, { flow, api: { env: { mock: {} } } });
}

describe("large read cache evidence", () => {
  it("accepts a native truncation marker without a shell warning prefix", async () => {
    await expect(checkCacheEvidence("…12345 chars truncated…")).resolves.toMatchObject({
      status: "pass",
    });
  });
});

function splitModelRef(ref: string) {
  const slash = ref.indexOf("/");
  return slash > 0 ? { provider: ref.slice(0, slash), model: ref.slice(slash + 1) } : null;
}

describe("live inbound voice talkback scenario", () => {
  it("reuses the spoken WAV fixture and ignores a deleted streaming preview", async () => {
    const state = createQaBusState();
    const expectedReply = "Matrix QA voice pre-flight OK.";

    const result = await runLoadedScenarioFlow("inbound-voice-talkback-live", {
      state,
      api: {
        env: {
          providerMode: "live-frontier",
          primaryModel: "openai/gpt-5.4",
          gateway: {
            runtimeEnv: {
              OPENAI_API_KEY: "test-openai-key",
            },
          },
        },
        splitModelRef,
        markGatewayLogCursor: () => 0,
        readGatewayLogs: () => "",
        resolveQaLiveTurnTimeoutMs: (_env: unknown, timeoutMs: number) => timeoutMs,
      },
      onWaitForOutboundMessage: ({ state: currentState }) => {
        const preview = addQaFlowTestOutbound(
          currentState,
          "dm:qa-live-voice-talkback",
          expectedReply,
        );
        currentState.deleteMessage({
          accountId: "qa-channel",
          messageId: preview.id,
        });
        addQaFlowTestOutbound(currentState, "dm:qa-live-voice-talkback", expectedReply);
      },
    });

    expect(result.status).toBe("pass");
    const inbound = state.getSnapshot().messages.find((message) => message.direction === "inbound");
    const audioBase64 = inbound?.attachments?.[0]?.contentBase64;
    expect(audioBase64).toBeTruthy();
    const audio = Buffer.from(audioBase64 ?? "", "base64");
    expect(audio.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(audio).toHaveLength(54_238);
    expect(createHash("sha256").update(audio).digest("hex")).toBe(
      "14f4c287682e7762cb17debd99b5126fcb43c875f8a225953ffc71295e6a71cb",
    );
    const outbound = state
      .getSnapshot()
      .messages.filter((message) => message.direction === "outbound");
    expect(outbound).toHaveLength(2);
    expect(outbound.map((message) => message.deleted === true)).toEqual([true, false]);
    expect(outbound.filter((message) => !message.deleted).map((message) => message.text)).toEqual([
      expectedReply,
    ]);
  });
});
