import { expect, it, vi } from "vitest";
import { createFakeCodexAppServerClient } from "./codex-app-server.test-fixtures.js";
import { mergeCodexRateLimitsUpdate, readCodexRateLimitsRevision } from "./rate-limit-cache.js";
import {
  refreshCodexUsageLimitPromptError,
  resolveCodexPromptError,
  resolveCodexTurnStartError,
} from "./usage-limit-error.js";

it("keeps a timed startup refusal when the account read reports depleted credits", async () => {
  const { client, request } = createFakeCodexAppServerClient(() => ({
    rateLimits: { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" },
  }));
  const result = await resolveCodexTurnStartError({
    client,
    model: "test-model",
    error: Object.assign(new Error("You've reached your usage limit."), {
      data: {
        codexErrorInfo: "usageLimitExceeded",
        rateLimits: { limitId: "codex", rateLimitReachedType: "rate_limit_reached" },
      },
    }),
  });
  expect(request.mock.calls.map(([method]) => method)).toEqual(["account/rateLimits/read"]);
  expect(result?.message).toContain("could not determine a reset time");
  expect(result?.promptError).not.toMatchObject({ code: "workspace_owner_credits_depleted" });
});

it.for([
  {
    name: "remote clock",
    usage: { usedPercent: 100 },
    hint: " Try again at May 11th, 2026 9:00 AM.",
  },
  { name: "single sparse window", usage: {}, hint: "" },
])("keeps the confirmed epoch for a $name", async ({ usage, hint }, context) => {
  // Freeze the Gateway at 02:00 local. The remote clock is six hours ahead.
  const resetAt = new Date(2026, 4, 11, 3, 0, 27).getTime();
  const clock = vi.spyOn(Date, "now").mockReturnValue(resetAt - 3_600_000);
  context.onTestFinished(() => clock.mockRestore());
  const { client } = createFakeCodexAppServerClient(() => ({
    rateLimits: {
      limitId: "codex",
      rateLimitReachedType: "rate_limit_reached",
      primary: { ...usage, resetsAt: resetAt / 1000, windowDurationMins: 300 },
    },
  }));
  const result = await resolveCodexTurnStartError({
    client,
    model: "test-model",
    error: Object.assign(new Error(`You’ve hit your usage limit.${hint}`), {
      data: { codexErrorInfo: "usageLimitExceeded" },
    }),
  });
  expect(result).toMatchObject({
    message: expect.stringMatching(/5-hour Codex limit.*Next reset in 1 hour/),
    blockedUntil: resetAt,
    promptError: { headers: { "retry-after": new Date(resetAt).toUTCString() } },
  });
});

it("settles a quota refusal against the primary update that confirms it", async () => {
  const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
  const snapshot = (usedPercent: number) => ({
    rateLimits: { limitId: "codex", primary: { usedPercent, resetsAt, windowDurationMins: 300 } },
  });
  const { client } = createFakeCodexAppServerClient(() => snapshot(20));
  const revision = readCodexRateLimitsRevision(client);
  const error = resolveCodexPromptError(
    {
      message: "You’ve hit your usage limit.",
      codexErrorInfo: "usageLimitExceeded",
      rateLimits: snapshot(100),
    },
    { model: "test-model" },
  );

  mergeCodexRateLimitsUpdate(client, snapshot(20));
  const result = await refreshCodexUsageLimitPromptError({
    client,
    promptError: error,
    rateLimitsRevisionBeforeTurnStart: revision,
  });
  expect(result?.message).toContain("current account usage does not report an exhausted limit");
  expect(result?.blockedUntil).toBeUndefined();
  expect(result?.promptError).not.toHaveProperty("headers.retry-after");
});

it("matches a nameless account bucket by the active ID on the named refusal", async () => {
  const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
  const window = (reset: number) => ({
    primary: { usedPercent: 100, resetsAt: reset, windowDurationMins: 300 },
  });
  const { client } = createFakeCodexAppServerClient(() => ({
    rateLimitsByLimitId: { another: window(resetsAt + 86400), meter42: window(resetsAt) },
  }));
  const result = await resolveCodexTurnStartError({
    client,
    model: "test-model",
    error: Object.assign(
      new Error(
        "You’ve hit your usage limit for Codex-Spark. Switch to another model now, or try again later.",
      ),
      {
        data: { codexErrorInfo: "usageLimitExceeded", rateLimits: { limitId: "meter42" } },
      },
    ),
  });
  expect(result).toMatchObject({
    blockedUntil: resetsAt * 1000,
    message: expect.stringMatching(/5-hour limit.*Next reset/),
  });
});
