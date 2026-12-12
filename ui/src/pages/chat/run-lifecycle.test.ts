// @vitest-environment node
// Control UI tests cover run lifecycle behavior.
import { describe, expect, it, vi } from "vitest";
import type { SessionsListResult } from "../../api/types.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import {
  createGatewayHarness,
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import {
  reconcileChatRunFromCurrentSessionRow,
  reconcileChatRunFromSessionRow,
  reconcileChatRunLifecycle,
  reconcileChatRunAfterSessionStatePublication,
} from "./run-lifecycle.ts";
import { buildToolStreamIdentity } from "./tool-stream-identity.ts";

const CHAT_RUN_STATUS_TOAST_DURATION_MS = 5_000;

type ReconcileHost = Parameters<typeof reconcileChatRunFromCurrentSessionRow>[0];
type TestRow = {
  key: string;
  hasActiveRun?: boolean;
  hasActiveSubagentRun?: boolean;
  activeRunIds?: string[];
  status?: string;
  lastRunId?: string;
  lastRunError?: string;
  startedAt?: number;
};

function makeSessionsResult(rows: TestRow[]): SessionsListResult {
  return { sessions: rows } as unknown as SessionsListResult;
}

function makeHost(over: Partial<ReconcileHost> = {}): ReconcileHost {
  return {
    sessionKey: "s1",
    chatRunId: null,
    chatStream: null,
    chatStreamSegments: [],
    chatToolMessages: [],
    toolStreamById: new Map(),
    toolStreamOrder: [],
    sessionsResult: makeSessionsResult([
      { key: "s1", hasActiveRun: true, activeRunIds: ["r1"], status: "running" },
    ]),
    ...over,
  };
}

type LocalTerminalReconcile = NonNullable<ReconcileHost["lastLocalTerminalReconcile"]>;

function makeLocalTerminalReconcile(
  overrides: Partial<LocalTerminalReconcile> = {},
): LocalTerminalReconcile {
  return {
    sessionKey: "s1",
    runId: "r1",
    phase: "done",
    sessionStatus: "done",
    ...overrides,
  };
}

function rowActive(host: ReconcileHost): boolean {
  const row = host.sessionsResult?.sessions.find((r) => r.key === host.sessionKey);
  return Boolean(row && isSessionRunStateActive(row));
}

function completeLocalRun(host: ReconcileHost, publishRunStatus = true) {
  reconcileChatRunLifecycle(host, {
    outcome: "done",
    sessionStatus: "done",
    runId: "r1",
    sessionKey: "s1",
    clearLocalRun: true,
    armLocalTerminalReconcile: true,
    publishRunStatus,
  });
  if (!host.lastLocalTerminalReconcile) {
    throw new Error("Expected local terminal reconciliation to be armed");
  }
}

describe("reconcileChatRunFromSessionRow transient projections", () => {
  it.each(["done", "interrupted"] as const)(
    "retires only the terminal run's live tail while retaining captured partials (%s)",
    (outcome) => {
      const host = makeHost({ chatRunId: "r1" });
      for (const runId of ["r1", "r2"]) {
        const liveOutput = { text: `latest ${runId}`, omittedChars: 12_000 };
        const identity = buildToolStreamIdentity(runId, "command");
        const message = {
          content: [{ type: "toolresult", name: "exec", text: "older captured output" }],
          __openclawToolStreamLiveOutput: liveOutput,
        };
        host.toolStreamById.set(identity, {
          toolCallId: "command",
          runId,
          name: "exec",
          startedAt: 1,
          receivedAt: 1,
          output: "captured beginning",
          liveOutput,
          message,
          messageDirty: runId === "r1",
        });
        host.toolStreamOrder.push(identity);
      }
      const siblingMessage = host.toolStreamById.get(
        buildToolStreamIdentity("r2", "command"),
      )?.message;
      reconcileChatRunLifecycle(host, { outcome, runId: "r1", clearLocalRun: true });
      const terminal = host.toolStreamById.get(buildToolStreamIdentity("r1", "command"));
      expect(terminal?.liveOutput).toBeUndefined();
      expect(host.chatToolMessages[0]?.content).toContainEqual({
        type: "toolresult",
        name: "exec",
        text: "captured beginning",
      });
      expect(host.chatToolMessages[0]).not.toHaveProperty("__openclawToolStreamLiveOutput");
      expect(terminal?.output).toBe("captured beginning");
      expect(host.chatToolMessages[1]).toBe(siblingMessage);
      expect(host.chatToolMessages[1]?.["__openclawToolStreamLiveOutput"]).toEqual({
        text: "latest r2",
        omittedChars: 12_000,
      });
    },
  );

  it("clears only the terminal run's tool stream", () => {
    const runId = "r1";
    const siblingRunId = "r2";
    const toolIdentity = buildToolStreamIdentity(runId, "tool-1");
    const siblingToolIdentity = buildToolStreamIdentity(siblingRunId, "tool-2");
    const toolMessage = { role: "assistant", runId, toolCallId: "tool-1" };
    const siblingToolMessage = {
      role: "assistant",
      runId: siblingRunId,
      toolCallId: "tool-2",
    };
    const host = makeHost({
      chatRunId: runId,
      chatStream: "Final reply",
      chatStreamSegments: [
        { text: "run one", ts: 1, runId },
        { text: "run two", ts: 2, runId: siblingRunId },
      ],
      chatToolMessages: [toolMessage, siblingToolMessage],
      toolStreamById: new Map([
        [
          toolIdentity,
          {
            message: toolMessage,
            name: "exec",
            receivedAt: 1,
            runId,
            startedAt: 1,
            toolCallId: "tool-1",
          },
        ],
        [
          siblingToolIdentity,
          {
            message: siblingToolMessage,
            name: "read",
            receivedAt: 2,
            runId: siblingRunId,
            startedAt: 2,
            toolCallId: "tool-2",
          },
        ],
      ]),
      toolStreamOrder: [toolIdentity, siblingToolIdentity],
      toolStreamSyncTimer: null,
      knownAgentRunIds: new Set([runId, siblingRunId]),
      waitingApprovalStatuses: new Map([
        ["approval-1", { approvalId: "approval-1", toolCallId: "tool-1", runId }],
        ["approval-2", { approvalId: "approval-2", toolCallId: "tool-2", runId: siblingRunId }],
      ]),
    });

    expect(
      reconcileChatRunFromSessionRow(host, {
        key: "s1",
        kind: "direct",
        updatedAt: 2,
        hasActiveRun: false,
        status: "done",
      }),
    ).toBe(true);

    expect(host.chatStreamSegments).toEqual([{ text: "run two", ts: 2, runId: siblingRunId }]);
    expect(host.chatToolMessages).toEqual([siblingToolMessage]);
    expect(host.toolStreamById?.has(toolIdentity)).toBe(false);
    expect(host.toolStreamById?.has(siblingToolIdentity)).toBe(true);
    expect(host.toolStreamOrder).toEqual([siblingToolIdentity]);
    expect(host.knownAgentRunIds).toEqual(new Set([siblingRunId]));
    expect([...host.waitingApprovalStatuses!.keys()]).toEqual(["approval-2"]);
  });
});

describe("reconcileChatRunFromCurrentSessionRow stale-active suppression (#87875)", () => {
  it("keeps a local run active when the gateway registry overrides a terminal snapshot", () => {
    const host = makeHost({
      chatRunId: "run-before-finalize",
      chatStream: "final answer",
    });

    expect(
      reconcileChatRunFromSessionRow(host, {
        key: "s1",
        kind: "direct",
        updatedAt: 1,
        hasActiveRun: true,
        status: "done",
      }),
    ).toBe(false);
    expect(host.chatRunId).toBe("run-before-finalize");
    expect(host.chatStream).toBe("final answer");
  });

  it("honors an explicit inactive run when the status is stale", () => {
    const host = makeHost({
      chatRunId: "run-before-terminal-event",
      chatStream: "final answer",
      sessionsResult: makeSessionsResult([
        {
          key: "s1",
          hasActiveRun: true,
          activeRunIds: ["run-before-terminal-event"],
          status: "running",
        },
      ]),
    });

    expect(
      reconcileChatRunFromSessionRow(host, {
        key: "s1",
        kind: "direct",
        updatedAt: 1,
        hasActiveRun: false,
        status: "running",
      }),
    ).toBe(true);
    expect(host.chatRunId).toBeNull();
    expect(host.chatStream).toBeNull();
    expect(rowActive(host)).toBe(false);
  });

  it("suppresses a stale completed run published under an equivalent alias", () => {
    const host = makeHost({
      sessionKey: "main",
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender" },
      sessionsResult: makeSessionsResult([
        {
          key: "agent:main:main",
          hasActiveRun: true,
          activeRunIds: ["r1"],
          status: "running",
        },
      ]),
      lastLocalTerminalReconcile: makeLocalTerminalReconcile({ sessionKey: "main" }),
    });

    expect(reconcileChatRunFromCurrentSessionRow(host)).toBe(true);
    expect(isSessionRunStateActive(host.sessionsResult?.sessions[0] ?? {})).toBe(false);
  });

  it("retains the completed run identity while the session row is unavailable", () => {
    const host = makeHost({
      sessionsResult: null,
      lastLocalTerminalReconcile: makeLocalTerminalReconcile(),
    });

    expect(reconcileChatRunFromCurrentSessionRow(host)).toBe(false);
    expect(host.lastLocalTerminalReconcile?.runId).toBe("r1");

    host.sessionsResult = makeSessionsResult([
      { key: "s1", hasActiveRun: true, activeRunIds: ["r1"], status: "running" },
    ]);
    expect(reconcileChatRunFromCurrentSessionRow(host)).toBe(true);
    expect(rowActive(host)).toBe(false);
  });

  it("keeps suppressing the exact completed run without a time limit", () => {
    vi.useFakeTimers();
    const host = makeHost({
      lastLocalTerminalReconcile: makeLocalTerminalReconcile(),
    });
    try {
      vi.advanceTimersByTime(60_000);
      expect(reconcileChatRunFromCurrentSessionRow(host)).toBe(true);
      expect(rowActive(host)).toBe(false);
      expect(host.lastLocalTerminalReconcile?.runId).toBe("r1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not suppress when the recent completion was for a different session", () => {
    const host = makeHost({
      sessionKey: "s2",
      sessionsResult: makeSessionsResult([{ key: "s2", hasActiveRun: true, status: "running" }]),
      lastLocalTerminalReconcile: makeLocalTerminalReconcile(),
    });
    expect(reconcileChatRunFromCurrentSessionRow(host)).toBe(false);
    expect(rowActive(host)).toBe(true);
  });

  it("retains completed run identity across a terminal row projection", () => {
    const host = makeHost({
      sessionsResult: makeSessionsResult([{ key: "s1", hasActiveRun: false, status: "done" }]),
      lastLocalTerminalReconcile: makeLocalTerminalReconcile(),
    });
    expect(reconcileChatRunFromCurrentSessionRow(host)).toBe(false);
    expect(host.lastLocalTerminalReconcile?.runId).toBe("r1");
  });

  it("does not clear an unidentified active row from an unowned terminal event", () => {
    const host = makeHost({
      sessionsResult: makeSessionsResult([{ key: "s1", hasActiveRun: true, status: "running" }]),
    });

    reconcileChatRunLifecycle(host, {
      outcome: "done",
      sessionStatus: "done",
      runId: null,
      sessionKey: "s1",
      publishRunStatus: false,
    });

    expect(rowActive(host)).toBe(true);
  });

  it("does not suppress an active row without run identity", () => {
    const host = makeHost({
      sessionsResult: makeSessionsResult([{ key: "s1", hasActiveRun: true, status: "running" }]),
      lastLocalTerminalReconcile: makeLocalTerminalReconcile(),
    });

    expect(reconcileChatRunFromCurrentSessionRow(host)).toBe(false);
    expect(rowActive(host)).toBe(true);
    expect(host.lastLocalTerminalReconcile).toBeNull();
  });

  it("rejects terminal global rows owned by another agent", () => {
    const host = makeHost({
      sessionKey: "global",
      assistantAgentId: "main",
      agentsList: { defaultId: "main", scope: "global" },
      chatRunId: "same-run-id",
      chatStream: "still streaming",
    });
    expect(
      reconcileChatRunFromSessionRow(host, {
        key: "global",
        agentId: "work",
        kind: "global",
        updatedAt: 1,
        lastRunId: "same-run-id",
        hasActiveRun: false,
        status: "done",
      }),
    ).toBe(false);
    expect(host.chatRunId).toBe("same-run-id");
    expect(host.chatStream).toBe("still streaming");
  });

  it("keeps a qualified global-named conversation separate from literal global", () => {
    const host = makeHost({
      sessionKey: "agent:work:global",
      chatRunId: "run-global",
      chatStream: "streaming",
      sessionsResult: makeSessionsResult([
        { key: "agent:work:global", hasActiveRun: true, status: "running" },
      ]),
    });

    const reconciled = reconcileChatRunFromSessionRow(
      host,
      { key: "global", kind: "global", updatedAt: 1, hasActiveRun: false, status: "done" },
      { publishRunStatus: false },
    );

    expect(reconciled).toBe(false);
    expect(host.chatRunId).toBe("run-global");
    expect(host.chatStream).toBe("streaming");
  });

  it.each([
    {
      sessionKey: "agent:work:main",
      localRows: false,
      yielded: true,
      reentrant: false,
      unbound: false,
    },
    { sessionKey: "global", localRows: true, yielded: false, reentrant: true, unbound: false },
    { sessionKey: "global", localRows: true, yielded: false, reentrant: false, unbound: true },
  ])(
    "settles only Work's global row ($sessionKey, local: $localRows, yielded: $yielded, reentrant: $reentrant, unbound: $unbound)",
    async ({ sessionKey, localRows, yielded, reentrant, unbound }) => {
      vi.useFakeTimers();
      const mainRow = {
        key: "global",
        agentId: unbound ? undefined : "main",
        sessionId: "same-id-in-separate-agent-stores",
        kind: "global" as const,
        updatedAt: 10,
        activeRunIds: [] as string[],
        hasActiveRun: false,
        status: "done" as const,
        endedAt: 100,
      };
      const workRow = {
        ...mainRow,
        agentId: "work",
        activeRunIds: ["work-run"],
        hasActiveRun: true,
        status: "running" as const,
        endedAt: undefined,
      };
      const client = createTestGatewayClient(async (_method, params) =>
        sessionsResult(
          [(params as { agentId?: string }).agentId === "work" ? workRow : mainRow],
          10,
        ),
      );
      const sessions = createTestSessionCapability(createGatewayHarness(client).gateway);
      const query = { agentId: "work", ownerId: "ada" };
      let host: ReconcileHost | undefined;
      const stop = sessions.subscribeList(query, (snapshot) => {
        if (reentrant && host && snapshot.result?.sessions[0]?.status === "failed") {
          host.assistantAgentId = "main";
          host.sessionsResult = sessions.state.result;
        }
      });
      try {
        await sessions.refresh({ agentId: unbound ? undefined : "main", force: true });
        await sessions.refreshList(query);
        const primary = sessions.state.result;
        host = makeHost({
          sessionKey,
          assistantAgentId: "work",
          agentsList: { defaultId: "main", mainKey: "main", scope: "global" },
          chatRunId: "work-run",
          chatStream: "streaming",
          sessionsResult: localRows ? sessionsResult([workRow], 10) : null,
          sessions,
        });

        reconcileChatRunLifecycle(host, {
          ...(yielded
            ? { yielded: true }
            : { outcome: "interrupted", sessionStatus: "failed", errorMessage: "Work failed" }),
          runId: "work-run",
          sessionKey,
          clearLocalRun: true,
          publishRunStatus: false,
          armLocalTerminalReconcile: !yielded,
        });

        expect(sessions.state.result).toBe(primary);
        expect(sessions.listSnapshot(query).result?.sessions[0]).toMatchObject({
          agentId: "work",
          activeRunIds: [],
          hasActiveRun: false,
          status: yielded ? "running" : "failed",
          ...(yielded ? { abortedLastRun: false } : { lastRunError: "Work failed" }),
        });
        expect(host.chatRunId).toBeNull();
        if (localRows && !reentrant) {
          expect(host.sessionsResult?.sessions[0]?.status).toBe(yielded ? "running" : "failed");
        }
        if (!yielded) {
          expect(host.lastLocalTerminalReconcile?.agentId).toBe("work");
        }
        if (reentrant) {
          expect(reconcileChatRunFromCurrentSessionRow(host)).toBe(false);
          expect(host.sessionsResult).toBe(primary);
        }
      } finally {
        stop();
        sessions.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("reconciles a stale active row when the terminal toast expires", () => {
    vi.useFakeTimers();
    try {
      const host = makeHost({ chatRunId: "r1", chatStream: "partial..." });
      completeLocalRun(host);
      host.sessionsResult = makeSessionsResult([
        { key: "s1", hasActiveRun: true, activeRunIds: ["r1"], status: "running" },
      ]);

      vi.advanceTimersByTime(CHAT_RUN_STATUS_TOAST_DURATION_MS);

      expect(host.chatRunStatus).toBeNull();
      expect(rowActive(host)).toBe(false);
      expect(host.chatRunId).toBeNull();
      expect(host.lastLocalTerminalReconcile?.runId).toBe("r1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves a newer run id even when the Gateway clock trails the browser", () => {
    vi.useFakeTimers();
    try {
      const host = makeHost({ chatRunId: "r1", chatStream: "partial..." });
      completeLocalRun(host);
      host.sessionsResult = makeSessionsResult([
        {
          key: "s1",
          hasActiveRun: true,
          activeRunIds: ["r2"],
          status: "running",
          startedAt: Date.now() - 60_000,
        },
      ]);

      vi.advanceTimersByTime(CHAT_RUN_STATUS_TOAST_DURATION_MS);

      expect(host.chatRunStatus).toBeNull();
      expect(rowActive(host)).toBe(true);
      expect(host.lastLocalTerminalReconcile).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not clear a follow-up run adopted before the previous toast expires", () => {
    vi.useFakeTimers();
    try {
      const host = makeHost({ chatRunId: "r1", chatStream: "first reply" });
      completeLocalRun(host);
      host.chatRunId = "r2";
      host.chatStream = "follow-up reply";

      vi.advanceTimersByTime(CHAT_RUN_STATUS_TOAST_DURATION_MS);

      expect(host.chatRunStatus).toBeNull();
      expect(host.chatRunId).toBe("r2");
      expect(host.chatStream).toBe("follow-up reply");
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers a missed terminal event from the exact settled session row", () => {
    const host = makeHost({
      chatRunId: "r1",
      chatStream: "complete reply",
      sessionsResult: makeSessionsResult([
        { key: "s1", hasActiveRun: false, lastRunId: "r1", status: "done" },
      ]),
    });

    expect(reconcileChatRunAfterSessionStatePublication(host)).toBe(true);
    expect(host.chatRunId).toBeNull();
    expect(host.chatStream).toBeNull();
  });

  it("shows and redacts a recovered rejection as plain text before the receipt arrives", () => {
    const host = makeHost({
      chatRunId: "r1",
      chatStream: "working",
      sessionsResult: makeSessionsResult([
        {
          key: "s1",
          hasActiveRun: false,
          lastRunId: "r1",
          status: "failed",
          lastRunError: String.raw`LLM request rejected: example\/model\-2\: password\=synthetic\-secret`,
        },
      ]),
    });
    expect(reconcileChatRunAfterSessionStatePublication(host)).toBe(true);
    expect(host.chatRunError).toEqual({
      runId: "r1",
      summary: "LLM request rejected: example/model-2: password=[redacted]",
    });
  });

  it("preserves an existing full same-run diagnostic and recovery kind", () => {
    const diagnostic = {
      runId: "r1",
      summary: "Full diagnostic",
      kind: "auth_refresh" as const,
    };
    const host = makeHost({
      chatRunId: "r1",
      chatStream: "working",
      chatRunError: diagnostic,
      sessionsResult: makeSessionsResult([
        {
          key: "s1",
          hasActiveRun: false,
          lastRunId: "r1",
          status: "failed",
          lastRunError: "Short",
        },
      ]),
    });
    expect(reconcileChatRunAfterSessionStatePublication(host)).toBe(true);
    expect(host.chatRunError).toBe(diagnostic);
  });

  it("does not settle a live run from an older terminal row identity", () => {
    const host = makeHost({
      chatRunId: "r1",
      chatStream: "still running",
      sessionsResult: makeSessionsResult([
        { key: "s1", hasActiveRun: false, lastRunId: "older-run", status: "done" },
      ]),
    });

    expect(reconcileChatRunAfterSessionStatePublication(host)).toBe(false);
    expect(host.chatRunId).toBe("r1");
    expect(host.chatStream).toBe("still running");
  });
});
