import { expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { makeCronReceiptJob } from "../../cron/store/run-receipt-store.test-support.js";
import { resolveMessageActionTurnAuthorization } from "../../gateway/message-action-turn-capability.js";
import { prepareReplyTurnExecution, readRunReplyOrigin } from "./agent-runner-admission.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import { createTestFollowupRun } from "./agent-runner.test-fixtures.js";

function createScheduledTurnParams(params: {
  sessionEntry?: SessionEntry;
  reportTo: string;
  job: ReturnType<typeof makeCronReceiptJob> & {
    payload: { kind: "agentTurn"; message: string; toolsAllow: string[] };
    delivery: { mode: "announce"; channel: "telegram"; to: string };
    scheduledToolPolicy: { version: 1; mode: "trusted" };
  };
  occurrence: Awaited<ReturnType<typeof admitScheduledOccurrence>>;
}): AgentTurnParams {
  const base = createTestFollowupRun({
    config: {},
    agentId: "main",
    agentAccountId: "work",
    sessionId: "sess-1",
    sessionKey: "agent:main:main",
    scheduledAutomation: {
      job: params.job,
      occurrence: params.occurrence,
      admissionSource: "operator-schedule",
      deliveryAttemptFence: {
        prepare: async () => {},
        beforeAttempt: async () => {},
        assertCurrent: () => {},
      },
      assertCurrent: () => {},
    },
    scheduledToolPolicy: params.job.scheduledToolPolicy,
  });
  return {
    commandBody: "check",
    followupRun: base,
    sessionCtx: {
      OriginatingChannel: "telegram",
      OriginatingTo: params.reportTo,
      AccountId: "work",
    },
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    sessionKey: "agent:main:main",
    resolvedVerboseLevel: "off",
    typingSignals: {} as AgentTurnParams["typingSignals"],
    blockReplyPipeline: null,
    applyReplyToMode: (payload) => payload,
    shouldEmitToolResult: () => false,
    shouldEmitToolOutput: () => false,
    pendingToolTasks: new Set(),
    getActiveSessionEntry: () => params.sessionEntry,
  };
}

it("records the chat conversation a run's reply goes to", () => {
  expect(
    readRunReplyOrigin({
      OriginatingChannel: "slack",
      AccountId: "work",
      OriginatingTo: "user:U1",
    }),
  ).toEqual({ replyOrigin: { channel: "slack", accountId: "work", to: "user:U1" } });
});

it("records none for a Control UI turn", () => {
  expect(readRunReplyOrigin({ OriginatingChannel: "webchat", Surface: "webchat" })).toEqual({});
  expect(readRunReplyOrigin({ Surface: "webchat" })).toEqual({});
});

const capturedTelegramEntry = {
  sessionId: "sess-1",
  updatedAt: 1,
  delivery: {
    kind: "external",
    context: { channel: "telegram", to: "1001", accountId: "work" },
    origin: {},
  },
} as SessionEntry;

const outboundTelegramEntry = (inboundDeliveryContext: SessionEntry["inboundDeliveryContext"]) =>
  ({
    sessionId: "sess-1",
    updatedAt: 2,
    delivery: {
      kind: "external",
      context: { channel: "telegram", to: "1002", accountId: "work" },
      origin: { provider: "telegram", to: "1002", accountId: "work" },
    },
    inboundDeliveryContext,
  }) as SessionEntry;

const expectedCapturedConversation = {
  accountId: "work",
  toolContext: expect.objectContaining({
    currentChannelProvider: "telegram",
    currentChannelId: "1001",
  }),
};

it.each([
  {
    name: "uses the run session's captured conversation when reporting to the same chat",
    reportTo: "1001",
    sessionEntry: capturedTelegramEntry,
    expected: expectedCapturedConversation,
  },
  {
    name: "keeps the run session's captured conversation when the job reports to a different chat",
    reportTo: "1002",
    sessionEntry: capturedTelegramEntry,
    expected: expectedCapturedConversation,
  },
  {
    name: "keeps the preserved inbound conversation after an outbound report overwrote last route",
    reportTo: "1002",
    sessionEntry: outboundTelegramEntry({
      channel: "telegram",
      to: "1001",
      accountId: "work",
      chatType: "direct",
    }),
    expected: expectedCapturedConversation,
  },
  {
    name: "omits runConversation when only an outbound report has ever set the session route",
    reportTo: "1002",
    sessionEntry: outboundTelegramEntry(null),
    expected: undefined,
  },
  {
    name: "omits runConversation when the run session has no captured external chat",
    reportTo: "1002",
    sessionEntry: undefined,
    expected: undefined,
  },
])("$name", async ({ reportTo, sessionEntry, expected }) => {
  const cfg = {};
  const scheduledToolPolicy = { version: 1, mode: "trusted" } as const;
  const job = {
    ...makeCronReceiptJob("run-conversation-wiring", "main"),
    payload: { kind: "agentTurn" as const, message: "check", toolsAllow: ["message"] },
    delivery: { mode: "announce" as const, channel: "telegram" as const, to: reportTo },
    scheduledToolPolicy,
  };
  const occurrence = await admitScheduledOccurrence({ cfg, job, agentId: "main", trigger: "cron" });
  const params = createScheduledTurnParams({ sessionEntry, reportTo, job, occurrence });

  const execution = await prepareReplyTurnExecution(params, "run-conversation-test");
  try {
    expect(execution.scheduledMessageActionTurnCapability).toBeDefined();
    const auth = resolveMessageActionTurnAuthorization({
      token: execution.scheduledMessageActionTurnCapability,
      agentId: "main",
      runId: "run-conversation-test",
      sessionKey: "agent:main:main",
      sessionId: "sess-1",
    });
    expect(auth?.toolContext).toBeUndefined();
    expect(auth?.runConversation).toEqual(expected);
  } finally {
    await execution.close();
  }
});
