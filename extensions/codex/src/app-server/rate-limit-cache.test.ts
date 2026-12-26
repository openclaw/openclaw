import { afterEach, expect, it, vi } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import {
  mergeCodexRateLimitsUpdate,
  readCodexRateLimitsRevision,
  readRecentCodexRateLimits,
  readRecentCodexStatusResetCredits,
  rememberCodexRateLimitsRead,
  rememberCodexStatusResetCredits,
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

it("retains spend control after a sparse update and accepts an explicit clear", () => {
  const client = clientIdentity();
  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: false,
    rateLimits: { ...snapshot("codex", 90), spendControlReached: true },
    rateLimitResetCredits: { availableCount: 1 },
  });
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { ...snapshot("codex", 100), spendControlReached: null },
  });
  expect(readRecentCodexRateLimits(client)).toMatchObject({
    ordinaryUsageAllowed: false,
    rateLimits: { primary: { usedPercent: 100 }, spendControlReached: true },
    rateLimitResetCredits: { availableCount: 1 },
  });
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { ...snapshot("codex", 100), spendControlReached: false },
  });
  expect(readRecentCodexRateLimits(client)).toHaveProperty("rateLimits.spendControlReached", false);
});

it("does not copy primary spendControlReached into sparse updates for another bucket", () => {
  const client = clientIdentity();
  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: false,
    rateLimits: { ...snapshot("codex", 90), spendControlReached: true },
    rateLimitResetCredits: { availableCount: 2 },
  });
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { ...snapshot("model", 100), spendControlReached: null },
  });
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { ...snapshot("codex", 100), spendControlReached: false },
  });
  const cached = readRecentCodexRateLimits(client);
  expect(cached).toHaveProperty("rateLimitsByLimitId.codex.spendControlReached", false);
  expect(cached).toHaveProperty("rateLimitsByLimitId.model.spendControlReached", null);
});

it("expires banked reset credits independently of fresh rolling quota updates", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
  const client = clientIdentity();
  const rateLimitResetCredits = { availableCount: 1 };
  const requireRead = { requireAccountRead: true };
  mergeCodexRateLimitsUpdate(client, { rateLimits: snapshot("codex", 5) });
  expect(readRecentCodexRateLimits(client, 1_000, requireRead)).toBeUndefined();
  rememberCodexRateLimitsRead(client, { rateLimits: snapshot("codex", 10), rateLimitResetCredits });
  now.mockReturnValue(100_500);
  mergeCodexRateLimitsUpdate(client, { rateLimits: snapshot("codex", 25) });
  expect(readRecentCodexRateLimits(client, 1_000, requireRead)).toMatchObject({
    rateLimits: { primary: { usedPercent: 25 } },
    rateLimitResetCredits,
  });
  now.mockReturnValue(101_000);
  expect(readRecentCodexRateLimits(client, 1_000)).toMatchObject({
    rateLimits: { primary: { usedPercent: 25 } },
  });
  expect(readRecentCodexRateLimits(client, 1_000)).not.toHaveProperty("rateLimitResetCredits");
  expect(readRecentCodexRateLimits(client, 1_000, requireRead)).toBeUndefined();
  for (const inventory of [null, { availableCount: 0 }]) {
    rememberCodexRateLimitsRead(client, {
      rateLimits: snapshot("codex", 25),
      rateLimitResetCredits: inventory,
    });
    expect(readRecentCodexRateLimits(client, 1_000, requireRead)).toHaveProperty(
      "rateLimitResetCredits",
      inventory,
    );
  }
});

it("keeps status reset-credit inventory separate from turn quota state", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
  const client = clientIdentity();
  mergeCodexRateLimitsUpdate(client, { rateLimits: snapshot("codex", 10) });
  expect(readCodexRateLimitsRevision(client)).toBe(1);
  rememberCodexStatusResetCredits(
    client,
    {
      ordinaryUsageAllowed: null,
      rateLimits: snapshot("codex", 80),
      rateLimitResetCredits: { availableCount: 0 },
    },
    { detailed: false },
  );
  expect(readCodexRateLimitsRevision(client)).toBe(1);
  expect(readRecentCodexRateLimits(client, 1_000)).toEqual({
    rateLimits: { ...snapshot("codex", 10), limitId: "codex" },
  });
  expect(readRecentCodexStatusResetCredits(client, 1_000, { requireDetails: true })).toEqual({
    value: { availableCount: 0 },
  });
  rememberCodexStatusResetCredits(
    client,
    { rateLimitResetCredits: { availableCount: 2 } },
    { detailed: false },
  );
  expect(readRecentCodexStatusResetCredits(client, 1_000)).toEqual({
    value: { availableCount: 2 },
  });
  expect(
    readRecentCodexStatusResetCredits(client, 1_000, { requireDetails: true }),
  ).toBeUndefined();
  now.mockReturnValue(101_000);
  expect(readRecentCodexStatusResetCredits(client, 1_000)).toBeUndefined();
});
