import { afterEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/config.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import { peekSystemEventEntries, resetSystemEventsForTest } from "../../../infra/system-events.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";

// mock-isolation: Hold the parent turn busy so relay occurrences stay queued in the real wake pool.
vi.mock("../../../auto-reply/dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../auto-reply/dispatch.js")>()),
  dispatchInboundMessageWithRoutedChannelDispatcher: vi.fn(() => new Promise<never>(() => {})),
}));

afterEach(() => {
  resetSystemEventsForTest();
  clearRuntimeConfigSnapshot();
});

it("keeps one pending progress relay so a busy parent still receives the child's completion", async () => {
  const sessionKey = "agent:main:main";
  resetSystemEventsForTest();
  await withOpenClawTestState(
    { layout: "state-only", prefix: "acp-relay-queue-" },
    async (state) => {
      setRuntimeConfigSnapshot({
        agents: { entries: { main: { workspace: state.workspaceDir } } },
      });
      const relay = startAcpSpawnParentStreamRelay({
        runId: "burst",
        requesterAgentId: "main",
        expectedTarget: { sessionId: "parent", generation: "g1" },
        parentSessionKey: sessionKey,
        childSessionKey: "agent:codex:acp:burst",
        eventRouting: {},
        agentId: "codex",
      });
      try {
        for (let step = 1; step <= 25; step += 1) {
          emitAgentEvent({
            runId: "burst",
            stream: "assistant",
            data: { delta: `step ${step}\n\n` },
          });
        }
        emitAgentEvent({ runId: "burst", stream: "lifecycle", data: { phase: "end" } });
        expect(
          peekSystemEventEntries(sessionKey).map(({ contextKey, text }) => [contextKey, text]),
        ).toEqual([
          ["acp-spawn:burst:progress", "codex: step 25"],
          ["acp-spawn:burst:done", "codex run completed."],
        ]);
      } finally {
        await relay.dispose();
      }
    },
  );
});
