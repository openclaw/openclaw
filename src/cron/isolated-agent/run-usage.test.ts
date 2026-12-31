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
      promptRun({ provider: "anthropic", model: "claude-opus-5-5" }, 2),
    ]);
    expect(sessionEntry._fastModeDeclined).toEqual({
      provider: "anthropic",
      model: "claude-opus-5-5",
      runtime: "claude-cli",
      reason: "extra_usage_disabled",
    });
  });

  it("keeps another route's Fast refusal when a scheduled turn fell back", () => {
    const stored = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      runtime: "claude-cli",
      reason: "extra_usage_disabled",
    };
    const sessionEntry: Record<string, unknown> = { fastMode: true, _fastModeDeclined: stored };
    const prepared = {
      runSessionKey: "agent:main:cron:job:run:1",
      cronSession: { sessionEntry },
    } as unknown as PreparedCronRunContext;
    applyCronRunUsage(prepared, [
      {
        ...promptRun(
          {
            provider: "anthropic",
            model: "claude-opus-5-5",
            fastModeDeclined: { runtime: "claude-cli", reason: "extra_usage_disabled" },
          },
          1,
        ),
        fellBack: true,
      },
    ]);
    expect(sessionEntry._fastModeDeclined).toEqual(stored);
  });

  it("keeps the primary refusal when a resumed cron prompt falls back and declines too", () => {
    const sessionEntry: Record<string, unknown> = { fastMode: true };
    const prepared = {
      runSessionKey: "agent:main:cron:job:run:1",
      cronSession: { sessionEntry },
    } as unknown as PreparedCronRunContext;
    const declined = { runtime: "claude-cli", reason: "extra_usage_disabled" };
    applyCronRunUsage(prepared, [
      promptRun(
        { provider: "anthropic", model: "claude-sonnet-4-6", fastModeDeclined: declined },
        1,
      ),
      {
        ...promptRun(
          { provider: "anthropic", model: "claude-opus-5-5", fastModeDeclined: declined },
          2,
        ),
        fellBack: true,
      },
    ]);
    expect(sessionEntry._fastModeDeclined).toMatchObject({ model: "claude-sonnet-4-6" });
  });
});
