// The registry activation owns the sweeper's custody readiness, including in-process restarts.
// Preserve the restart world setup before modules that consume it.
// oxfmt-ignore
import { resolveGateway, useRestartCustodyWorld } from "./subagent-registry.restart-custody.test-support.js";
import { expect, it, vi } from "vitest";
import { activateSubagentRegistry } from "./subagent-registry.test-helpers.js";

const captured = vi.hoisted(() => ({ ready: undefined as (() => boolean) | undefined }));
vi.mock("./subagent-registry-sweeper.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-registry-sweeper.js")>();
  return {
    ...actual,
    createSubagentRegistrySweeper: (
      params: Parameters<typeof actual.createSubagentRegistrySweeper>[0],
    ) => {
      captured.ready = params.isContinuationCustodyReady;
      return actual.createSubagentRegistrySweeper(params);
    },
  };
});

useRestartCustodyWorld();

it("re-arms continuation custody readiness for every registry activation", async () => {
  expect(captured.ready).toBeTypeOf("function");
  for (const cycle of [1, 2]) {
    const activation = activateSubagentRegistry(resolveGateway);
    expect(captured.ready?.(), `activation ${cycle} must close the gate`).toBe(false);
    await activation;
    expect(captured.ready?.()).toBe(true);
  }
});
