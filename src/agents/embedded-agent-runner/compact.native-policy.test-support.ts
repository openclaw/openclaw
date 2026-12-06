import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createAssistant,
  createAssistantResultStream,
  testModel,
} from "../sessions/agent-session-loop-correctness.test-support.js";
import { checkpointText } from "../sessions/compaction/checkpoint.test-support.js";
import type { createDelegateCompactionFixture } from "./compact.delegate.test-support.js";
import { hookRunner } from "./compact.hooks.harness.js";

/** Real native delegate regressions reuse the durable suite's external provider fixture. */
export function registerNativeCompactionPolicyTests(params: {
  createFixture: () => ReturnType<typeof createDelegateCompactionFixture>;
  runtime: () => {
    sessions: typeof import("../sessions/index.js");
    accessor: typeof import("../../config/sessions/session-accessor.js");
    workspaceDir: string;
    accounting: typeof import("./run/compaction-accounting-bridge.js");
    delegate: typeof import("../../context-engine/delegate.js").delegateCompactionToRuntime;
    requestBudgets: typeof import("../sessions/compaction/request-budget.js");
  };
}) {
  it("reports retained content estimates without substituting assistant usage accounting", async () => {
    const { sessions, workspaceDir, delegate } = params.runtime();
    const fixture = await params.createFixture();
    const manager = await sessions.SessionManager.openAsync(fixture.target, workspaceDir);
    await manager.appendResetBoundaryAsync("new");
    await manager.appendMessageAsync({ role: "user", content: "Earlier task", timestamp: 1 });
    await manager.appendMessageAsync({ role: "user", content: "Continue", timestamp: 2 });
    await manager.appendMessageAsync({
      ...createAssistant(testModel, "Ready.", "stop", 4000),
      timestamp: Date.now() + 60_000,
    });
    const result = await delegate({ ...fixture.delegateParams, currentTokenCount: 10_000 });
    expect(result).toMatchObject({ ok: true, compacted: true });
    const restored = await sessions.SessionManager.openAsync(fixture.target, workspaceDir);
    const committed = restored.getBranch().findLast((entry) => entry.type === "compaction");
    const { estimateTokens } =
      await import("../../../packages/agent-core/src/harness/compaction/compaction.js");
    const { sanitizeCompactionReplayMessages } = await import("../compaction-replay.js");
    const expected = sanitizeCompactionReplayMessages(
      restored.buildSessionContext().messages,
    ).reduce((sum, message) => sum + estimateTokens(message), 0);
    expect(committed?.tokensAfter).toBe(4001);
    expect(expected).toBeLessThan(500);
    expect(result.result?.tokensAfter).toBe(expected);
    expect(fixture.recordCompaction).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tokensAfter: 4001 }),
    );
  });

  it.each([
    { budgeted: false, observed: 100, standalone: false },
    { budgeted: false, observed: undefined, standalone: false },
    { budgeted: true, observed: 100, standalone: false },
    { budgeted: false, observed: 100_000, standalone: true },
  ])(
    "keeps native reporting separate from committed accounting (budgeted=$budgeted, observed=$observed)",
    async ({ budgeted, observed, standalone }) => {
      const { sessions, workspaceDir, accounting, delegate, requestBudgets } = params.runtime();
      const fixture = await params.createFixture();
      const manager = await sessions.SessionManager.openAsync(fixture.target, workspaceDir);
      await manager.appendResetBoundaryAsync("new");
      await manager.appendMessageAsync({
        role: "user",
        content: "Review the earlier task.",
        timestamp: 1,
      });
      await manager.appendMessageAsync({ role: "user", content: "Continue", timestamp: 2 });
      fixture.stream.mockImplementation((activeModel) =>
        createAssistantResultStream(
          createAssistant(activeModel, [
            { type: "text", text: checkpointText({ Goal: "s".repeat(4_000) }) },
          ]),
        ),
      );
      const requestBudget = {
        contextWindow: 128_000,
        reserveTokens: 100,
        fixedTokens: 100,
        pendingTokens: 37,
      };
      const config: OpenClawConfig = fixture.runtimeContext.config;
      const runtimeContext = {
        ...fixture.runtimeContext,
        config,
        trigger: budgeted ? ("budget" as const) : ("manual" as const),
      };
      if (standalone) {
        await manager.appendCustomEntryAsync("openclaw.system-prompt", {
          tools: [
            {
              name: "prior_tool",
              description: "retained tool wording ".repeat(1200),
              parameters: { type: "object", properties: {} },
            },
          ],
        });
      }
      accounting.attachCompactionAccountingRecorder(runtimeContext, {
        ...(budgeted ? { requestBudget } : {}),
        recordCompaction: fixture.recordCompaction,
      });
      const result = await delegate({
        ...fixture.delegateParams,
        runtimeContext,
        currentTokenCount: observed,
      });
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, compacted: true });
      const restored = await sessions.SessionManager.openAsync(fixture.target, workspaceDir);
      const committed = restored.getBranch().findLast((entry) => entry.type === "compaction");
      expect(committed?.tokensAfter).toBeGreaterThan(100);
      expect(fixture.recordCompaction).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ tokensAfter: committed?.tokensAfter }),
      );
      const { estimateTokens } =
        await import("../../../packages/agent-core/src/harness/compaction/compaction.js");
      const { sanitizeCompactionReplayMessages } = await import("../compaction-replay.js");
      const expected = standalone
        ? sanitizeCompactionReplayMessages(restored.buildSessionContext().messages).reduce(
            (sum, message) => sum + estimateTokens(message),
            0,
          )
        : budgeted
          ? requestBudgets.estimateCompactedRequestTokens(restored.buildSessionContext().messages, {
              ...requestBudget,
              pendingTokens: 0,
            })
          : undefined;
      expect(result.result?.tokensAfter).toBe(expected);
      expect(hookRunner.runAfterCompaction).toHaveBeenCalledWith(
        expect.objectContaining({ tokenCount: expected }),
        expect.anything(),
      );
    },
  );
}
