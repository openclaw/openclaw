import { expect, it, vi } from "vitest";
import { adoptSandboxGroup } from "./bash-process-adopted.js";
import { readBackgroundProcesses, stopBackgroundProcess } from "./bash-process-observation.js";
import { deleteSession } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { createProcessTool } from "./bash-tools.process.js";
import { hasActiveContainerUsage } from "./sandbox/container-usage.js";
import { createContainerProcessCleanup, sandboxSurvivors } from "./sandbox/process-survivors.js";

it("reports the cleanup deadline when Stop receives a generic transport abort", async () => {
  const deadline = new AbortController();
  const cleanup = createContainerProcessCleanup(async ({ signal }) => {
    expect(signal).toBe(deadline.signal);
    deadline.abort(new DOMException("Deadline exceeded", "TimeoutError"));
    throw new DOMException("Aborted", "AbortError");
  }, {});
  const group = adoptSandboxGroup(
    createProcessSessionFixture({ id: "parent" }),
    async () => true,
    vi.fn(async () => true).mockImplementationOnce(cleanup[sandboxSurvivors].terminate),
    vi.fn(),
  );
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  try {
    await expect(group.adopted!.stop()).resolves.toEqual({
      status: "uncertain",
      reason: expect.stringContaining("sandbox cleanup timed out"),
    });
  } finally {
    timeout.mockRestore();
    await group.adopted!.stop();
    deleteSession(group.id);
  }
});

it("keeps a failed Processes panel Stop actionable on the same row", async () => {
  const scope = { scopeKeys: ["agent:main:panel"], agentId: "main" };
  const terminate = vi
    .fn(async () => true)
    .mockRejectedValueOnce(new Error("permission denied token=private-value"));
  const group = adoptSandboxGroup(
    {
      ...createProcessSessionFixture({ id: "panel-parent" }),
      scopeKey: scope.scopeKeys[0],
      agentId: scope.agentId,
    },
    async () => true,
    terminate,
  );
  try {
    const row = readBackgroundProcesses(scope).processes[0]!;
    expect(stopBackgroundProcess(scope, row)).toEqual({ requested: true });
    await vi.waitFor(() => expect(group.cleanupUncertain).toBe(true));
    const failed = readBackgroundProcesses(scope).processes[0]!;
    expect(failed.canStop).toBe(true);
    expect(failed.tail).toContain("Retry Stop in the Processes panel");
    expect(failed.tail).not.toContain("private-value");
    expect(stopBackgroundProcess(scope, row)).toEqual({ requested: true });
    await vi.waitFor(() => expect(group.exited).toBe(true));
    expect(terminate).toHaveBeenCalledTimes(2);
  } finally {
    await group.adopted!.stop();
    deleteSession(group.id);
  }
});

it("bounds failed scans and keeps the container in use until manual cleanup", async () => {
  vi.useFakeTimers();
  const entry = {
    containerName: "sandbox-scan",
    sessionKey: "agent:main:scan",
    image: "fixture",
    createdAtMs: 0,
    lastUsedAtMs: 0,
  };
  const probe = vi.fn(async (): Promise<boolean> => {
    throw new Error("scanner unavailable");
  });
  const terminate = vi.fn(async () => true);
  const group = adoptSandboxGroup(
    { ...createProcessSessionFixture({ id: "parent" }), sandboxContainerName: entry.containerName },
    probe,
    terminate,
  );
  try {
    await vi.advanceTimersByTimeAsync(120000);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(group.cleanupUncertain).toBe(true);
    expect(group.aggregated).toContain("Automatic sandbox checks paused");
    expect(hasActiveContainerUsage(entry)).toBe(true);
    expect(hasActiveContainerUsage({ ...entry, containerName: "unrelated" })).toBe(false);
    await group.adopted!.stop();
    expect(terminate).toHaveBeenCalledOnce();
    expect(group.cleanupUncertain).toBe(false);
    expect(hasActiveContainerUsage(entry)).toBe(false);
  } finally {
    await group.adopted!.stop();
    deleteSession(group.id);
    vi.useRealTimers();
  }
});

it("offers the same process kill after the launching turn has ended", async () => {
  const scopeKey = "sandbox-retry";
  const tool = createProcessTool({ scopeKey });
  const terminate = vi
    .fn(async () => true)
    .mockRejectedValueOnce(new Error("permission denied token=private-value"));
  const group = adoptSandboxGroup(
    { ...createProcessSessionFixture({ id: "parent" }), scopeKey },
    async () => true,
    terminate,
  );
  const sessionId = group.id;
  try {
    await tool.execute("first", { action: "kill", sessionId });
    await vi.waitFor(() => expect(group.cleanupUncertain).toBe(true));
    const poll = await tool.execute("read", { action: "poll", sessionId, timeout: 0 });
    expect(JSON.stringify(poll.content)).toContain(`Retry process kill ${sessionId}`);
    expect(JSON.stringify(poll.content)).not.toContain("private-value");
    await tool.execute("retry", { action: "kill", sessionId });
    await vi.waitFor(() => expect(group.exited).toBe(true));
    expect(terminate).toHaveBeenCalledTimes(2);
    expect(group.cleanupUncertain).toBe(false);
  } finally {
    await group.adopted!.stop();
    deleteSession(sessionId);
  }
});

it.each([
  ["Sandbox process IDs survived SIGKILL: 42", "survived SIGKILL"],
  ["Sandbox process tree cleanup failed with code 17; details", "exited with code 17"],
  ["Permission denied", "permission denied"],
  ["backend timed out", "timed out"],
  ["unexpected error", "backend could not confirm cleanup"],
])("reports safe recovery for %s and keeps Stop retryable", async (message, reason) => {
  const release = vi.fn();
  const terminate = vi
    .fn(async () => true)
    .mockImplementationOnce(() => {
      throw new Error(`${message} token=private-value`);
    });
  const group = adoptSandboxGroup(
    createProcessSessionFixture({ id: "parent" }),
    async () => true,
    terminate,
    release,
  );
  try {
    const result = await group.adopted!.stop();
    expect(result).toEqual({ status: "uncertain", reason: expect.stringContaining(reason) });
    expect(JSON.stringify(result)).not.toContain("private-value");
    expect(group.aggregated).toContain("Retry Stop");
    expect(group.aggregated).not.toContain("private-value");
    expect(group.cleanupUncertain).toBe(true);
    expect(release).not.toHaveBeenCalled();
    await expect(group.adopted!.stop()).resolves.toEqual({ status: "stopped" });
    expect(group.cleanupUncertain).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    await group.adopted!.stop();
    deleteSession(group.id);
  }
});

it("keeps tracking after a synchronous probe failure until confirmed exit", async () => {
  vi.useFakeTimers();
  const release = vi.fn();
  const probe = vi
    .fn(async () => false)
    .mockImplementationOnce(() => {
      throw new Error("probe unavailable");
    });
  const group = adoptSandboxGroup(
    createProcessSessionFixture({ id: "parent" }),
    probe,
    async () => true,
    release,
  );
  try {
    await vi.advanceTimersByTimeAsync(2000);
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4000);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(1);
    expect(group.exited).toBe(true);
  } finally {
    await group.adopted!.stop();
    deleteSession(group.id);
    vi.useRealTimers();
  }
});

it("keeps a tracked group open when Stop falls back to best-effort cleanup", async () => {
  const release = vi.fn();
  const terminate = vi.fn(async () => true).mockResolvedValueOnce(false);
  const group = adoptSandboxGroup(
    createProcessSessionFixture({ id: "parent" }),
    async () => true,
    terminate,
    release,
  );
  try {
    await expect(group.adopted!.stop()).resolves.toMatchObject({ status: "uncertain" });
    expect(group.exited).toBe(false);
    expect(release).not.toHaveBeenCalled();
    await expect(group.adopted!.stop()).resolves.toEqual({ status: "stopped" });
    expect(release).toHaveBeenCalledOnce();
  } finally {
    await group.adopted!.stop();
    deleteSession(group.id);
  }
});
