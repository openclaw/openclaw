import { describe, expect, it, vi } from "vitest";
import { runBeforeAgentReplyForTurn } from "./before-agent-reply.js";
import { withClaimingHookAdmission } from "./hook-claim-admission.js";
import { initializeGlobalHookRunner, resetGlobalHookRunner } from "./hook-runner-global.js";
import { createHookRunner } from "./hooks.js";
import { createMockPluginRegistry, TEST_PLUGIN_AGENT_CTX } from "./hooks.test-fixtures.js";

const event = { cleanedBody: "hello world" };
describe("before_agent_reply", () => {
  it("rejects revoked handler authority before accepting a claim", async () => {
    let current = true;
    const first = vi.fn(async () => {
      current = false;
      return { handled: true, reply: { text: "stale result" } };
    });
    const nextEffect = vi.fn();
    const runner = createHookRunner(
      createMockPluginRegistry([
        { hookName: "before_agent_reply", handler: first },
        { hookName: "before_agent_reply", handler: nextEffect },
      ]),
    );
    const context = withClaimingHookAdmission(
      { ...TEST_PLUGIN_AGENT_CTX },
      {
        assertCurrent: () => {
          if (!current) {
            throw new Error("root reassigned");
          }
        },
      },
    );

    await expect(runner.runBeforeAgentReply(event, context)).rejects.toThrow("root reassigned");
    expect(first).toHaveBeenCalledOnce();
    expect(nextEffect).not.toHaveBeenCalled();
  });

  it("continues past failures and decliners, then stops at the first claim", async () => {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const failing = vi.fn().mockRejectedValue(new Error("boom"));
    const decliner = vi.fn();
    const claimer = vi.fn(() => ({ handled: true, reply: { text: "first" }, reason: "claim" }));
    const skipped = vi.fn(() => ({ handled: true, reply: { text: "second" } }));
    const runner = createHookRunner(
      createMockPluginRegistry(
        [failing, decliner, claimer, skipped].map((handler) => ({
          hookName: "before_agent_reply",
          handler,
        })),
      ),
      { logger },
    );
    await expect(runner.runBeforeAgentReply(event, TEST_PLUGIN_AGENT_CTX)).resolves.toEqual({
      handled: true,
      reply: { text: "first" },
      reason: "claim",
    });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("failed: boom"));
    expect(decliner).toHaveBeenCalledOnce();
    expect(claimer).toHaveBeenCalledExactlyOnceWith(event, TEST_PLUGIN_AGENT_CTX);
    expect(skipped).not.toHaveBeenCalled();
  });

  it("requires an eligible trigger before invoking a scoped hook", async () => {
    const handler = vi.fn(() => ({ handled: true }));
    const runner = createHookRunner(
      createMockPluginRegistry([
        { hookName: "before_agent_reply", handler, eligibleTriggers: ["heartbeat", "cron"] },
      ]),
    );
    expect(runner.hasHooks("before_agent_reply")).toBe(true);
    expect(runner.hasHooks("before_agent_reply", { trigger: "user" })).toBe(false);
    expect(runner.hasHooks("before_agent_reply", { trigger: "cron" })).toBe(true);
    await expect(runner.runBeforeAgentReply(event, TEST_PLUGIN_AGENT_CTX)).resolves.toBeUndefined();
    await expect(runner.runBeforeAgentReply(event, { trigger: "user" })).resolves.toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
    await expect(runner.runBeforeAgentReply(event, { trigger: "cron" })).resolves.toEqual({
      handled: true,
    });
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each(["declined", "threw", "rejected"] as const)(
    "retires a handler's progress after it %s before running its sibling",
    async (outcome) => {
      const reportProgress = vi.fn();
      const context = Object.freeze({ ...TEST_PLUGIN_AGENT_CTX, reportProgress });
      let previousContext: typeof TEST_PLUGIN_AGENT_CTX | undefined;
      let previousProgress: typeof TEST_PLUGIN_AGENT_CTX.reportProgress;
      const logger = {
        warn: vi.fn(),
        error: vi.fn(() => previousContext?.reportProgress?.("late:error-log")),
      };
      const runner = createHookRunner(
        createMockPluginRegistry([
          {
            hookName: "before_agent_reply",
            handler: (_event, ctx) => {
              previousContext = ctx as typeof TEST_PLUGIN_AGENT_CTX;
              previousProgress = previousContext.reportProgress;
              if (outcome === "threw") {
                throw new Error("handler failed");
              }
              return outcome === "rejected"
                ? Promise.reject(new Error("handler failed"))
                : undefined;
            },
          },
          {
            hookName: "before_agent_reply",
            handler: (_event, ctx) => {
              previousProgress?.("late:captured");
              previousContext?.reportProgress?.("late:context");
              (ctx as typeof TEST_PLUGIN_AGENT_CTX).reportProgress?.("active:sibling");
              return { handled: true };
            },
          },
        ]),
        { logger },
      );
      await expect(runner.runBeforeAgentReply(event, context)).resolves.toEqual({ handled: true });
      expect(reportProgress).toHaveBeenCalledExactlyOnceWith("active:sibling");
    },
  );
});

it("notifies turn observers before a higher-priority reply claim without enabling input gating", async () => {
  const calls: string[] = [];
  const registry = createMockPluginRegistry([
    {
      hookName: "before_agent_reply",
      priority: 10,
      handler: () => {
        calls.push("claim");
        return { handled: true, reply: { text: "winner" } };
      },
    },
    {
      hookName: "agent_turn_start",
      handler: (metadata) => {
        expect(metadata).toEqual({ trigger: "user" });
        calls.push("observe");
        return { handled: true, reply: { text: "ignored" } };
      },
    },
  ]);
  initializeGlobalHookRunner(registry);
  try {
    expect(createHookRunner(registry).hasHooks("before_agent_run")).toBe(false);
    const result = await runBeforeAgentReplyForTurn({
      runId: "test-run-id",
      trigger: "user",
      event,
      context: TEST_PLUGIN_AGENT_CTX,
    });
    expect(calls).toEqual(["observe", "claim"]);
    expect(result?.reply?.text).toBe("winner");
  } finally {
    resetGlobalHookRunner();
  }
});
