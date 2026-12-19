import { afterEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { createSessionGoal, setSessionGoalWait } from "../../../config/sessions/goals.js";
import { replaceSessionEntrySync } from "../../../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import * as announceDelivery from "../announce/subagent-announce-delivery.js";
import { outputTesting } from "../announce/subagent-announce-overrides.test-support.js";
import { runSubagentAnnounceFlow } from "../announce/subagent-announce.js";

type DeliveryParams = Parameters<typeof announceDelivery.deliverSubagentAnnouncement>[0];

const agentSpy = vi.fn(async (_params: DeliveryParams) => ({
  runId: "run-main",
  status: "ok" as const,
}));
const sessionsDeleteSpy = vi.fn();
const callGatewayMock = vi.fn(async (request: { method?: string }) => {
  if (request.method === "sessions.delete") {
    sessionsDeleteSpy(request);
  }
  return {};
});
const childIdentity = {
  sessionId: "child-session-id",
  lifecycleRevision: "child-lifecycle-revision",
};

vi.mock("../../../plugins/hook-runner-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../plugins/hook-runner-global.js")>()),
  getGlobalHookRunner: () => ({ hasHooks: () => false }),
}));
vi.mock("../../../infra/outbound/bound-delivery-router.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/outbound/bound-delivery-router.js")>()),
  resolveBoundDeliveryDestination: async () => null,
}));
vi.mock("../../../infra/outbound/conversation-id.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/outbound/conversation-id.js")>()),
  resolveConversationIdFromTargets: () => "",
}));
vi.mock("../announce/subagent-announce-delivery.js", () => ({
  deliverSubagentAnnouncement: async (params: DeliveryParams) => {
    if (params.isSourceSessionEffectsAllowed?.() === false) {
      return { delivered: false, path: "none", reason: "source_owner_changed" };
    }
    await agentSpy(params);
    return { delivered: true, path: "direct" };
  },
  loadRequesterSessionEntry: (sessionKey: string) => ({
    entry: { sessionId: sessionKey },
    cfg: { session: { mainKey: "main", scope: "per-sender" } },
    canonicalKey: sessionKey,
    agentId: "main",
    storePath: "/tmp/sessions.json",
  }),
  loadSessionEntryByKey: () => childIdentity,
}));
vi.mock("../registry/subagent-registry-read.js", () => ({
  shouldIgnorePostCompletionAnnounceForSession: vi.fn(() => false),
  isSubagentSessionRunActive: vi.fn(() => true),
  countPendingDescendantRuns: vi.fn(() => 0),
  getLatestSubagentRunByChildSessionKey: vi.fn(() => undefined),
  listSubagentRunsForRequester: vi.fn(() => []),
  replaceSubagentRunAfterSteerCore: vi.fn(() => true),
  resolveRequesterForChildSession: vi.fn(() => null),
}));
vi.mock("../registry/subagent-registry.js", () => ({
  shouldIgnorePostCompletionAnnounceForSession: vi.fn(() => false),
  isSubagentSessionRunActive: vi.fn(() => true),
  countPendingDescendantRuns: vi.fn(() => 0),
  getLatestSubagentRunByChildSessionKey: vi.fn(() => undefined),
  listSubagentRunsForRequester: vi.fn(() => []),
  replaceSubagentRunAfterSteerCore: vi.fn(() => true),
  resolveRequesterForChildSession: vi.fn(() => null),
}));

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.clearAllMocks();
});

it("reports deferred child-session cleanup when a goal wait is armed", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const configuredStore = state.statePath("agents/{agentId}/sessions/sessions.json");
    const storePath = configuredStore.replace("{agentId}", "main");
    outputTesting.setDepsForTest({
      callGateway: callGatewayMock as never,
      getRuntimeConfig: () => ({
        session: { mainKey: "main", scope: "per-sender", store: configuredStore },
        agents: { defaults: { experimental: { goalWait: true } } },
      }),
      readSubagentSessionEntry: async () => ({ ...childIdentity, updatedAt: 1 }),
      readSessionMessagesAsync: async () => [],
      resolveSessionStorePathCore: () => "/tmp/sessions.json",
    });
    try {
      const sessionKey = "agent:main:subagent:test";
      replaceSessionEntrySync(
        { agentId: "main", sessionKey, storePath },
        { ...childIdentity, createdAt: 1, updatedAt: 1 },
      );
      const now = Date.now();
      const goal = await createSessionGoal({
        sessionKey,
        storePath,
        agentId: "main",
        objective: "wait inside the child",
      });
      const armed = await setSessionGoalWait({
        sessionKey,
        storePath,
        agentId: "main",
        goalId: goal.id,
        untilMs: now + 60_000,
        kind: "duration",
        reason: "waiting for the deploy",
        now,
        maxWaitCount: 3,
        maxTotalWaitMs: 12 * 60 * 60 * 1000,
      });
      expect(armed.status).toBe("armed");
      const onChildSessionCleanupDeferred = vi.fn();
      const outcome = await runSubagentAnnounceFlow({
        childSessionKey: sessionKey,
        childRunId: "run-test",
        requesterSessionKey: "agent:main:main",
        task: "finish the task",
        timeoutMs: 10,
        cleanup: "delete",
        childAgentId: "main",
        childSessionIdentity: childIdentity,
        outcome: { status: "ok" },
        roundOneReply: "child result",
        terminalReply: { disposition: "visible", text: "child result" },
        onChildSessionCleanupDeferred,
      });
      expect(outcome).toBe("delivered");
      expect(agentSpy).toHaveBeenCalledOnce();
      expect(sessionsDeleteSpy).not.toHaveBeenCalled();
      expect(onChildSessionCleanupDeferred).toHaveBeenCalledWith(now + 60_000);
    } finally {
      outputTesting.setDepsForTest();
    }
  });
});
