import { describe, expect, it } from "vitest";
import {
  createNodeBootstrapFixture,
  createWorkerArchiveFixture,
} from "./crabbox-worker-node-enrollment.test-support.js";
import { commandResult, nodeEnrollmentFixture } from "./crabbox-worker-provider.test-support.js";
import {
  createWarmProvider,
  PROFILE,
  OPERATION_ID,
  LEASE_ID,
} from "./crabbox-worker-warm-image.test-support.js";

describe("ordinary cloud runtime preparation", () => {
  it.each([false, true])(
    "uses enrollment to top up the node runtime without a separate native run (setup failure=%s)",
    async (fail) => {
      const events: string[] = [];
      const profile = { ...PROFILE, warmImage: false };
      const windowMs = 95 * 60_000;
      const workerBundle = createWorkerArchiveFixture();
      const nodeBootstrap = createNodeBootstrapFixture();
      const { provider, calls } = createWarmProvider(async ({ argv, options }) => {
        if (argv[1] === "run") {
          const script = String(options?.input);
          const descriptor = script.match(/const workerBundle = (.*);/)![1]!;
          const artifact = descriptor === "undefined" ? undefined : JSON.parse(descriptor);
          expect(options.timeoutMs).toBe(windowMs);
          expect(artifact).toBeUndefined();
          events.push("enrollment setup");
          expect(script).toContain("await downloadArchive(bootstrap,");
          expect(script).not.toContain(nodeBootstrap.token);
          return commandResult({ code: fail ? 1 : 0 });
        }
        return undefined;
      });
      const provision = provider.provision(profile, OPERATION_ID, {
        nodeBootstrapTimeoutMs: windowMs,
        assertCurrent: () => {},
        prepareNodeRuntime: async () => {
          events.push("runtime grant");
          return { nodeBootstrap, workerBundle, bootstrapTimeoutMs: windowMs };
        },
        beginNodeEnrollment: async () => {
          events.push("enrollment grant");
          return {
            ...nodeEnrollmentFixture("synthetic-setup", "Cloud worker test"),
            bootstrapTimeoutMs: windowMs,
          };
        },
      });
      if (fail) {
        await expect(provision).rejects.toThrow("node enrollment setup");
        expect(events).toEqual(["enrollment grant", "enrollment setup"]);
        expect(calls.filter(({ argv }) => argv[1] === "stop")).toHaveLength(1);
      } else {
        await expect(provision).resolves.toMatchObject({ leaseId: LEASE_ID });
        expect(events).toEqual(["enrollment grant", "enrollment setup"]);
        expect(calls.filter(({ argv }) => argv[1] === "run")).toHaveLength(1);
      }
    },
  );
});
