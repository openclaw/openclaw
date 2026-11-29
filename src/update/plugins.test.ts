import { expect, it, vi } from "vitest";
import { CliPluginInvocationResources } from "../cli/plugin-invocation-resources.js";
import {
  runOutsidePluginLifecycleLease,
  withPluginLifecycleLease,
} from "../plugins/plugin-lifecycle-lease.js";
import * as cohort from "../plugins/update-cohort.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { maintainPlugins } from "./plugins.js";

it("releases the plugin lifecycle lease when the executable interrupts maintenance", async () => {
  await withOpenClawTestState(
    { label: "interrupted-plugin-maintenance", scenario: "minimal" },
    async () => {
      const invocation = new CliPluginInvocationResources();
      const interrupted = new DOMException("CLI stopping (SIGTERM)", "AbortError");
      const tryLease = () =>
        withPluginLifecycleLease({ waitMs: 0 }, async (lease) => lease.assertOwned());
      let commandWasCancelled = false;
      const update = vi
        .spyOn(cohort, "convergePluginReleaseCohort")
        .mockImplementationOnce(async ({ beforePersistentEffect }) => {
          await expect(runOutsidePluginLifecycleLease(tryLease)).rejects.toMatchObject({
            outcome: { kind: "held" },
          });
          // Interrupt at a package operation, while maintenance still owns the real lease.
          const commandSignal = resolveCommandProcessSignal();
          invocation.beginClose(interrupted);
          commandWasCancelled = commandSignal?.aborted === true;
          beforePersistentEffect?.();
          throw new Error("Interrupted maintenance still admitted a package write");
        });
      try {
        await expect(
          invocation.run(() =>
            maintainPlugins({ channel: "stable", timeoutMs: 1_000, acceptCapabilities: false }),
          ),
        ).rejects.toBe(interrupted);
        expect(commandWasCancelled).toBe(true);
        await expect(tryLease()).resolves.toBeUndefined();
      } finally {
        update.mockRestore();
        await invocation.release();
      }
    },
  );
});
