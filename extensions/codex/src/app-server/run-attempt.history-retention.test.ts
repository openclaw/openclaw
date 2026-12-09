import { expectCollected } from "openclaw/plugin-sdk/test-env";
import { expect, it, onTestFinished, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createCodexRuntimePlanFixture,
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";

const observed = vi.hoisted(() => ({ history: [] as WeakRef<object>[] }));

vi.mock("./run-attempt-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./run-attempt-context.js")>();
  return {
    ...actual,
    prepareCodexAttemptContext: async (
      ...args: Parameters<typeof actual.prepareCodexAttemptContext>
    ) => {
      const context = await actual.prepareCodexAttemptContext(...args);
      observed.history.push(new WeakRef(context.historyState));
      return context;
    },
  };
});

setupRunAttemptTestHooks();

it.skipIf(Boolean(process.versions.bun))(
  "releases a finished attempt's history while its Codex client stays open",
  async () => {
    const harness = createStartedThreadHarness();
    const params = Object.assign(createTestParams(), {
      runtimePlan: createCodexRuntimePlanFixture(),
    });
    onTestFinished(await bindProductionHarnessHostCapabilitiesForTest(params));
    const run = runCodexAppServerAttempt(params, { nativeHookRelay: { enabled: false } });
    await run.waitForTurnAccepted();
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    expect(readAttemptTerminal(await run)).toMatchObject({ aborted: false, timedOut: false });

    expect(observed.history).toHaveLength(1);
    vi.clearAllMocks();
    await expectCollected(...observed.history);
  },
);
