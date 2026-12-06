import { expect, it, onTestFinished, vi } from "vitest";
import * as coreTools from "../agents/agent-tools.async.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { bindScheduledExecutionContext } from "./execution-context-registry.js";
import { buildScheduledExecutionContext } from "./execution-context.js";
import type { ScheduledExecutionContext, ScheduledOccurrence } from "./scheduled-occurrence.js";
import * as mcpTools from "./trigger-script-mcp.js";
import { createCronScriptRuntime } from "./trigger-script.js";
import type { CronStoredJob } from "./types.js";

it.each(["main", "isolated"] as const)(
  "uses the admitted sender for core and MCP preparation on the %s script path",
  async (sessionTarget) => {
    const state = await createOpenClawTestState({ prefix: "openclaw-cron-script-sender-" });
    onTestFinished(async () => {
      vi.restoreAllMocks();
      await state.cleanup();
    });
    // Observe the construction boundaries without executing any tool or starting an MCP server.
    const createCore = vi
      .spyOn(coreTools, "createOpenClawCodingToolsInternalAsync")
      .mockResolvedValue([]);
    const acquireMcp = vi.spyOn(mcpTools, "acquireCronScriptMcpTools").mockReturnValue(undefined);
    const runtime = createCronScriptRuntime({
      config: { agents: { defaults: { workspace: state.workspaceDir, skipBootstrap: true } } },
      loadPluginRegistry: () => createTestRegistry([]),
      runHeadless: async () => ({ status: "completed", value: {}, output: [], toolCallCount: 0 }),
    });
    const sourceConversation = { sessionKey: "agent:main:dashboard:parent", sessionId: "parent" };
    const job: CronStoredJob = {
      ...makeCronJob({
        sessionTarget,
        payload: {
          kind: "script",
          script: "return { state: typeof MCP };",
          toolsAllow: ["sessions", "probe__*"],
        },
      }),
      sourceConversation,
      createdActor: { type: "human", source: "profile", id: "synthetic-profile" },
    };
    // Change the admission fact on the same prepared runtime, without an operator source.
    for (const owner of [true, false]) {
      const occurrence: ScheduledOccurrence = {
        mint: ({ runId, agentId, runSessionKey, toolsAllow }) => {
          const result = buildScheduledExecutionContext(job, {
            trigger: "cron",
            occurrence: { runId, executionRevision: "" },
            agentId,
            runSessionKey,
            agentMainSessionKey: "agent:main:main",
            agentSandboxMode: "off",
            parentRow: {
              sessionId: sourceConversation.sessionId,
              archived: false,
              sandboxRequired: false,
            },
            requesterCheck: { owner },
            resolvedToolsAllow: toolsAllow,
          });
          if (result.status !== "ready") {
            throw new Error("Expected an admitted synthetic occurrence");
          }
          let context: ScheduledExecutionContext | undefined;
          let release: (() => void) | undefined;
          return {
            result,
            bind(run, assertCurrent) {
              context = { ...result.facts, assertCurrent };
              release = bindScheduledExecutionContext(run, context);
            },
            current: () => context,
            release: () => release?.(),
          };
        },
        release() {},
      };
      await expect(
        runtime.executePayload({ job, occurrence, deliveryAttemptFence: null }),
      ).resolves.toMatchObject({
        kind: "completed",
      });
      const core = createCore.mock.lastCall?.[0];
      const mcp = acquireMcp.mock.lastCall?.[0];
      expect(core?.senderIsOwner).toBe(owner ? undefined : false);
      expect(mcp?.capabilityProfile.sender.isOwner).toBe(owner ? undefined : false);
      expect(core?.conversationCapabilityProfile).toBe(mcp?.capabilityProfile);
    }
    expect(createCore).toHaveBeenCalledTimes(2);
    expect(acquireMcp).toHaveBeenCalledTimes(2);
  },
);
