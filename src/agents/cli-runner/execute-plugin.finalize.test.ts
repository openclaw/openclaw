import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { withPluginRuntimeGenerationRegistryScope } from "../../plugins/runtime/generation-state.js";
import {
  closePluginTestAdmissions,
  createExecution,
  runPlugin,
  SUCCESS_RESULT,
} from "./execute-plugin.test-support.js";

type FinalizeRelay = (stop: { stopHookActive: boolean; lastAssistantMessage?: string }) => unknown;
const relayOf = (execution: unknown) =>
  (execution as { runBeforeAgentFinalize?: FinalizeRelay }).runBeforeAgentFinalize;

afterEach(() => {
  resetGlobalHookRunner();
  closePluginTestAdmissions();
});

describe("plugin-owned CLI before_agent_finalize relay", () => {
  it("runs the hook with the run's identity and gates revision feedback like model input", async () => {
    const hook = vi.fn((_event: unknown, _ctx: unknown) => ({
      action: "revise" as const,
      reason: "check the secret",
    }));
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "before_agent_finalize", handler: hook }]),
    );
    const { context } = await createExecution();
    Object.assign(context.params, { messageChannel: "telegram", senderId: "sender-1" });
    context.beforeModelRequest = vi.fn(async ({ prompt }) => ({
      prompt: prompt.replace("secret", "[redacted]"),
      prependContext: "Untrusted:",
    }));
    let decision: unknown;
    await runPlugin(context, async function* (execution) {
      decision = await relayOf(execution)?.({
        stopHookActive: false,
        lastAssistantMessage: "Done.",
      });
      yield SUCCESS_RESULT;
    });

    expect(decision).toMatchObject({
      action: "revise",
      reason: "Untrusted:\n\ncheck the [redacted]",
    });
    const [event, ctx] = hook.mock.calls[0] ?? [];
    const { runId, sessionId } = context.params;
    expect(event).toMatchObject({ runId, sessionId, lastAssistantMessage: "Done." });
    expect(ctx).toMatchObject({ runId, channel: "telegram", senderId: "sender-1" });
  });

  it("runs the admitted turn's handler when a warm transport retains an earlier scope", async () => {
    const oldHook = vi.fn(() => ({ action: "continue" as const }));
    const previous = createMockPluginRegistry([
      { hookName: "before_agent_finalize", handler: oldHook },
    ]);
    const transportScope = withPluginRuntimeGenerationRegistryScope(previous, () =>
      AsyncLocalStorage.snapshot(),
    );
    const current = createMockPluginRegistry([
      {
        hookName: "before_agent_finalize",
        handler: () => ({ action: "revise" as const, reason: "current check" }),
      },
    ]);
    initializeGlobalHookRunner(current);
    const { context } = await createExecution();
    let decision: unknown;
    await withPluginRuntimeGenerationRegistryScope(current, () =>
      runPlugin(context, async function* (execution) {
        decision = await transportScope(() => relayOf(execution)?.({ stopHookActive: false }));
        yield SUCCESS_RESULT;
      }),
    );

    expect(decision).toMatchObject({ action: "revise", reason: "current check" });
    expect(oldHook).not.toHaveBeenCalled();
  });
});
