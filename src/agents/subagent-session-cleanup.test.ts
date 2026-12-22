import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { callGateway as defaultCallGateway, CallGatewayOptions } from "../gateway/call.js";
import {
  deleteSubagentSessionForCleanup,
  resetSubagentSessionCleanupForTests,
} from "./subagents/registry/subagent-session-cleanup.js";

// The authoritative custody guard covers live work and queued or claimed
// delegates of the child (RFC §5.4.6); the projection is not trusted here.
const hasLiveContinuationCustodyMock = vi.hoisted(() =>
  vi.fn(async (_sessionKey: string) => false),
);
const failStagedPostCompactionDelegatesForCleanupMock = vi.hoisted(() =>
  vi.fn(async (_sessionKey: string, _reason: string) => 0),
);
const countActiveDescendantRunsMock = vi.hoisted(() => vi.fn(() => 0));
const logWarnMock = vi.hoisted(() => vi.fn());
const cleanupSessionIdentity = {
  expectedSessionId: "child-session-id",
  expectedLifecycleRevision: "child-lifecycle-revision",
} as const;

// mock-isolation: Capture cleanup warnings without loading the logging runtime or its process-wide sinks.
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({
    warn: logWarnMock,
  }),
}));

// mock-isolation: Live custody checks come from the test; the real store reads continuation custody.
vi.mock("../auto-reply/continuation/work-store.js", () => ({
  hasLiveContinuationCustody: hasLiveContinuationCustodyMock,
}));

// mock-isolation: Post-compaction delegate cleanup is recorded without the custody store.
vi.mock("../auto-reply/continuation/delegate-store-post-compaction.js", () => ({
  failStagedPostCompactionDelegatesForCleanup: failStagedPostCompactionDelegatesForCleanupMock,
}));

vi.mock("./subagents/registry/subagent-registry-read.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  countActiveDescendantRuns: countActiveDescendantRunsMock,
}));

describe("deleteSubagentSessionForCleanup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetSubagentSessionCleanupForTests();
    hasLiveContinuationCustodyMock.mockReset().mockResolvedValue(false);
    failStagedPostCompactionDelegatesForCleanupMock.mockReset().mockResolvedValue(0);
    countActiveDescendantRunsMock.mockReset().mockReturnValue(0);
    logWarnMock.mockReset();
  });

  afterEach(() => {
    resetSubagentSessionCleanupForTests();
    vi.useRealTimers();
  });

  it("refuses key-only deletion without scheduling a retry", async () => {
    const callGateway = vi.fn(async function mockCallGateway<T = Record<string, unknown>>(
      _opts: CallGatewayOptions,
    ): Promise<T> {
      return { ok: true } as T;
    }) as typeof defaultCallGateway;

    const result = await deleteSubagentSessionForCleanup({
      callGateway,
      childSessionKey: "agent:main:subagent:identity-missing",
    });

    expect(result).toBe("failed");
    expect(callGateway).not.toHaveBeenCalled();
    expect(hasLiveContinuationCustodyMock).not.toHaveBeenCalled();
    expect(countActiveDescendantRunsMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("defers deletion while accepted descendant delegate runs still depend on the child session", async () => {
    const callGateway = vi.fn(async function mockCallGateway<T = Record<string, unknown>>(
      _opts: CallGatewayOptions,
    ): Promise<T> {
      return { ok: true } as T;
    }) as typeof defaultCallGateway;
    countActiveDescendantRunsMock.mockReturnValueOnce(1).mockReturnValueOnce(0);

    await deleteSubagentSessionForCleanup({
      callGateway,
      childSessionKey: "agent:main:subagent:child",
      ...cleanupSessionIdentity,
    });
    expect(callGateway).not.toHaveBeenCalled();
    expect(failStagedPostCompactionDelegatesForCleanupMock).not.toHaveBeenCalled();
    expect(countActiveDescendantRunsMock).toHaveBeenCalledWith("agent:main:subagent:child", "main");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(callGateway).toHaveBeenCalledWith({
      method: "sessions.delete",
      params: {
        key: "agent:main:subagent:child",
        agentId: "main",
        deleteTranscript: true,
        emitLifecycleHooks: false,
        expectedSessionId: cleanupSessionIdentity.expectedSessionId,
        expectedLifecycleRevision: cleanupSessionIdentity.expectedLifecycleRevision,
      },
      timeoutMs: 10_000,
      onDispatch: expect.any(Function),
    });
  });

  it("defers deletion while recoverable continuation delegate substrate exists", async () => {
    const callGateway = vi.fn(async function mockCallGateway<T = Record<string, unknown>>(
      _opts: CallGatewayOptions,
    ): Promise<T> {
      return { ok: true } as T;
    }) as typeof defaultCallGateway;
    hasLiveContinuationCustodyMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await deleteSubagentSessionForCleanup({
      callGateway,
      childSessionKey: "agent:main:subagent:post-compaction-owner",
      ...cleanupSessionIdentity,
    });
    expect(callGateway).not.toHaveBeenCalled();
    expect(failStagedPostCompactionDelegatesForCleanupMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(callGateway).toHaveBeenCalledWith({
      method: "sessions.delete",
      params: {
        key: "agent:main:subagent:post-compaction-owner",
        agentId: "main",
        deleteTranscript: true,
        emitLifecycleHooks: false,
        expectedSessionId: cleanupSessionIdentity.expectedSessionId,
        expectedLifecycleRevision: cleanupSessionIdentity.expectedLifecycleRevision,
      },
      timeoutMs: 10_000,
      onDispatch: expect.any(Function),
    });
  });

  it("drops post-compaction rows owned by completed delete-mode children before cleanup gating", async () => {
    const callGateway = vi.fn(async function mockCallGateway<T = Record<string, unknown>>(
      _opts: CallGatewayOptions,
    ): Promise<T> {
      return { ok: true } as T;
    }) as typeof defaultCallGateway;
    failStagedPostCompactionDelegatesForCleanupMock.mockResolvedValueOnce(1);
    hasLiveContinuationCustodyMock.mockResolvedValue(false);
    countActiveDescendantRunsMock.mockReturnValue(0);

    await deleteSubagentSessionForCleanup({
      callGateway,
      childSessionKey: "agent:main:subagent:post-compaction-owner",
      ...cleanupSessionIdentity,
    });

    expect(failStagedPostCompactionDelegatesForCleanupMock).toHaveBeenCalledWith(
      "agent:main:subagent:post-compaction-owner",
      expect.stringContaining("will not receive a future compaction seam"),
      expect.any(Function),
    );
    expect(hasLiveContinuationCustodyMock).toHaveBeenCalledWith(
      "agent:main:subagent:post-compaction-owner",
    );
    expect(logWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("[subagent-session-cleanup-post-compaction-delegates-dropped]"),
    );
    expect(callGateway).toHaveBeenCalledWith({
      method: "sessions.delete",
      params: {
        key: "agent:main:subagent:post-compaction-owner",
        agentId: "main",
        deleteTranscript: true,
        emitLifecycleHooks: false,
        expectedSessionId: cleanupSessionIdentity.expectedSessionId,
        expectedLifecycleRevision: cleanupSessionIdentity.expectedLifecycleRevision,
      },
      timeoutMs: 10_000,
      onDispatch: expect.any(Function),
    });
  });

  it("does not mutate delegate state after cleanup ownership changes", async () => {
    const callGateway = vi.fn(async function mockCallGateway<T = Record<string, unknown>>(
      _opts: CallGatewayOptions,
    ): Promise<T> {
      return { ok: true } as T;
    }) as typeof defaultCallGateway;

    const result = await deleteSubagentSessionForCleanup({
      callGateway,
      childSessionKey: "agent:main:subagent:replaced",
      ...cleanupSessionIdentity,
      isCurrent: () => false,
    });

    expect(result).toBe("failed");
    expect(hasLiveContinuationCustodyMock).not.toHaveBeenCalled();
    expect(countActiveDescendantRunsMock).not.toHaveBeenCalled();
    expect(failStagedPostCompactionDelegatesForCleanupMock).not.toHaveBeenCalled();
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("logs delete failures and retries cleanup a bounded number of times", async () => {
    const callGateway = vi.fn(async function mockCallGateway<T = Record<string, unknown>>(
      _opts: CallGatewayOptions,
    ): Promise<T> {
      throw new Error("delete failed");
    }) as typeof defaultCallGateway;

    await deleteSubagentSessionForCleanup({
      callGateway,
      childSessionKey: "agent:main:subagent:delete-fails",
      ...cleanupSessionIdentity,
    });
    expect(logWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("[subagent-session-cleanup-delete-failed]"),
    );

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(callGateway).toHaveBeenCalledTimes(4);
    expect(logWarnMock).toHaveBeenCalledTimes(4);
  });
});
