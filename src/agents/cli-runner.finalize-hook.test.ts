import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { withPluginRuntimeGenerationRegistryScope } from "../plugins/runtime/generation-state.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import {
  closePluginTestAdmissions,
  createExecution,
  SUCCESS_RESULT,
} from "./cli-runner/execute-plugin.test-support.js";

type Stop = { stopHookActive: boolean; lastAssistantMessage?: string };
type Relay = (stop: Stop) => Promise<unknown>;
const promptOf = (event: unknown) => (event as { payload: { prompt: string } }).payload.prompt;
const finalizeHook = (reason: string) => ({
  hookName: "before_agent_finalize",
  handler: vi.fn((_event: unknown, _ctx: unknown) => ({ action: "revise" as const, reason })),
});

// Runs one plugin-owned CLI turn whose backend answers a native Stop through the relay.
async function relayStop(
  setup: (context: Awaited<ReturnType<typeof createExecution>>["context"]) => void = () => {},
  scope: (relay: () => Promise<unknown>) => Promise<unknown> = (relay) => relay(),
) {
  const { context } = await createExecution();
  context.preparedBackend.backend.jsonlDialect = "claude-stream-json";
  context.backendResolved.bundleMcp = false;
  setup(context);
  let decision: unknown;
  context.executionTarget = {
    kind: "plugin",
    async *execute(execution) {
      const relay = (execution as { runBeforeAgentFinalize?: Relay }).runBeforeAgentFinalize;
      decision = await scope(async () =>
        relay?.({ stopHookActive: false, lastAssistantMessage: "Done." }),
      );
      yield SUCCESS_RESULT;
    },
  };
  await runPreparedCliAgent(context);
  return { context, decision };
}

afterEach(() => {
  resetGlobalHookRunner();
  closePluginTestAdmissions();
});

describe("CLI before_agent_finalize relay", () => {
  it("runs the hook with the run's identity and gates the reason like model input", async () => {
    const finalize = finalizeHook("check the secret");
    const request = async (event: unknown) => ({
      payload: {
        prompt: promptOf(event).replace("secret", "[redacted]"),
        prependContext: "Untrusted:",
      },
    });
    initializeGlobalHookRunner(
      createMockPluginRegistry([finalize, { hookName: "before_model_request", handler: request }]),
    );
    const { context, decision } = await relayStop((prepared) =>
      Object.assign(prepared.params, { messageChannel: "telegram", senderId: "sender-1" }),
    );

    expect(decision).toEqual({ action: "revise", reason: "Untrusted:\n\ncheck the [redacted]" });
    const [event, ctx] = finalize.handler.mock.calls[0] ?? [];
    const { runId, sessionId } = context.params;
    expect(event).toMatchObject({ runId, sessionId, lastAssistantMessage: "Done." });
    expect(ctx).toMatchObject({ runId, channel: "telegram", senderId: "sender-1" });
  });

  it("drops a revision the model request gate rejects", async () => {
    const reject = async (event: unknown) =>
      promptOf(event).includes("check") ? { payload: { prompt: 1 } } : undefined;
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        finalizeHook("check it"),
        { hookName: "before_model_request", handler: reject },
      ]),
    );

    expect((await relayStop()).decision).toEqual({ action: "continue" });
  });

  it("runs the admitted turn's handler when a warm transport retains an earlier scope", async () => {
    const old = finalizeHook("old check");
    const transportScope = withPluginRuntimeGenerationRegistryScope(
      createMockPluginRegistry([old]),
      () => AsyncLocalStorage.snapshot(),
    );
    const current = createMockPluginRegistry([finalizeHook("current check")]);
    initializeGlobalHookRunner(current);
    const { decision } = await withPluginRuntimeGenerationRegistryScope(current, () =>
      relayStop(undefined, (relay) => transportScope(relay)),
    );

    expect(decision).toEqual({ action: "revise", reason: "current check" });
    expect(old.handler).not.toHaveBeenCalled();
  });
});
