import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";

// S-87: the ACP parent relay must coalesce a repeating progress context key into one
// system-event queue slot without dropping a distinct kind at a kind boundary.
const { enqueueSessionEventMock, recordAcpParentStreamEventsMock, logWarnMock } = vi.hoisted(
  () => ({
    enqueueSessionEventMock: vi.fn(() => ({
      id: "occurrence",
      cancel: vi.fn(() => true),
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
    })),
    recordAcpParentStreamEventsMock: vi.fn(),
    logWarnMock: vi.fn(),
  }),
);
// mock-isolation: Capture parent relay events without starting reply turns or session lookups.
vi.mock("../../../auto-reply/reply/session-event-handoff.js", () => ({
  enqueueSessionEventForHost: enqueueSessionEventMock,
}));
vi.mock("../../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => ({
      ...actual.createSubsystemLogger(name),
      warn: logWarnMock,
    }),
  };
});

vi.mock("./acp-parent-stream-store.sqlite.js", () => ({
  createAcpParentStreamRecorder: () => ({
    record: recordAcpParentStreamEventsMock,
    close: async () => {},
  }),
}));

let emitAgentEvent: typeof import("../../../infra/agent-events.js").emitAgentEvent;

const progressCommentaryDeliveryContext = {
  channel: "forum",
  to: "-1001234567890",
  accountId: "default",
  threadId: 1122,
};

function progressModeConfig(acp?: OpenClawConfig["acp"]): OpenClawConfig {
  return {
    ...(acp ? { acp } : {}),
    channels: {
      forum: {
        streaming: {
          mode: "progress",
          progress: {
            commentary: true,
          },
        },
      },
    },
  };
}

function progressContextKeys(prefix: string): Array<unknown> {
  return (enqueueSessionEventMock.mock.calls as unknown as Array<[string, Record<string, unknown>]>)
    .map(([, options]) => options.contextKey)
    .filter((key) => String(key).startsWith(prefix));
}

describe("ACP relay progress coalescing (S-87)", () => {
  beforeAll(async () => {
    ({ emitAgentEvent } = await import("../../../infra/agent-events.js"));
  });

  beforeEach(() => {
    enqueueSessionEventMock.mockClear();
    logWarnMock.mockClear();
    recordAcpParentStreamEventsMock.mockReset();
    recordAcpParentStreamEventsMock.mockResolvedValue({ ok: true, value: undefined });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-04T01:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("replaces the pending :progress slot instead of appending (S-87)", async () => {
    const relay = startAcpSpawnParentStreamRelay({
      requesterAgentId: "main",
      expectedTarget: { sessionId: "parent-original", generation: "generation-original" },
      runId: "run-replace-progress",
      parentSessionKey: "agent:main:main",
      eventRouting: {},
      childSessionKey: "agent:codex:acp:child-replace-progress",
      agentId: "codex",
    });

    // Two separate flushes of the same kind would, without `replace`, occupy two
    // queue slots and let a chatty child fill the session queue (the S-87 mode).
    emitAgentEvent({
      runId: "run-replace-progress",
      stream: "assistant",
      data: { delta: "first" },
    });
    vi.advanceTimersByTime(2_500);
    emitAgentEvent({
      runId: "run-replace-progress",
      stream: "assistant",
      data: { delta: "second" },
    });
    vi.advanceTimersByTime(2_500);

    const progressCalls = (
      enqueueSessionEventMock.mock.calls as unknown as Array<[string, Record<string, unknown>]>
    ).filter(([, options]) =>
      String(options.contextKey).startsWith("acp-spawn:run-replace-progress:progress"),
    );
    expect(progressCalls.length).toBeGreaterThanOrEqual(2);
    for (const [, options] of progressCalls) {
      expect(options.replace).toBe(true);
    }
    // Same stream kind -> same key, so the second occurrence replaces the first.
    expect(new Set(progressCalls.map(([, options]) => options.contextKey)).size).toBe(1);
    await relay.dispose();
  });

  it("keeps distinct progress kinds in separate slots so a kind boundary delivers both (S-87)", async () => {
    const relay = startAcpSpawnParentStreamRelay({
      requesterAgentId: "main",
      expectedTarget: { sessionId: "parent-original", generation: "generation-original" },
      runId: "run-progress-kinds",
      parentSessionKey: "agent:main:main",
      eventRouting: {},
      childSessionKey: "agent:codex:acp:child-progress-kinds",
      agentId: "codex",
      cfg: progressModeConfig({ stream: { tagVisibility: { plan: true } } }),
      deliveryContext: progressCommentaryDeliveryContext,
    });

    emitAgentEvent({
      runId: "run-progress-kinds",
      stream: "assistant",
      data: { delta: "checking files", phase: "commentary" },
    });
    emitAgentEvent({
      runId: "run-progress-kinds",
      stream: "acp",
      data: {
        phase: "runtime_event",
        eventType: "status",
        tag: "plan",
        text: "plan: inspect the runtime handoff first",
      },
    });

    // Two different kinds in one tick must not share a replace slot, or the
    // earlier line would be retired before its turn starts.
    const progressKeys = progressContextKeys("acp-spawn:run-progress-kinds:progress");
    expect(new Set(progressKeys).size).toBe(2);
    await relay.dispose();
  });

  it("bounds the progress key set so a long child cannot fill the session queue (S-87)", async () => {
    const relay = startAcpSpawnParentStreamRelay({
      requesterAgentId: "main",
      expectedTarget: { sessionId: "parent-original", generation: "generation-original" },
      runId: "run-bounded-kinds",
      parentSessionKey: "agent:main:main",
      eventRouting: {},
      childSessionKey: "agent:codex:acp:child-bounded-kinds",
      agentId: "codex",
      cfg: progressModeConfig({ stream: { tagVisibility: { plan: true } } }),
      deliveryContext: progressCommentaryDeliveryContext,
    });

    // The queue is hard-capped at 20. Item ids are unbounded, so the relay must
    // bucket them: 50 distinct item ids and many assistant deltas must not mint
    // 50+ keys, or a busy parent would lose host events to a full queue.
    for (let index = 0; index < 50; index++) {
      emitAgentEvent({
        runId: "run-bounded-kinds",
        stream: "item",
        data: {
          kind: "preamble",
          itemId: `commentary-run-bounded-${index}`,
          progressText: `Step ${index}`,
        },
      });
      emitAgentEvent({
        runId: "run-bounded-kinds",
        stream: "assistant",
        data: { delta: `chunk ${index}`, phase: "commentary" },
      });
      vi.advanceTimersByTime(2_500);
    }

    const progressKeys = new Set(progressContextKeys("acp-spawn:run-bounded-kinds:progress"));
    // Bounded by the finite progress categories: one item slot and one commentary
    // slot — far below the 20-slot cap even after 100 flushes. Assert the exact
    // expected keys so a broken fixture or a return to an unbounded key fails.
    expect(
      [...progressKeys].toSorted((left, right) => String(left).localeCompare(String(right))),
    ).toEqual([
      "acp-spawn:run-bounded-kinds:progress:assistant:commentary",
      "acp-spawn:run-bounded-kinds:progress:item",
    ]);
    await relay.dispose();
  });

  it("does not warn when a newer flush routinely supersedes a progress occurrence (S-87)", async () => {
    const relay = startAcpSpawnParentStreamRelay({
      requesterAgentId: "main",
      expectedTarget: { sessionId: "parent-original", generation: "generation-original" },
      runId: "run-supersede-warn",
      parentSessionKey: "agent:main:main",
      eventRouting: {},
      childSessionKey: "agent:codex:acp:child-supersede-warn",
      agentId: "codex",
    });

    enqueueSessionEventMock.mockImplementation(() => ({
      id: "occurrence",
      cancel: vi.fn(() => true),
      // A replaced occurrence settles as cancelled; that is routine, not a failure.
      settled: Promise.resolve({ status: "cancelled", executionStarted: false, delivered: false }),
    }));
    emitAgentEvent({
      runId: "run-supersede-warn",
      stream: "assistant",
      data: { delta: "first" },
    });
    vi.advanceTimersByTime(2_500);
    emitAgentEvent({
      runId: "run-supersede-warn",
      stream: "assistant",
      data: { delta: "second" },
    });
    vi.advanceTimersByTime(2_500);
    await Promise.resolve();
    await Promise.resolve();

    expect(logWarnMock).not.toHaveBeenCalledWith(
      "ACP parent relay follow-up failed",
      expect.anything(),
    );
    await relay.dispose();
  });
});
