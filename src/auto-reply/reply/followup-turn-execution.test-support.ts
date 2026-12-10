import assert from "node:assert/strict";
import { vi } from "vitest";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import type { FollowupRun } from "./queue/types.js";
import type { AdmittedFollowupTurn } from "./reply-turn-admission.types.js";
import { createMockReplyOperation, createMockTypingController } from "./test-helpers.js";

const followupTurnTestState = vi.hoisted(() => ({
  execute: vi.fn(),
}));

vi.mock("./agent-runner-execution.js", () => ({
  executeAgentTurn: (...args: unknown[]) => followupTurnTestState.execute(...args),
}));

// mock-isolation: Forward the real persistence owners without loading the unrelated accessor barrel graph.
vi.mock("../../config/sessions/session-accessor.js", async () => {
  const { bindSessionPendingInputSources, withSessionPendingInputPersistence } =
    await import("../../config/sessions/session-accessor.pending-inputs.js");
  const { loadSessionEntry, patchSessionEntryTarget, replaceSessionEntry } =
    await import("../../config/sessions/session-accessor.sqlite-entry.js");
  const { persistSessionTranscriptTurn } =
    await import("../../config/sessions/session-accessor.transcript-turn.js");
  return {
    bindSessionPendingInputSources,
    loadSessionEntry,
    patchSessionEntryTarget,
    persistSessionTranscriptTurn,
    replaceSessionEntry,
    withSessionPendingInputPersistence,
  };
});

const { executeFollowupTurn } = await import("./followup-turn-execution.js");

export const executeFollowupTurnForTest = executeFollowupTurn;

export function getFollowupTurnTestState() {
  return followupTurnTestState;
}

export function createFollowupTurnTestTurn(
  overrides: Partial<AdmittedFollowupTurn> = {},
): AdmittedFollowupTurn {
  return {
    runId: "run-1",
    queued: {
      prompt: "queued prompt",
      transcriptPrompt: "queued transcript",
      enqueuedAt: 1,
      messageId: "message-1",
      originatingChannel: "discord",
      originatingTo: "channel:C1",
      originatingThreadId: "thread-1",
      originatingAccountId: "acct-1",
      originatingChatType: "group",
      media: [{ kind: "audio", contentType: "audio/ogg" }],
      run: {
        agentId: "agent",
        agentDir: "/tmp/agent",
        sessionId: "session",
        sessionKey: "main",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        provider: "anthropic",
        model: "claude",
        messageProvider: "slack",
        senderId: "user-1",
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    },
    operation: createMockReplyOperation().replyOperation,
    config: {},
    session: {
      kind: "session",
      key: "main",
      current: () => ({ sessionId: "session", updatedAt: 1, verboseLevel: "on" }),
      publish: () => undefined,
    },
    sendPolicy: "allow",
    preflightCompactionApplied: false,
    ...overrides,
  };
}

export async function executeQueuedFollowupTurnForTest(
  queued: FollowupRun,
  opts?: InternalGetReplyOptions,
) {
  const { prepareReplyAgentTurn } = await import("./reply-agent-turn-preparation.js");
  const defaults = {
    typing: createMockTypingController(),
    typingMode: "never" as const,
    defaultModel: "claude",
    opts,
  };
  const admission = await prepareReplyAgentTurn({ queued, defaults });
  assert(admission.kind === "admitted", "Expected queued owner admission");
  const { turn } = admission;
  try {
    return await executeFollowupTurn({
      turn,
      defaults,
      onToolResult: async () => {},
      onCompactionNoticePayload: async () => {},
    });
  } finally {
    try {
      await turn.releaseSourceAdmission?.();
    } finally {
      turn.operation.complete();
      await turn.operation.ownerSettlement;
    }
  }
}

export function resetFollowupTurnTestState() {
  vi.clearAllMocks();
  followupTurnTestState.execute.mockResolvedValue({
    runId: "run-1",
    outcome: { kind: "rejected", payload: { text: "done" } },
  });
}
