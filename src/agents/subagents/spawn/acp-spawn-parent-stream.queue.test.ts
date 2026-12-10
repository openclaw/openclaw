import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/config.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueRequiredSystemEventEntry,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../../../infra/system-events.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";

const dispatchMock = vi.hoisted(() => vi.fn(() => new Promise<never>(() => {})));
vi.mock("../../../auto-reply/dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../auto-reply/dispatch.js")>()),
  dispatchInboundMessageWithRoutedChannelDispatcher: dispatchMock,
}));

const sessionKey = "agent:main:main";
const relays: Array<ReturnType<typeof startAcpSpawnParentStreamRelay>> = [];

function startRelay(runId: string) {
  const relay = startAcpSpawnParentStreamRelay({
    runId,
    requesterAgentId: "main",
    expectedTarget: { sessionId: "parent-session-1", generation: "gen-1" },
    parentSessionKey: sessionKey,
    childSessionKey: `agent:codex:acp:${runId}`,
    eventRouting: {},
    agentId: "codex",
  });
  relays.push(relay);
  return relay;
}

describe("startAcpSpawnParentStreamRelay real system-event queue", () => {
  beforeEach(() => {
    dispatchMock.mockClear();
    resetSystemEventsForTest();
  });

  afterEach(async () => {
    await Promise.all(relays.splice(0).map((relay) => relay.dispose()));
    resetSystemEventsForTest();
    clearRuntimeConfigSnapshot();
    vi.useRealTimers();
  });

  it("supersedes unstarted progress events so a 25-update burst never starves the 20-slot queue or drops done", async () => {
    await withOpenClawTestState({ layout: "state-only", prefix: "acp-relay-q-" }, async (state) => {
      const cfg: OpenClawConfig = {
        agents: { entries: { main: { workspace: state.workspaceDir } } },
      };
      setRuntimeConfigSnapshot(cfg, cfg);
      const runId = "burst-run";
      startRelay(runId);

      for (let i = 1; i <= 25; i += 1) {
        emitAgentEvent({
          runId,
          stream: "assistant",
          data: { delta: `step-${i}\n\n` },
        });
      }

      const afterBurst = peekSystemEventEntries(sessionKey);
      expect(afterBurst).toHaveLength(1);
      expect(afterBurst[0]?.contextKey).toBe(`acp-spawn:${runId}:progress`);
      expect(afterBurst[0]?.text).toBe("codex: step-25");

      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: { phase: "end", startedAt: 1_000, endedAt: 3_000 },
      });

      const afterDone = peekSystemEventEntries(sessionKey);
      expect(afterDone.map((entry) => entry.contextKey)).toEqual([
        `acp-spawn:${runId}:progress`,
        `acp-spawn:${runId}:done`,
      ]);
      expect(afterDone[1]?.text).toBe("codex run completed in 2s.");
    });
  });

  it("reclaims its own unstarted progress slot when 19 external events fill the rest of the queue", async () => {
    await withOpenClawTestState(
      { layout: "state-only", prefix: "acp-relay-reclaim-" },
      async (state) => {
        const cfg: OpenClawConfig = {
          agents: { entries: { main: { workspace: state.workspaceDir } } },
        };
        setRuntimeConfigSnapshot(cfg, cfg);
        for (let i = 0; i < 19; i += 1) {
          enqueueRequiredSystemEventEntry(`external-${i}`, {
            sessionKey,
            contextKey: `ext:${i}`,
            wake: true,
          });
        }

        const runId = "reclaim-run";
        startRelay(runId);
        emitAgentEvent({
          runId,
          stream: "assistant",
          data: { delta: "final-progress\n\n" },
        });
        expect(peekSystemEventEntries(sessionKey)).toHaveLength(20);

        emitAgentEvent({
          runId,
          stream: "lifecycle",
          data: { phase: "end", startedAt: 1_000, endedAt: 4_000 },
        });

        const entries = peekSystemEventEntries(sessionKey);
        expect(entries).toHaveLength(20);
        expect(entries.some((entry) => entry.contextKey === `acp-spawn:${runId}:progress`)).toBe(
          false,
        );
        expect(entries.at(-1)?.contextKey).toBe(`acp-spawn:${runId}:done`);
        expect(entries.at(-1)?.text).toBe("codex run completed in 3s.");
      },
    );
  });

  it("retries terminal done delivery once an external 20-event queue drains and cancels cleanly on dispose", async () => {
    vi.useFakeTimers();
    await withOpenClawTestState(
      { layout: "state-only", prefix: "acp-relay-retry-" },
      async (state) => {
        const cfg: OpenClawConfig = {
          agents: { entries: { main: { workspace: state.workspaceDir } } },
        };
        setRuntimeConfigSnapshot(cfg, cfg);
        for (let i = 0; i < 20; i += 1) {
          enqueueRequiredSystemEventEntry(`busy-${i}`, {
            sessionKey,
            contextKey: `busy:${i}`,
            wake: true,
          });
        }

        const runId = "retry-run";
        startRelay(runId);
        emitAgentEvent({
          runId,
          stream: "lifecycle",
          data: { phase: "end", startedAt: 1_000, endedAt: 2_000 },
        });

        expect(
          peekSystemEventEntries(sessionKey).some(
            (entry) => entry.contextKey === `acp-spawn:${runId}:done`,
          ),
        ).toBe(false);

        const firstEntry = peekSystemEventEntries(sessionKey)[0];
        expect(firstEntry).toBeDefined();
        consumeSelectedSystemEventEntries(sessionKey, [firstEntry!]);

        vi.advanceTimersByTime(1_000);
        const entries = peekSystemEventEntries(sessionKey);
        expect(entries.at(-1)?.contextKey).toBe(`acp-spawn:${runId}:done`);
        expect(entries.at(-1)?.text).toBe("codex run completed in 1s.");

        const cancelledRunId = "cancelled-retry-run";
        const cancelledRelay = startRelay(cancelledRunId);
        emitAgentEvent({
          runId: cancelledRunId,
          stream: "lifecycle",
          data: { phase: "error", error: "upstream aborted" },
        });
        await cancelledRelay.dispose();
        consumeSelectedSystemEventEntries(sessionKey, [peekSystemEventEntries(sessionKey)[0]!]);
        vi.advanceTimersByTime(30_000);
        expect(
          peekSystemEventEntries(sessionKey).some(
            (entry) => entry.contextKey === `acp-spawn:${cancelledRunId}:error`,
          ),
        ).toBe(false);
      },
    );
  });
});
