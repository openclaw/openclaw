import { vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.entry.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.transcript-turn.js";
import { prewarmSessionHistoryWorker } from "../config/sessions/session-transcript-worker-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { sessionActivitySummaryHandlers } from "./server-methods/session-activity-summary.js";
import type { GatewayClient } from "./server-methods/types.js";

export const target = { key: "agent:main:recap", agentId: "main" };
export const scope = {
  sessionKey: target.key,
  agentId: target.agentId,
  sessionId: "recap-session",
};

export function recapRpc(
  method: "sessions.activitySummary.ensure",
  context: ReturnType<typeof createDirectChatContext>,
  id = "recap",
  client: GatewayClient | null = null,
) {
  const respond = vi.fn();
  const handler = sessionActivitySummaryHandlers[method]!;
  return {
    respond,
    invoke: (params: Record<string, unknown>) =>
      handler({
        req: { type: "req", id, method, params },
        params,
        context,
        client,
        respond,
        isWebchatConnect: () => false,
      }),
  };
}
export async function messages(count: number, start = 0) {
  await persistSessionTranscriptTurn(scope, {
    expectedSessionId: scope.sessionId,
    messages: Array.from({ length: count }, (_, offset) => {
      const index = start + offset;
      return {
        eventId: `message-${index}`,
        parentId: index ? `message-${index - 1}` : null,
        message: {
          role: index % 2 ? "assistant" : "user",
          content: `Outcome ${index}`,
          timestamp: Date.now(),
        },
      };
    }),
    touchSessionEntry: false,
  });
}

export async function createActivityRecapSessionFixture(cfg: OpenClawConfig = {}) {
  const state = await createOpenClawTestState({ scenario: "minimal" });
  try {
    setRuntimeConfigSnapshot(cfg);
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      lifecycleRevision: "lifecycle-1",
      updatedAt: 1,
    });
    // Cleanup closes each test's database handle even when the worker survives.
    await prewarmSessionHistoryWorker({ agentId: scope.agentId, env: state.env });
    return state;
  } catch (error) {
    await state.cleanup();
    throw error;
  }
}
