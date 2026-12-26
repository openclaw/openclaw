import { afterEach, expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import {
  clearCodexRateLimitsCache,
  mergeCodexRateLimitsUpdate,
  readCodexRateLimitsAccountGeneration,
  readCodexRateLimitsRevision,
  readRecentCodexRateLimits,
  rememberCodexRateLimitsRead,
  rememberCodexResetCreditsRead,
} from "./rate-limit-cache.js";

function clientIdentity(): CodexAppServerClient {
  return {} as unknown as CodexAppServerClient;
}

const unavailable = {
  limitId: null,
  limitName: null,
  secondary: null,
  credits: null,
  individualLimit: null,
  planType: null,
  rateLimitReachedType: null,
};
const account = {
  credits: { balance: "5" },
  individualLimit: { remainingPercent: 68 },
  planType: "pro",
};
const snapshot = (limitId: string | null, usedPercent: number) => ({
  ...unavailable,
  limitId,
  primary: { usedPercent },
});

afterEach(() => vi.restoreAllMocks());
it("shares snapshots across module copies while isolating clients and expiring old reads", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(100);
  const first = clientIdentity();
  const second = clientIdentity();
  expect(readCodexRateLimitsRevision(first)).toBe(0);
  rememberCodexRateLimitsRead(first, { rateLimits: { limitId: "codex" } });
  now.mockReturnValue(200);
  rememberCodexRateLimitsRead(second, { rateLimits: { limitId: "codex_other" } });
  vi.resetModules();
  const copy = await import("./rate-limit-cache.js");
  for (const read of [readCodexRateLimitsRevision, copy.readCodexRateLimitsRevision]) {
    expect([first, second].map(read)).toEqual([1, 0]);
  }

  now.mockReturnValue(600_099);
  expect([first, second].map((client) => readRecentCodexRateLimits(client))).toEqual([
    { rateLimits: { limitId: "codex" } },
    { rateLimits: { limitId: "codex_other" } },
  ]);
  now.mockReturnValue(600_100);
  expect(copy.readRecentCodexRateLimits(first)).toBeUndefined();
  expect(copy.readRecentCodexRateLimits(second)).toEqual({
    rateLimits: { limitId: "codex_other" },
  });
});

it("merges sparse rolling updates without clearing account metadata", () => {
  const client = clientIdentity();
  const codexSnapshot = {
    ...snapshot("codex", 10),
    ...account,
    limitName: "Codex",
    primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1000 },
    secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: 2000 },
    rateLimitReachedType: "rate_limit_reached",
  };
  const otherSnapshot = {
    ...snapshot("codex_other", 30),
    limitName: "Other",
    planType: "pro",
  };
  const rateLimitResetCredits = { availableCount: 1, credits: [{ id: "reset-1" }] };
  rememberCodexRateLimitsRead(client, {
    rateLimits: codexSnapshot,
    rateLimitsByLimitId: { codex: codexSnapshot, codex_other: otherSnapshot },
    rateLimitResetCredits,
  });

  for (const [limitId, usedPercent] of [
    [null, 90],
    ["codex_other", 75],
  ] as const) {
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: snapshot(limitId, usedPercent),
    });
  }
  expect(readCodexRateLimitsRevision(client)).toBe(2);

  const mergedCodexSnapshot = { ...snapshot("codex", 90), ...account };
  expect(readRecentCodexRateLimits(client)).toEqual({
    rateLimits: mergedCodexSnapshot,
    rateLimitResetCredits,
    rateLimitsByLimitId: {
      codex: mergedCodexSnapshot,
      codex_other: { ...snapshot("codex_other", 75), ...account },
    },
  });
});

it.each(["read", "notification"])(
  "keeps sparse spend control bucket-local on %s and accepts a clear",
  (mode) => {
    const client = clientIdentity();
    const codex = { ...snapshot("codex", 90), spendControlReached: true };
    rememberCodexRateLimitsRead(client, { rateLimits: codex });
    const update = (spendControlReached: boolean | null) => {
      const primary = { ...snapshot("codex", 100), spendControlReached };
      const model = { ...snapshot("model", 100), spendControlReached: null };
      if (mode === "read") {
        rememberCodexRateLimitsRead(client, {
          rateLimits: primary,
          rateLimitsByLimitId: { codex: primary, model },
        });
      } else {
        mergeCodexRateLimitsUpdate(client, { rateLimits: model });
        mergeCodexRateLimitsUpdate(client, { rateLimits: primary });
      }
    };
    update(null);
    expect(readRecentCodexRateLimits(client)).toMatchObject({
      rateLimits: { spendControlReached: true },
      rateLimitsByLimitId: {
        codex: { spendControlReached: true },
        model: { spendControlReached: null },
      },
    });
    update(false);
    expect(readRecentCodexRateLimits(client)).toMatchObject({
      rateLimits: { spendControlReached: false },
      rateLimitsByLimitId: {
        codex: { spendControlReached: false },
        model: { spendControlReached: null },
      },
    });
  },
);

it("expires the count even while rolling quota remains fresh", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
  const client = clientIdentity();
  rememberCodexRateLimitsRead(client, {
    rateLimits: snapshot("codex", 10),
    rateLimitResetCredits: { availableCount: 1 },
  });
  now.mockReturnValue(100_500);
  mergeCodexRateLimitsUpdate(client, { rateLimits: snapshot("codex", 25) });
  expect(readRecentCodexRateLimits(client, 1_000)).toHaveProperty(
    "rateLimitResetCredits.availableCount",
    1,
  );
  now.mockReturnValue(101_000);
  const recent = readRecentCodexRateLimits(client, 1_000);
  expect(recent).toHaveProperty("rateLimits.primary.usedPercent", 25);
  expect(recent).not.toHaveProperty("rateLimitResetCredits");
});

it("clears cached account inventory on native account transitions while keeping monotonic revision", () => {
  const client = clientIdentity();
  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: false,
    rateLimits: { ...snapshot("codex", 90), ...account, spendControlReached: true },
    rateLimitResetCredits: { availableCount: 2 },
  });
  expect(readCodexRateLimitsRevision(client)).toBe(1);

  clearCodexRateLimitsCache(client);
  expect(readRecentCodexRateLimits(client)).toBeUndefined();
  expect(readCodexRateLimitsRevision(client)).toBe(1);

  mergeCodexRateLimitsUpdate(client, { rateLimits: snapshot("codex", 15) });
  expect(readCodexRateLimitsRevision(client)).toBe(2);
  const next = readRecentCodexRateLimits(client);
  expect(next).toEqual({ rateLimits: snapshot("codex", 15) });
  expect(next).not.toHaveProperty("rateLimitResetCredits");
  expect(next).not.toHaveProperty("ordinaryUsageAllowed");
});

it("stores display-only reset inventory without mutating quota or surviving an account switch", () => {
  const client = clientIdentity();
  mergeCodexRateLimitsUpdate(client, { rateLimits: snapshot("codex", 40) });
  const revisionBefore = readCodexRateLimitsRevision(client);
  const generationBefore = readCodexRateLimitsAccountGeneration(client);

  expect(
    rememberCodexResetCreditsRead(
      client,
      {
        rateLimitsByLimitId: {
          other: snapshot("other", 100),
        },
        rateLimitResetCredits: { availableCount: 2 },
      },
      generationBefore,
    ),
  ).toBe(true);
  expect(readCodexRateLimitsRevision(client)).toBe(revisionBefore);
  expect(readRecentCodexRateLimits(client)).toEqual({
    rateLimits: snapshot("codex", 40),
    rateLimitResetCredits: { availableCount: 2 },
  });

  clearCodexRateLimitsCache(client);
  expect(
    rememberCodexResetCreditsRead(
      client,
      { rateLimitResetCredits: { availableCount: 3 } },
      generationBefore,
    ),
  ).toBe(false);
  mergeCodexRateLimitsUpdate(client, { rateLimits: snapshot("codex", 10) });
  expect(readRecentCodexRateLimits(client)).toEqual({ rateLimits: snapshot("codex", 10) });
});

it("declines to cache a positive reset count when redemption is disallowed, while keeping confirmed zero", () => {
  const client = clientIdentity();
  mergeCodexRateLimitsUpdate(client, { rateLimits: snapshot("codex", 100) });
  const generation = readCodexRateLimitsAccountGeneration(client);

  rememberCodexResetCreditsRead(
    client,
    { rateLimitResetCredits: { availableCount: 2 } },
    generation,
    { allowPositiveCount: true },
  );
  expect(readRecentCodexRateLimits(client)).toHaveProperty(
    "rateLimitResetCredits.availableCount",
    2,
  );

  rememberCodexResetCreditsRead(
    client,
    { rateLimitResetCredits: { availableCount: 2 } },
    generation,
    { allowPositiveCount: false },
  );
  expect(readRecentCodexRateLimits(client)).not.toHaveProperty("rateLimitResetCredits");

  rememberCodexResetCreditsRead(
    client,
    { rateLimitResetCredits: { availableCount: 0 } },
    generation,
    { allowPositiveCount: false },
  );
  expect(readRecentCodexRateLimits(client)).toHaveProperty(
    "rateLimitResetCredits.availableCount",
    0,
  );
});
