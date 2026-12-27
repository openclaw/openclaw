import { expect, it, vi } from "vitest";
import { adoptSandboxGroup } from "./bash-process-adopted.js";
import { deleteSession } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { createProcessTool } from "./bash-tools.process.js";

it("offers the same process kill after the launching turn has ended", async () => {
  const scopeKey = "sandbox-retry";
  const tool = createProcessTool({ scopeKey });
  const terminate = vi
    .fn(async () => {})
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
    .fn(async () => {})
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
    async () => {},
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
