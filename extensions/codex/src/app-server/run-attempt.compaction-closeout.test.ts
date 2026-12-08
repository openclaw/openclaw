import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { describe, expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { resolveCodexAppServerHomeDir } from "./auth-start-options.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { ownCodexInferenceClient } from "./inference-routing.js";
import { itemNotification } from "./protocol.test-helpers.js";
import { readManagedInstructions } from "./run-attempt-continuity.test-support.js";
import {
  createCodexRuntimePlanFixture,
  createParams,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

type TestParams = ReturnType<typeof createTestParams>;

describe("runCodexAppServerAttempt compaction closeout", () => {
  it("closes visible compaction after client loss without making observed work replayable", async () => {
    const started = createDeferred<void>();
    const onAgentEvent = vi.fn<NonNullable<TestParams["onAgentEvent"]>>((event) => {
      if (event.stream === "compaction" && event.data.phase === "start") {
        started.resolve();
      }
    });
    const harness = createStartedThreadHarness();
    const run = runCodexAppServerAttempt({ ...createTestParams(), onAgentEvent });
    try {
      await run.waitForTurnAccepted();
      await harness.notify(
        itemNotification("item/started", { type: "contextCompaction", id: "compact-client-loss" }),
      );
      await Promise.race([
        started.promise,
        run.then(() => {
          throw new Error("Attempt ended before compaction progress started");
        }),
      ]);
      const transportError =
        'codex app-server exited: code=137 signal=SIGKILL stderr="worker exhausted"';
      harness.close(new Error(transportError));
      const result = await run;
      expect(readAttemptTerminal(result)).toMatchObject({
        promptError: "codex app-server client closed before turn completed",
        aborted: false,
        timedOut: false,
      });

      expect(result.codexAppServerFailure).toMatchObject({
        kind: "client_closed_before_turn_completed",
        transport: "stdio",
        threadId: "thread-1",
        turnId: "turn-1",
        diagnostics: { transportError },
        replaySafe: false,
        replayBlockedReason: "active_item",
      });
      expect(result.itemLifecycle).toEqual({ startedCount: 1, completedCount: 0, activeCount: 0 });
      expect(result.compactionCount).toBeUndefined();
      expect(
        onAgentEvent.mock.calls
          .map(([event]) => event)
          .filter((event) => event.stream === "compaction"),
      ).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ phase: "start", itemId: "compact-client-loss" }),
        }),
        expect.objectContaining({
          data: expect.objectContaining({
            phase: "end",
            itemId: "compact-client-loss",
            completed: false,
          }),
        }),
      ]);
    } finally {
      harness.close();
      await run.catch(() => {});
    }
  });

  it("keeps source-delivery guidance on the parent-local relay across native compaction", async () => {
    const agentDir = path.join(tempDir, "compaction-relay-agent");
    const codexHome = resolveCodexAppServerHomeDir(agentDir);
    const harness = createStartedThreadHarness(
      async (method) => (method === "account/read" ? { account: { type: "apiKey" } } : undefined),
      { persistedThreads: [], codexHome },
    );
    ownCodexInferenceClient(harness.client);
    const params = createParams(path.join(tempDir, "compaction-relay.jsonl"), tempDir);
    params.agentDir = agentDir;
    setCodexTestModelSupportsTools(params, true);
    params.runtimePlan = createCodexRuntimePlanFixture();
    params.messageChannel = "telegram";
    params.currentChannelId = "123";
    setCodexTestToolFactory(params, () => [createRuntimeDynamicTool("message")]);
    const run = runCodexAppServerAttempt(params);
    try {
      await run.waitForTurnAccepted();
      await harness.notify(
        itemNotification("item/started", { type: "contextCompaction", id: "compact-relay" }),
      );
      await harness.notify(
        itemNotification("item/completed", { type: "contextCompaction", id: "compact-relay" }),
      );

      expect(harness.requests.filter(({ method }) => method === "thread/inject_items")).toEqual([]);
      const turnStart = harness.requests.findLast(({ method }) => method === "turn/start")?.params;
      const instructions = readManagedInstructions(harness.client, turnStart);
      expect(instructions).toContain("<openclaw_source_delivery>");
      expect(instructions).toContain("`message(action=send, final=false)`");

      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      const result = await run;
      expect(readAttemptTerminal(result).promptError).toBeNull();
    } finally {
      harness.close();
      await run.catch(() => {});
    }
  });

  it("restores source-delivery guidance via developer handoff after compaction when unproxied", async () => {
    const harness = createStartedThreadHarness();
    const params = createParams(path.join(tempDir, "compaction-unproxied.jsonl"), tempDir);
    setCodexTestModelSupportsTools(params, true);
    params.runtimePlan = createCodexRuntimePlanFixture();
    params.messageChannel = "telegram";
    params.currentChannelId = "123";
    setCodexTestToolFactory(params, () => [createRuntimeDynamicTool("message")]);
    const run = runCodexAppServerAttempt(params);
    try {
      await run.waitForTurnAccepted();
      await harness.notify(
        itemNotification("item/started", { type: "contextCompaction", id: "compact-unproxied" }),
      );
      await harness.notify(
        itemNotification("item/completed", { type: "contextCompaction", id: "compact-unproxied" }),
      );

      await vi.waitFor(() => {
        const injected = harness.requests.filter(({ method }) => method === "thread/inject_items");
        expect(injected).toHaveLength(1);
        expect(injected[0]?.params).toMatchObject({
          threadId: "thread-1",
          items: [
            {
              type: "message",
              role: "developer",
              content: [
                {
                  type: "input_text",
                  text: expect.stringContaining("`message(action=send, final=false)`"),
                },
              ],
            },
          ],
        });
      });

      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      const result = await run;
      expect(readAttemptTerminal(result).promptError).toBeNull();
    } finally {
      harness.close();
      await run.catch(() => {});
    }
  });
});
