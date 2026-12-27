import { expect, it, vi } from "vitest";
import { adoptSandboxGroup } from "./bash-process-adopted.js";
import { drainAgentExecProcesses, stopSessionExecProcesses } from "./bash-process-control.js";
import {
  addSession,
  deleteSession,
  markExited,
  settleExecSessionFinalization,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";

it.each([
  ["Session", "confirmed"],
  ["Session", "uncertain"],
  ["Agent", "confirmed"],
  ["Agent", "uncertain"],
  ["Session", "workspace failure"],
])("%s drain follows a late sandbox handoff: %s", async (target, result) => {
  const scopeKey = "late-handoff";
  const agentId = "draining-agent";
  const launcher = createProcessSessionFixture({ id: "launcher", startedAt: 1 });
  launcher.scopeKey = scopeKey;
  launcher.agentId = agentId;
  launcher.finalizing = true;
  addSession(launcher);
  const assertCurrent = vi.fn();
  const drain =
    target === "Session"
      ? stopSessionExecProcesses([scopeKey], assertCurrent, 2)
      : drainAgentExecProcesses(agentId, assertCurrent);

  const terminate = vi.fn(async () => {});
  if (result === "uncertain") {
    terminate.mockRejectedValueOnce(new Error("permission denied"));
  }
  const group = adoptSandboxGroup(launcher, async () => true, terminate);
  group.cleanupUncertain = true;
  const unrelatedStop = vi.fn(async () => {});
  const unrelated = adoptSandboxGroup(
    {
      ...launcher,
      // New command in the archived scope, or a different agent.
      startedAt: 3,
      agentId: target === "Session" ? agentId : "other-agent",
    },
    async () => true,
    unrelatedStop,
  );
  launcher.finalizationFailed = result === "workspace failure";
  markExited(launcher, 0, null, "completed");
  settleExecSessionFinalization(launcher);
  try {
    expect(launcher.requestCancelled).toBe(true);
    if (result === "confirmed") {
      await expect(drain).resolves.toBeUndefined();
    } else {
      await expect(drain).rejects.toThrow(/command cleanup is still draining/);
    }
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(group.exited).toBe(result !== "uncertain");
    expect(unrelatedStop).not.toHaveBeenCalled();
  } finally {
    for (const session of [group, unrelated]) {
      await session.adopted!.stop();
      deleteSession(session.id);
    }
    deleteSession(launcher.id);
  }
});
