import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  emptyAssistant,
  expectComplete,
  resolveTerminal,
  textAssistant,
} from "../../agents/embedded-agent-runner/run/terminal-resolution.test-support.js";
import * as subagentProgress from "../../agents/subagents/registry/subagent-progress-draft.js";
import { SubagentRegistryWriteError } from "../../agents/subagents/registry/subagent-registry-persistence.js";
import type * as SubagentRegistry from "../../agents/subagents/registry/subagent-registry.js";
import { makeEmbeddedRunnerAttempt } from "../../agents/test-helpers/embedded-agent-runner-e2e-fixtures.js";
import type { ProgressContinuationCapability } from "../../channels/progress-continuation.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import {
  REALTIME_VOICE_AGENT_CONSULT_HANDOFF_TEXT,
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
} from "../../talk/agent-consult-tool.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import { markAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";
import { accountAgentTurn } from "./agent-runner-result-accounting.js";
import { createTestFinalizationContext } from "./agent-runner-result-accounting.persistence.test-support.js";
import { prepareReplyAgentPayloads } from "./agent-runner-result-payloads.js";
import type { FinalizeReplyAgentRunInput } from "./agent-runner-result.types.js";
import { resolveFollowupDeliveryDecision } from "./followup-delivery.js";
import { createTurn } from "./followup-delivery.test-helpers.js";
import type { PendingContinuationSettlement } from "./get-reply.types.js";
import { createMockFollowupRun } from "./test-helpers.js";
vi.mock("../../agents/subagents/registry/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SubagentRegistry>()),
  settleRequesterAfterSessionSpawns: settleRequester,
}));
const settleRequester = vi.hoisted(() =>
  vi.fn<typeof SubagentRegistry.settleRequesterAfterSessionSpawns>(async () => true),
);

const runId = "waiting-progress-run";
type ResultMeta = FinalizeReplyAgentRunInput["execution"]["result"]["meta"];
let context: FinalizeReplyAgentRunInput;
let result: FinalizeReplyAgentRunInput["execution"]["result"];
const pending = vi.fn<(settlement?: PendingContinuationSettlement) => void>();

function createContext(meta: Partial<ResultMeta> = { yielded: true }): FinalizeReplyAgentRunInput {
  const sessionKey = "agent:main:waiting-progress";
  const followupRun = createMockFollowupRun({
    originatingChannel: "discord",
    run: { sessionKey, messageProvider: "discord", terminalReplyExpectation: "required" },
  });
  const replyOperation = createReplyOperation({
    sessionKey,
    sessionId: followupRun.run.sessionId,
    resetTriggered: false,
  });
  onTestFinished(() => replyOperation.complete());
  const base = createTestFinalizationContext(followupRun, replyOperation);
  return {
    ...base,
    activeSessionStore: undefined,
    cfg: {},
    replyToChannel: "discord",
    execution: {
      ...base.execution,
      result: {
        payloads: [],
        meta: { durationMs: 0, ...meta },
        acceptedSessionSpawns: [
          {
            runId: "child",
            childSessionKey: "agent:main:subagent:c",
            expectsCompletionMessage: true,
          },
        ],
      },
    },
    runId,
    sessionCtx: { Provider: "discord", Surface: "discord", To: "channel:C1" },
  };
}

function captureContinuation() {
  context.opts = { onPendingContinuation: pending };
}

function expectYielded(...values: boolean[]) {
  expect(settleRequester.mock.calls.map(([params]) => params.requesterYielded)).toEqual(values);
}

async function prepareContinuation(meta: Partial<ResultMeta> = { continuationPending: true }) {
  result.meta = { durationMs: 0, ...meta };
  captureContinuation();
  expect(await prepare()).toEqual([]);
  return expectDefined(pending.mock.calls[0]?.[0], "continuation settlement");
}

async function prepare(lane: "ordinary" | "queued" = "ordinary") {
  const accounting = await accountAgentTurn(context);
  if (lane === "ordinary") {
    const prepared = await prepareReplyAgentPayloads({ context, accounting });
    return prepared.kind === "continue"
      ? prepared.guardedReplyPayloads
      : prepared.value
        ? [prepared.value]
        : [];
  }
  const turn = createTurn({
    runId,
    queued: context.followupRun,
    operation: context.replyOperation,
    config: context.cfg,
    session: {
      kind: "session",
      key: expectDefined(context.followupRun.run.sessionKey, "queued requester session"),
      current: () => undefined,
      publish: () => undefined,
    },
  });
  const decision = await resolveFollowupDeliveryDecision({
    turn,
    execution: { runId, outcome: context.execution },
    accounting,
    opts: context.opts,
  });
  return decision.kind === "deliver" ? decision.payloads : [];
}

beforeEach(() => {
  context = createContext();
  result = context.execution.result;
  pending.mockReset();
  settleRequester.mockReset().mockImplementation(async (params) => {
    params.assertCurrent?.();
    await Promise.resolve();
    params.assertCurrent?.();
    return true;
  });
});

it("delivers an ordinary terminal failure", async () => {
  result.meta = { durationMs: 0 };
  result.acceptedSessionSpawns = undefined;
  context.execution = {
    ...context.execution,
    status: "failed",
    terminalFailurePayload: markAgentRunFailureReplyPayload({ text: "Terminal failure" }),
  };
  expect(await prepare()).toMatchObject([{ text: "Terminal failure", isError: true }]);
});

const blockedText = "Blocked by before_agent_run policy";
it.each([
  ["silent", { terminalReply: { disposition: "silent" } }, true],
  ["message-tool sentinel", { finalAssistantRawText: "NO_REPLY" }, true],
  [
    "hook block",
    {
      livenessState: "blocked",
      finalAssistantRawText: blockedText,
      error: { kind: "hook_block", message: blockedText },
    },
    false,
  ],
] as const)("captures only model text: %s", async (kind, meta, optional) => {
  result.meta = { durationMs: 0, ...meta };
  const onRawLlmResponse = vi.fn();
  context.opts = { onRawLlmResponse };
  if (optional) {
    context.followupRun.run.terminalReplyExpectation = "optional";
    result.acceptedSessionSpawns = undefined;
  }
  if (kind === "message-tool sentinel") {
    result.messagingToolSourceReplyPayloads = [
      { text: "delivered by message tool", sourceReplyFinal: true },
    ];
  }
  const payloads = await prepare();
  if (optional) {
    expect(payloads).toEqual([]);
  }
  expect(onRawLlmResponse.mock.calls).toEqual(
    kind === "message-tool sentinel" ? [["NO_REPLY"]] : [],
  );
});

describe.each(["ordinary", "queued"] as const)("%s waiting status delivery", (lane) => {
  it("keeps pending work when the silent progress callback rejects", async () => {
    result.meta = { durationMs: 0, continuationPending: true };
    const adoptContinuationProgressDraft = vi.fn(async () => {
      throw new Error("preview unavailable");
    });
    context.opts = { onPendingContinuation: pending, adoptContinuationProgressDraft };
    expect(await prepare(lane)).toEqual([]);
    if (lane === "ordinary") {
      const settlement = expectDefined(pending.mock.calls[0]?.[0], "continuation settlement");
      await settlement.settle(true);
      expectYielded(true);
    }
    expect(adoptContinuationProgressDraft).toHaveBeenCalledOnce();
    expect(context.replyOperation.result?.kind).not.toBe("failed");
  });

  it.each(["required", "optional"] as const)(
    "honors %s waiting replies without newly spawned children",
    async (expectation) => {
      result.acceptedSessionSpawns = [];
      result.meta.yieldAcknowledgment = "The existing task is still running.";
      context.followupRun.run.terminalReplyExpectation = expectation;
      captureContinuation();

      const payloads = await prepare(lane);

      expect(payloads.map((payload) => payload.text)).toEqual(
        expectation === "required" ? ["The existing task is still running."] : [],
      );
      expect(settleRequester).not.toHaveBeenCalled();
    },
  );

  it.each([
    "explicit acknowledgment",
    "visible final",
    "visible final without acknowledgment",
    "optional turn",
    "delivered message",
  ])("selects waiting status for %s", async (selection) => {
    if (selection === "explicit acknowledgment" || selection.startsWith("visible final")) {
      captureContinuation();
    }
    const selected = { text: `${selection} selected` };
    const adoptContinuationProgressDraft = vi.fn(() => false);
    if (selection === "optional turn") {
      context.followupRun.run.terminalReplyExpectation = "optional";
    } else if (selection === "delivered message") {
      result.didDeliverSourceReplyViaMessageTool = true;
    } else if (selection === "explicit acknowledgment") {
      result.meta.yieldAcknowledgment = ` ${selected.text} `;
      result.payloads = [{ text: "Private plan", isReasoning: true }];
      if (lane === "queued") {
        context.followupRun.originatingChatType = "group";
        context.followupRun.run.sourceReplyDeliveryMode = "message_tool_only";
        result.payloads.push({ text: "Private partial output" });
      }
    } else {
      result.meta.yieldAcknowledgment =
        selection === "visible final" ? "Still waiting." : undefined;
      result.payloads = [selected];
      context.opts = { ...context.opts, adoptContinuationProgressDraft };
    }
    const payloads = await prepare(lane);
    if (selection === "optional turn" || selection === "delivered message") {
      expect(payloads).toEqual([]);
      return;
    }
    expect(payloads.map((payload) => payload.text)).toEqual([selected.text]);
    if (selection.startsWith("visible final")) {
      expect(adoptContinuationProgressDraft).not.toHaveBeenCalled();
    }
    if (selection === "explicit acknowledgment") {
      expect(getReplyPayloadMetadata(payloads[0] ?? {})).toMatchObject({
        continuationStatus: true,
        deliverDespiteSourceReplySuppression: true,
      });
      if (lane === "ordinary") {
        expect(pending.mock.calls).toEqual([[]]);
      }
    }
  });
});

it.each([true, false])("settles once after delivery=%s", async (delivered) => {
  let armed = false;
  const accept = vi
    .spyOn(subagentProgress, "adoptSubagentProgressDraft")
    .mockImplementation(() => armed);
  onTestFinished(() => accept.mockRestore());
  settleRequester.mockImplementationOnce(async (params) => {
    armed = params.requesterYielded;
    return true;
  });
  const draft = { push: () => {}, retire: () => {} };
  const adoptContinuationProgressDraft = vi.fn((adopt: ProgressContinuationCapability["adopt"]) =>
    adopt(draft),
  );
  result.meta = { durationMs: 0, continuationPending: true, yieldAcknowledgment: " " };
  context.opts = { onPendingContinuation: pending, adoptContinuationProgressDraft };
  context.execution.directBlockDeliveries = [
    { payload: { text: "Unpublished draft" }, outcome: "delivered-not-visible", pending: true },
  ];

  expect(await prepare()).toEqual([]);
  expect(adoptContinuationProgressDraft).not.toHaveBeenCalled();
  expectYielded();
  expect(pending).toHaveBeenCalledOnce();
  const settlement = expectDefined(pending.mock.calls[0]?.[0], "continuation settlement");
  await Promise.all([settlement.settle(delivered), settlement.settle(!delivered)]);
  expectYielded(delivered);
  await settlement.settle(!delivered);
  expectYielded(delivered);
  expect(adoptContinuationProgressDraft).toHaveBeenCalledTimes(delivered ? 1 : 0);
  if (delivered) {
    expect(adoptContinuationProgressDraft).toHaveReturnedWith(true);
  }
});

it.each(["ordinary", "queued"] as const)(
  "keeps unauthored %s result-required status silent",
  async (lane) => {
    result.meta = { durationMs: 0, continuationPending: true };
    context.followupRun.run.terminalReplyExpectation = "result-required";

    expect(await prepare(lane)).toEqual([]);
  },
);

it.each([
  { lane: "ordinary" as const, turnKind: "visible" as const, ending: "empty" as const },
  { lane: "ordinary" as const, turnKind: "visible" as const, ending: "silent" as const },
  { lane: "queued" as const, turnKind: "queued_followup" as const, ending: "empty" as const },
  { lane: "queued" as const, turnKind: "queued_followup" as const, ending: "silent" as const },
])(
  "acknowledges an unauthored $lane Talk consult continuation ($ending)",
  async ({ lane, turnKind, ending }) => {
    const inputProvenance = {
      kind: "internal_system" as const,
      sourceTool: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
    };
    context.replyOperation.complete();
    const operation = createReplyOperation({
      sessionKey: expectDefined(context.followupRun.run.sessionKey, "Talk consult session"),
      sessionId: context.followupRun.run.sessionId,
      resetTriggered: false,
      turnKind,
    });
    onTestFinished(() => operation.complete());
    const assistant = ending === "silent" ? textAssistant(SILENT_REPLY_TOKEN) : emptyAssistant();
    const resolved = await resolveTerminal({
      attempt: makeEmbeddedRunnerAttempt({
        assistantTexts: ending === "silent" ? [SILENT_REPLY_TOKEN] : [],
        lastAssistant: assistant,
        currentAttemptAssistant: assistant,
        acceptedSessionSpawns: [
          {
            runId: "child",
            childSessionKey: "agent:main:subagent:c",
            expectsCompletionMessage: true,
          },
        ],
      }),
      runParams: {
        replyOperation: operation,
        terminalReplyExpectation: "result-required",
        inputProvenance,
      },
    });
    expectComplete(resolved);
    expect(resolved.result.meta.continuationPending).toBe(true);
    expect(resolved.result.meta.error).toBeUndefined();

    context.replyOperation = operation;
    context.followupRun.run.terminalReplyExpectation = "result-required";
    context.followupRun.run.inputProvenance = inputProvenance;
    context.execution.result = {
      ...resolved.result,
      payloads: resolved.result.payloads ?? [],
      acceptedSessionSpawns: [
        {
          runId: "child",
          childSessionKey: "agent:main:subagent:c",
          expectsCompletionMessage: true,
        },
      ],
    };

    const payloads = await prepare(lane);

    expect(payloads.map((payload) => payload.text)).toEqual([
      REALTIME_VOICE_AGENT_CONSULT_HANDOFF_TEXT,
    ]);
    expect(getReplyPayloadMetadata(payloads[0] ?? {})).toMatchObject({
      continuationStatus: true,
      deliverDespiteSourceReplySuppression: true,
    });
    expect(operation.result?.kind).not.toBe("failed");
  },
);

it("prefers an explicit yield acknowledgment over the default Talk consult handoff text", async () => {
  result.meta = {
    durationMs: 0,
    yielded: true,
    yieldAcknowledgment: "Handed off to a helper.",
  };
  context.followupRun.run.terminalReplyExpectation = "result-required";
  context.followupRun.run.inputProvenance = {
    kind: "internal_system",
    sourceTool: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  };

  const payloads = await prepare("ordinary");

  expect(payloads.map((payload) => payload.text)).toEqual(["Handed off to a helper."]);
});

it.each(["delivered", "cancelled", "aborted"] as const)(
  "settles silent children after %s",
  async (outcome) => {
    const settlement = await prepareContinuation({
      continuationPending: true,
      finalAssistantRawText: "NO_REPLY",
      terminalReply: { disposition: "silent" },
    });
    if (outcome === "aborted") {
      expect(context.replyOperation.abortByUser()).toBe(true);
    }
    await settlement.settle(outcome !== "cancelled");
    expectYielded(outcome === "delivered");
  },
);

it.each(["refusal", "persistence failure"] as const)(
  "releases continuation after %s",
  async (failure) => {
    const settlement = await prepareContinuation();
    settleRequester.mockImplementationOnce(async () => {
      if (failure === "persistence failure") {
        throw new Error("native settlement persistence failed");
      }
      return false;
    });

    await expect(Promise.all([settlement.settle(true), settlement.settle(true)])).rejects.toThrow(
      failure === "persistence failure"
        ? "native settlement persistence failed"
        : "accepted continuation children could not transfer terminal delivery",
    );
    expectYielded(true);

    await settlement.settle(false);
    expectYielded(true, false);
    await settlement.settle(true);
    expectYielded(true, false);
  },
);

it.each(["committed", "unknown"] as const)(
  "retains %s settlement through compensation",
  async (outcome) => {
    const settlement = await prepareContinuation();
    const failure = new SubagentRegistryWriteError(
      outcome,
      new Error("native outcome retained"),
      outcome === "committed" ? "published" : undefined,
    );
    settleRequester.mockRejectedValueOnce(failure);
    const first = settlement.settle(true);
    await expect(first).rejects.toBe(failure);
    const compensation = settlement.settle(false);
    expect(compensation).toBe(first);
    await expect(compensation).rejects.toBe(failure);
    expectYielded(true);
  },
);

it.each(["replacement", "rebound key", "rebound session", "retained abort"] as const)(
  "fences captured outbox settlement after %s",
  async (change) => {
    const settlement = await prepareContinuation();
    const operation = context.replyOperation;
    if (change === "replacement") {
      operation.complete();
      const replacement = createReplyOperation({
        sessionKey: operation.key,
        sessionId: operation.sessionId,
        resetTriggered: false,
      });
      onTestFinished(() => replacement.complete());
    } else if (change === "rebound key") {
      operation.updateSessionKey("agent:main:rebound-outbox");
    } else if (change === "rebound session") {
      operation.updateSessionId("rebound-outbox-session");
    } else {
      expect(operation.abortByUser()).toBe(true);
    }
    if (change === "retained abort") {
      await settlement.settle(false);
      expectYielded(false);
    } else {
      await expect(settlement.settle(false)).rejects.toThrow("original reply operation");
      expectYielded();
    }
  },
);
