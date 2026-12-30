export * from "./subagent-announce-delivery.js";

import { expect, it, vi } from "vitest";
import { setSubagentAnnounceDeliveryDepsForTest } from "./subagent-announce-overrides.test-support.js";

export const testing = {
  setDepsForTest: setSubagentAnnounceDeliveryDepsForTest,
};

type RunDescendantWake = typeof import("./subagent-announce-descendant-wake.js").runDescendantWake;
type AnnounceRuntime = typeof import("./subagent-announce.runtime.js");

export function registerDescendantWakeCurrencyTests({
  createRoleRestrictedInProcessGatewayMock,
  createGatewayMock,
  runDescendantWake,
}: {
  runDescendantWake: RunDescendantWake;
  createRoleRestrictedInProcessGatewayMock: (response: Record<string, unknown>) => {
    cfg: ReturnType<AnnounceRuntime["getRuntimeConfig"]>;
    dispatchGatewayMethodInProcess: AnnounceRuntime["dispatchGatewayMethodInProcess"];
  };
  createGatewayMock: (
    response?: Record<string, unknown>,
  ) => AnnounceRuntime["callSubagentLifecycleGateway"];
}) {
  it.each([
    ["current", {}, 120_000],
    ["changed", { timeouts: { "agents.subagent-announce": 5_000 } }, 5_000],
    ["unavailable", { timeouts: { "agents.subagent-announce": 180_000 } }, 180_000],
    [
      "current",
      {
        timeouts: { "agents.subagent-announce": 5_000 },
        agents: { defaults: { subagents: { announceTimeoutMs: 9_000 } } },
      },
      9_000,
    ],
  ] as const)(
    "settles descendant wakes under restrictive gateway roles with %s currency and config %j",
    async (currency, settings, timeoutMs) => {
      const runId = "descendant-wake-run";
      const childSessionKey = "agent:main:subagent:nested-parent";
      const { cfg, dispatchGatewayMethodInProcess } = createRoleRestrictedInProcessGatewayMock({
        runId,
      });
      const replaceSubagentRunAfterSteer = vi.fn(async () => true);
      let accepted = false;
      const dispatch = vi.mocked(dispatchGatewayMethodInProcess);
      const dispatchWithRoleCheck = dispatch.getMockImplementation()!;
      dispatch.mockImplementation(async (...args) => {
        const response = await dispatchWithRoleCheck(...args);
        accepted = true;
        return response;
      });
      const callGateway = createGatewayMock({ aborted: true, runIds: [runId] });
      testing.setDepsForTest({
        callGateway,
        dispatchGatewayMethodInProcess,
        getRuntimeConfig: () => ({ ...cfg, ...settings }),
        loadSessionEntryByKey: async () => ({ sessionId: "nested-session", updatedAt: 1 }),
      });

      const woke = await runDescendantWake({
        runId: "nested-parent-run",
        childSessionKey,
        taskLabel: "collect descendant findings",
        findings: "The descendant completed successfully.",
        announceId: "descendant-completion",
        prepareCurrent: async () => {
          if (accepted && currency === "unavailable") {
            throw new Error("currency reader closed");
          }
          return !accepted || currency === "current";
        },
        isChildSessionEffectsAllowed: () => true,
        replaceSubagentRunAfterSteer,
      });

      expect(dispatch).toHaveBeenCalledWith(
        "agent",
        expect.anything(),
        expect.objectContaining({ timeoutMs }),
      );
      expect(woke).toBe(currency === "current");
      if (currency === "current") {
        expect(callGateway).not.toHaveBeenCalled();
        expect(replaceSubagentRunAfterSteer).toHaveBeenCalledWith(
          expect.objectContaining({
            previousRunId: "nested-parent-run",
            nextRunId: runId,
          }),
        );
      } else {
        expect(replaceSubagentRunAfterSteer).not.toHaveBeenCalled();
        expect(callGateway).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "chat.abort",
            params: { sessionKey: childSessionKey, runId },
          }),
        );
      }
    },
  );
}
