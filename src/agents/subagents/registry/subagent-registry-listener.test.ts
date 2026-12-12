import { expect, it, vi } from "vitest";
import { runWithGatewayDetachedWorkAdmission } from "../../../process/gateway-work-admission.js";
import { sessionChanges } from "../../../sessions/session-row-changes.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { createSubagentRegistryListener } from "./subagent-registry-listener.js";
import { createPendingLifecycleScheduler } from "./subagent-registry-pending-lifecycle.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

it("ignores a late runtime change from finished work when no yielded child waits", async () => {
  const runs = new Map<string, SubagentRunRecord>();
  const listener = createSubagentRegistryListener({
    runs,
    pendingLifecycle: createPendingLifecycleScheduler({ runs, completeInBackground: vi.fn() }),
    resumeRequesterSettleWake: vi.fn(),
    adoptPausedSubagentRunIntoSuccessor: async () => false,
    completeSubagentRunWithRecovery: async () => {},
  });
  const warn = vi.spyOn(subagentRegistryLog, "warn");
  listener.ensure();
  try {
    let emitted: Promise<void> | undefined;
    await runWithGatewayDetachedWorkAdmission(async () => {
      // A retry or wait timer that outlives the work that scheduled it.
      emitted = new Promise((resolve) => {
        setTimeout(() => {
          sessionChanges.emit({ sessionKey: "agent:main:main", scope: "runtime" });
          resolve();
        }, 5);
      });
    });
    await emitted;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    expect(warn).not.toHaveBeenCalledWith("requester settlement handler failed", expect.anything());
  } finally {
    listener.reset();
    warn.mockRestore();
  }
});
