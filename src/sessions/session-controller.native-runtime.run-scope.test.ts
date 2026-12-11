import { beforeEach, describe, expect, it, vi } from "vitest";

const ownOperation = vi.fn((_runId: string): unknown => undefined);
const sessionRun = vi.fn((_sessionId: string): unknown => ({ kind: "none" }));
const claimFor = vi.fn((_operation: unknown): unknown => undefined);
const backendRunIds = vi.fn((_operation: unknown): ReadonlySet<string> | undefined => undefined);
const waitOwner = vi.fn(async (_operation: unknown, _timeoutMs: number) => false);
const waitSession = vi.fn(async (_sessionId: string, _timeoutMs: number | null) => false);

// mock-isolation: only the run-scoped branch logic is under test, not controller state
vi.mock("./session-controller.queries.js", () => ({
  findSessionControllerOperationByRunId: (runId: string) => ownOperation(runId),
}));
// mock-isolation: only the run-scoped branch logic is under test, not controller state
vi.mock("./session-controller.state.js", () => ({
  getOperationBackendRunIds: (operation: unknown) => backendRunIds(operation),
}));
// mock-isolation: only the run-scoped branch logic is under test, not controller state
vi.mock("./session-controller.identity.js", () => ({
  resolveReplyRunForCurrentSessionId: (sessionId: string) => sessionRun(sessionId),
  getSessionControllerEntryForOperation: (operation: unknown) => ({
    mailbox: { claim: claimFor(operation) },
  }),
}));
// mock-isolation: only the run-scoped branch logic is under test, not controller state
vi.mock("./session-controller.settlement.js", () => ({
  waitForReplyOperationOwnerSettlement: (operation: unknown, timeoutMs: number) =>
    waitOwner(operation, timeoutMs),
  waitForReplyRunEndBySessionId: (sessionId: string, timeoutMs: number | null) =>
    waitSession(sessionId, timeoutMs),
}));
// mock-isolation: only the run-scoped branch logic is under test, not controller state
vi.mock("../agents/embedded-agent-runner/run-state.js", () => ({
  getActiveNativeAttempt: () => undefined,
  getEmbeddedRunAttachment: () => undefined,
}));

const { waitForSessionRunEnd } = await import("./session-controller.native-runtime.js");

function busyWith(protocolRunId: string | undefined) {
  const operation = { id: "active" };
  sessionRun.mockReturnValue({ kind: "one", operation });
  claimFor.mockReturnValue({ operation, inputs: [{ protocolRunId }] });
}

describe("waitForSessionRunEnd for one run", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionRun.mockReturnValue({ kind: "none" });
    claimFor.mockReturnValue(undefined);
    backendRunIds.mockReturnValue(undefined);
  });

  it("waits for the run's own operation, not the session", async () => {
    const own = { id: "own" };
    ownOperation.mockReturnValueOnce(own);
    waitOwner.mockResolvedValueOnce(true);
    await expect(waitForSessionRunEnd("s", 1000, "run-a")).resolves.toBe(true);
    expect(waitOwner).toHaveBeenCalledWith(own, 1000);
    expect(waitSession).not.toHaveBeenCalled();
  });

  it("counts the run as settled when another run's input holds the session", async () => {
    busyWith("run-b");
    await expect(waitForSessionRunEnd("s", 1000, "run-a")).resolves.toBe(true);
    expect(waitSession).not.toHaveBeenCalled();
  });

  it("waits for the session when the active run is this run (by claim or backend id) or unidentified", async () => {
    for (const holder of ["run-a", undefined]) {
      busyWith(holder);
      await expect(waitForSessionRunEnd("s", 1000, "run-a")).resolves.toBe(false);
    }
    busyWith("run-b");
    backendRunIds.mockReturnValue(new Set(["run-a"]));
    await expect(waitForSessionRunEnd("s", 1000, "run-a")).resolves.toBe(false);
    await expect(waitForSessionRunEnd("s", 1000)).resolves.toBe(false);
    expect(waitSession).toHaveBeenCalledTimes(4);
  });
});
