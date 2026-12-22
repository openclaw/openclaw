import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import * as storeTargets from "../config/sessions/session-store-target-runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { prepareAgentRestartRecovery } from "./session-restart-resume.js";
it("limits restart discovery to the default store being admitted", ({ signal }) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {}, other: {} } } };
    setRuntimeConfigSnapshot(cfg);
    using inventory = vi.spyOn(storeTargets, "prepareSessionStoreTargetInventoryRead");
    await prepareAgentRestartRecovery({
      context: createContext([], () => cfg),
      signal,
      log: { warn: vi.fn() },
      agentId: "main",
      env: process.env,
      assertCurrent: () => signal.throwIfAborted(),
    });
    expect(inventory.mock.calls.map(([request]) => request.agentIds)).toEqual([["main"]]);
  }));
