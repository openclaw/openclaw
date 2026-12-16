import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";

// S-87: the ACP parent relay must coalesce repeated progress into one system-event queue slot.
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
    // One progress key; each newer flush cancels the still-pending earlier occurrence.
    expect(new Set(progressCalls.map(([, options]) => options.contextKey)).size).toBe(1);
    const firstReceipt = enqueueSessionEventMock.mock.results.find(
      (_result, index) =>
        String(
          (enqueueSessionEventMock.mock.calls as unknown as Array<[string, Record<string, unknown>]>)[
            index
          ]?.[1]?.contextKey,
        ).endsWith(":progress"),
    )?.value as { cancel: ReturnType<typeof vi.fn> };
    expect(firstReceipt.cancel).toHaveBeenCalled();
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
