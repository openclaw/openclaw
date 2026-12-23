// Subagent registry archive tests cover keep/delete cleanup modes, retryable
// session deletion, and context-engine lifecycle callbacks.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { callGateway } from "../gateway/call.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";

// Archive deferral reads the custody projection; the sweep's session delete
// asks authoritative custody (RFC §5.4.6).
const hasLiveOrRecentlyDispatchedContinuationWorkMock = vi.hoisted(() =>
  vi.fn<(_sessionKey: string) => boolean>(() => false),
);
const hasLiveContinuationCustodyMock = vi.hoisted(() =>
  vi.fn<(_sessionKey: string) => Promise<boolean>>(async () => false),
);
const sessionAccessorMocks = vi.hoisted(() => ({
  listSessionEntriesReadOnly: vi.fn(() => [] as Array<{ sessionKey: string; entry: unknown }>),
  loadSessionEntryReadOnly: vi.fn<
    typeof import("../config/sessions/session-accessor.js").loadSessionEntryReadOnly
  >(() => undefined),
}));

const noop = () => {};
const { currentConfig, loadConfigMock } = vi.hoisted(() => {
  const config = {
    agents: { defaults: { subagents: { archiveAfterMinutes: 60 } } },
  };
  return { currentConfig: config, loadConfigMock: vi.fn(() => config) };
});
const flushSweepMicrotasks = async () => {
  // Archive sweeps schedule follow-up work through microtasks; drain them before
  // asserting registry and context-engine side effects.
  await Promise.resolve();
  await Promise.resolve();
};

// mock-isolation: Gateway calls get scripted replies; no live Gateway is contacted.
vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn(async (request: unknown) => {
    const method = (request as { method?: string }).method;
    if (method === "agent.wait") {
      // Keep lifecycle unsettled so register/replace assertions can inspect stored state.
      return { status: "pending" };
    }
    return {};
  }),
}));

vi.mock("../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    listSessionEntriesReadOnly: sessionAccessorMocks.listSessionEntriesReadOnly,
    loadSessionEntryReadOnly: sessionAccessorMocks.loadSessionEntryReadOnly,
  };
});

// Since absorb step 3 (#166845) the sweeper reads child sessions through the
// worker; route that read to the same entry the accessor mock serves.
vi.mock("../config/sessions/session-entry-read-runtime.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../config/sessions/session-entry-read-runtime.js")>();
  return {
    ...actual,
    readSessionEntryReadOnlyInWorker: vi.fn(async (input: { sessionKey: string }) =>
      sessionAccessorMocks.loadSessionEntryReadOnly(input as never),
    ),
  };
});

// mock-isolation: A fixed lifecycle generation replaces the process-wide agent event bus.
vi.mock("../infra/agent-events.js", () => ({
  getAgentEventLifecycleGeneration: () => "test-generation",
  isAgentEventLifecycleGenerationCurrent: (generation: string) => generation === "test-generation",
  onAgentEvent: vi.fn((_handler: unknown) => noop),
  registerAgentEventLifecycleRotationHandler: vi.fn(),
}));
// mock-isolation: No agent run context exists; the real registry is process-wide state.
vi.mock("../infra/agent-run-registry.js", () => ({
  getAgentRunContext: vi.fn(() => undefined),
}));

vi.mock("../config/config.js", async () => {
  const actual = await vi.importActual<typeof import("../config/config.js")>("../config/config.js");
  return {
    ...actual,
    getRuntimeConfig: loadConfigMock,
  };
});

// mock-isolation: Live custody checks come from the test; the real store reads continuation custody.
vi.mock("../auto-reply/continuation/work-store.js", () => ({
  hasLiveContinuationCustody: hasLiveContinuationCustodyMock,
  hasLiveOrRecentlyDispatchedContinuationWork: hasLiveOrRecentlyDispatchedContinuationWorkMock,
}));

// mock-isolation: Announce flows are recorded without delivering through the Gateway.
vi.mock("./subagents/announce/subagent-announce.js", () => ({
  runSubagentAnnounceFlow: vi.fn(async () => true),
  // loadSubagentAnnounceModule() is typed as a Pick of exactly these two, so this
  // is the whole surface the registry reaches through that loader.
  captureSubagentCompletionReply: vi.fn(async () => undefined),
}));

// mock-isolation: Settled children complete their batch without waking a requester session.
vi.mock("./subagents/announce/subagent-announce.requester-settle-wake.js", () => ({
  maybeWakeRequesterAfterAllChildrenSettled: vi.fn(
    async (params: {
      settledEntry: { runId: string };
      completeBatch: (runIds: string[]) => void;
    }) => {
      params.completeBatch([params.settledEntry.runId]);
      return false;
    },
  ),
}));

// mock-isolation: Plugin runtime activation has owner tests; these cases load no plugins.
vi.mock("./runtime-plugins.js", () => ({
  loadAgentRuntimePluginRegistryHandle: vi.fn(),
}));

// mock-isolation: No plugin hooks are registered, so plugin hooks never run.
vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => null),
}));

// Continuation-specific archive-eviction guards, split out of
// subagent-registry.archive.e2e.test.ts: the back-merge kept both our tests and
// upstream's, which pushed that file past the 1000-line lint budget. Splitting
// keeps every assertion rather than suppressing the rule.
describe("subagent registry archive behavior (continuation work)", () => {
  let mod: typeof import("./subagents/registry/subagent-registry.test-helpers.js");
  let createCanonicalSubagentRunFixture: typeof import("./subagents/registry/subagent-registry.persistence.test-support.js").createCanonicalSubagentRunFixture;
  let createSubagentRunRecord: typeof import("./subagent-test-fixtures.test-helpers.js").createSubagentRunRecord;

  beforeAll(async () => {
    ({ createCanonicalSubagentRunFixture } =
      await import("./subagents/registry/subagent-registry.persistence.test-support.js"));
    ({ createSubagentRunRecord } = await import("./subagent-test-fixtures.test-helpers.js"));
    mod = await import("./subagents/registry/subagent-registry.test-helpers.js");
  });

  const addCanonicalSubagentRunForTests = (
    entry: Parameters<typeof mod.addSubagentRunForTests>[0],
  ) =>
    mod.addSubagentRunForTests(createCanonicalSubagentRunFixture(createSubagentRunRecord(entry)));

  const waitForNoRequesterRuns = async () => {
    await vi.waitFor(() => {
      expect(mod.listSubagentRunsForRequester("agent:main:main")).toHaveLength(0);
    });
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    vi.mocked(callGateway).mockReset();
    vi.mocked(callGateway).mockImplementation(async (request: unknown) => {
      const method = (request as { method?: string }).method;
      if (method === "agent.wait") {
        // Keep lifecycle unsettled so register/replace assertions can inspect stored state.
        return { status: "pending" };
      }
      return {};
    });
    loadConfigMock.mockClear();
    // #169714: readers outside config.js take the published snapshot; publish the same config.
    setRuntimeConfigSnapshot(currentConfig);
    hasLiveOrRecentlyDispatchedContinuationWorkMock.mockReset().mockReturnValue(false);
    hasLiveContinuationCustodyMock.mockReset().mockResolvedValue(false);
    vi.mocked(getAgentRunContext).mockReset().mockReturnValue(undefined);
    sessionAccessorMocks.listSessionEntriesReadOnly.mockReset();
    sessionAccessorMocks.listSessionEntriesReadOnly.mockReturnValue([]);
    sessionAccessorMocks.loadSessionEntryReadOnly.mockReset().mockReturnValue(undefined);
    await mod.resetSubagentRegistryForTests({ persist: false });
  });

  afterEach(async () => {
    await mod.resetSubagentRegistryForTests({ persist: false });
    clearRuntimeConfigSnapshot();
    vi.useRealTimers();
  });

  it("defers archive eviction without session identity while continuation work is live", async () => {
    const childSessionKey = "agent:main:subagent:delete-work-live";
    await mod.addSubagentRunForTests({
      runId: "run-delete-work-live",
      childSessionKey,
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "guard archived delete until continuation drains",
      cleanup: "delete",
      createdAt: Date.now() - 60_000,
      endedAt: Date.now() - 1,
      archiveAtMs: Date.now(),
    });
    hasLiveOrRecentlyDispatchedContinuationWorkMock
      .mockReturnValueOnce(true)
      .mockReturnValue(false);

    await mod.testing.sweepOnceForTests();

    expect(hasLiveOrRecentlyDispatchedContinuationWorkMock).toHaveBeenCalledWith(childSessionKey);
    expect(mod.listSubagentRunsForRequester("agent:main:main")).toEqual([
      expect.objectContaining({ runId: "run-delete-work-live" }),
    ]);
    expect(
      vi
        .mocked(callGateway)
        .mock.calls.some(
          ([request]) => (request as { method?: string } | undefined)?.method === "sessions.delete",
        ),
    ).toBe(false);

    await mod.testing.sweepOnceForTests();
    await flushSweepMicrotasks();

    await waitForNoRequesterRuns();
    expect(
      vi
        .mocked(callGateway)
        .mock.calls.filter(
          ([request]) => (request as { method?: string } | undefined)?.method === "sessions.delete",
        ),
    ).toHaveLength(0);
  });

  it("defers collector-group archive eviction while continuation work is live", async () => {
    const now = Date.now();
    const groupId = "collector-work-live";
    for (const suffix of ["one", "two"]) {
      await addCanonicalSubagentRunForTests({
        runId: `run-collector-work-live-${suffix}`,
        childSessionKey: `agent:main:subagent:collector-work-live-${suffix}`,
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: `guard collector ${suffix} until continuation drains`,
        cleanup: "delete",
        collect: true,
        groupId,
        collectorCompletion: { status: "done" },
        createdAt: now - 60_000,
        endedAt: now - 1,
        archiveAtMs: now,
      });
    }
    hasLiveOrRecentlyDispatchedContinuationWorkMock.mockImplementation((sessionKey: string) =>
      sessionKey.endsWith("-one"),
    );

    await mod.testing.sweepOnceForTests();

    expect(mod.listSubagentRunsForRequester("agent:main:main")).toHaveLength(2);
    expect(
      vi
        .mocked(callGateway)
        .mock.calls.some(
          ([request]) => (request as { method?: string } | undefined)?.method === "sessions.delete",
        ),
    ).toBe(false);

    hasLiveOrRecentlyDispatchedContinuationWorkMock.mockReturnValue(false);
    await mod.testing.sweepOnceForTests();
    await flushSweepMicrotasks();

    await waitForNoRequesterRuns();
    expect(
      vi
        .mocked(callGateway)
        .mock.calls.filter(
          ([request]) => (request as { method?: string } | undefined)?.method === "sessions.delete",
        ),
    ).toHaveLength(0);
  });

  it("keeps the session while authoritative custody is live even when the projection is clear", async () => {
    // Archive deferral reads the projection, but the session delete itself asks
    // authoritative custody, so a stale projection can never delete a session
    // that still owns continuation custody.
    const childSessionKey = "agent:main:subagent:delete-custody-live";
    // Since #228905 the sweep reads the stored child session before it asks custody.
    await replaceSessionEntry(
      { agentId: "main", sessionKey: childSessionKey },
      {
        sessionId: "session-delete-custody-live",
        lifecycleRevision: "lifecycle-delete-custody-live",
        updatedAt: Date.now(),
      },
    );
    // Since #167966 the sweep deletes only a recorded child incarnation.
    await addCanonicalSubagentRunForTests({
      runId: "run-delete-custody-live",
      childSessionKey,
      childSessionIdentity: {
        sessionId: "session-delete-custody-live",
        lifecycleRevision: "lifecycle-delete-custody-live",
      },
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "guard the session delete on authoritative custody",
      cleanup: "delete",
      createdAt: Date.now() - 60_000,
      endedAt: Date.now() - 1,
      archiveAtMs: Date.now(),
    });
    hasLiveContinuationCustodyMock.mockResolvedValueOnce(true);
    const sessionDeletes = () =>
      vi
        .mocked(callGateway)
        .mock.calls.filter(
          ([request]) => (request as { method?: string } | undefined)?.method === "sessions.delete",
        );

    await mod.testing.sweepOnceForTests();
    await flushSweepMicrotasks();

    expect(hasLiveOrRecentlyDispatchedContinuationWorkMock).toHaveBeenCalledWith(childSessionKey);
    expect(hasLiveContinuationCustodyMock).toHaveBeenCalledWith(childSessionKey);
    expect(sessionDeletes()).toHaveLength(0);
    expect(mod.listSubagentRunsForRequester("agent:main:main")).toEqual([
      expect.objectContaining({ runId: "run-delete-custody-live" }),
    ]);

    await mod.testing.sweepOnceForTests();
    await flushSweepMicrotasks();

    await waitForNoRequesterRuns();
    expect(sessionDeletes()).toEqual([
      [
        expect.objectContaining({
          method: "sessions.delete",
          params: expect.objectContaining({
            key: childSessionKey,
            expectedSessionId: "session-delete-custody-live",
            expectedLifecycleRevision: "lifecycle-delete-custody-live",
          }),
        }),
      ],
    ]);
  });
});
