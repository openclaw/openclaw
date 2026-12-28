import { describe, expect, it, vi } from "vitest";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { unadmittedScheduledOccurrence } from "../cron/scheduled-occurrence.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { createGatewayCronAgentDeps } from "./server-cron-agent-run.js";

const { runCronIsolatedAgentTurn } = vi.hoisted(() => ({
  runCronIsolatedAgentTurn: vi.fn(),
}));
vi.mock("../cron/isolated-agent.js", () => ({ runCronIsolatedAgentTurn }));
vi.mock("./plugin-command-scheduled-run.js", () => ({
  runPluginCommandScheduledTurn: async () => undefined,
}));

describe("Gateway cron agent runs", () => {
  it("prepares the model run only after Gateway startup finishes", async () => {
    const order: string[] = [];
    runCronIsolatedAgentTurn.mockImplementationOnce(async () => {
      order.push("model run");
      return { status: "ok" };
    });
    const startup = Promise.withResolvers<void>();
    const startupChecked = Promise.withResolvers<void>();
    const context = createDirectChatContext();
    Object.defineProperty(context, "startupMethodsReady", {
      get: () => {
        startupChecked.resolve();
        return startup.promise;
      },
    });
    const { runIsolatedAgentJob } = createGatewayCronAgentDeps({
      deps: {},
      storePath: "/tmp/cron-agent-run-startup",
      resolveCronAgent: () => ({ agentId: "main", cfg: {} }),
      resolveGatewayContext: () => context,
    });

    const run = runIsolatedAgentJob({
      job: makeCronJob({}),
      message: "hello",
      occurrence: unadmittedScheduledOccurrence("not admitted in this test"),
      deliveryAttemptFence: null,
    });
    await Promise.race([startupChecked.promise, run]);
    order.push("startup finished");
    startup.resolve();

    await expect(run).resolves.toEqual({ status: "ok" });
    expect(order).toEqual(["startup finished", "model run"]);
  });
});
