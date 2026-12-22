import { describe, expect, it, vi } from "vitest";
import {
  createManager,
  environment,
  workspaceTransfer,
} from "./node-worker-tunnel.test-support.js";
import { WorkerEnvironmentMutationPendingError } from "./store-errors.js";
describe("node-worker-tunnel shutdown settlement", () => {
  it.each(["ordinary", "pending-without-settlement", "pending-after-settlement"] as const)(
    "preserves %s stored-owner failures",
    async (kind) => {
      const record = environment();
      const error =
        kind === "ordinary"
          ? new Error("Stored owner is unreadable")
          : new WorkerEnvironmentMutationPendingError(record.environmentId);
      const getEnvironment = vi.fn(() => {
        throw error;
      });
      const closeAll = vi.fn(async () => {});
      const manager = createManager(record, {
        getEnvironment,
        workspaceTransfer: workspaceTransfer({ closeAll }),
      });
      const settlement = kind === "pending-without-settlement" ? undefined : Promise.resolve();

      await expect(manager.stopAll(settlement)).rejects.toBe(error);
      expect(getEnvironment).toHaveBeenCalledTimes(kind === "pending-after-settlement" ? 2 : 1);
      expect(closeAll).toHaveBeenCalledOnce();
    },
  );
});
