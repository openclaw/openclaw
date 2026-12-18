import { describe, expect, it } from "vitest";
import type { PreparedCronRunContext } from "./run-prepare.js";
import { applyCronRunUsage } from "./run-usage.js";
import type { CronCompletedPromptRun } from "./run.types.js";

function promptRun(agentMeta: Record<string, unknown>, startedAt: number): CronCompletedPromptRun {
  return {
    runResult: { meta: { agentMeta } },
    fallbackProvider: "anthropic",
    fallbackModel: "claude-opus-5-5",
    runStartedAt: startedAt,
    runEndedAt: startedAt + 1,
  } as unknown as CronCompletedPromptRun;
}

describe("applyCronRunUsage", () => {
  it("keeps a Fast refusal from an earlier prompt of a yielded cron turn", () => {
    const sessionEntry: Record<string, unknown> = { fastMode: "auto" };
    const prepared = {
      runSessionKey: "agent:main:cron:job:run:1",
      cronSession: { sessionEntry },
    } as unknown as PreparedCronRunContext;
    applyCronRunUsage(prepared, [
      promptRun(
        {
          provider: "anthropic",
          model: "claude-opus-5-5",
          fastModeDeclined: { runtime: "claude-cli", reason: "extra_usage_disabled" },
        },
        1,
      ),
      // The resumed continuation launched after the Auto window at standard speed, so it reports no refusal.
      promptRun({ provider: "anthropic", model: "claude-opus-5-5" }, 2),
    ]);
    expect(sessionEntry._fastModeDeclined).toEqual({
      provider: "anthropic",
      model: "claude-opus-5-5",
      runtime: "claude-cli",
      reason: "extra_usage_disabled",
    });
  });
});
