import { describe, expect, it } from "vitest";
import type { ProviderUsageSnapshot } from "../infra/provider-usage.types.js";
import { mergeUsageSummaries } from "./codex-synthetic-usage.js";

function mergeOpenAIUsage(
  base: Omit<ProviderUsageSnapshot, "provider" | "displayName">,
  synthetic: Omit<ProviderUsageSnapshot, "provider" | "displayName">,
) {
  return mergeUsageSummaries(
    { updatedAt: 1, providers: [{ provider: "openai", displayName: "OpenAI", ...base }] },
    { updatedAt: 2, providers: [{ provider: "openai", displayName: "Codex", ...synthetic }] },
  );
}

const week = { windows: [{ label: "Week", usedPercent: 40 }] };
const shortWindow = { windows: [{ label: "5h", usedPercent: 10 }] };
const balance = { type: "balance", amount: 12.5, unit: "credits" } as const;
const spend = { type: "spend", amount: 20, unit: "usd", period: "month" } as const;

describe("mergeUsageSummaries", () => {
  it("preserves OAuth plan and billing when synthetic Codex windows win", () => {
    const merged = mergeOpenAIUsage({ ...week, plan: "Plus", billing: [balance] }, shortWindow);
    expect(merged).toEqual({
      updatedAt: 1,
      providers: [
        {
          provider: "openai",
          displayName: "Codex",
          plan: "Plus",
          ...shortWindow,
          billing: [balance],
          error: undefined,
        },
      ],
    });
  });

  it("lets preferred billing replace duplicate secondary entries without dropping siblings", () => {
    const merged = mergeOpenAIUsage(
      { ...week, billing: [balance, spend] },
      { ...shortWindow, billing: [{ ...balance, amount: 8 }] },
    );
    expect(merged.providers[0]?.billing).toEqual([{ ...balance, amount: 8 }, spend]);
  });

  it("does not inherit another account's banked resets when the preferred snapshot has none", () => {
    const merged = mergeOpenAIUsage({ ...week, resetCredits: { availableCount: 2 } }, shortWindow);
    expect(merged.providers[0]).not.toHaveProperty("resetCredits");
  });

  it("inherits banked resets on a verified same profile only when preferred omits inventory", () => {
    const inherited = mergeOpenAIUsage(
      { ...week, authProfileId: "openai:work", resetCredits: { availableCount: 2 } },
      { ...shortWindow, authProfileId: "openai:work" },
    );
    expect(inherited.providers[0]?.resetCredits).toEqual({ availableCount: 2 });

    const confirmedZero = mergeOpenAIUsage(
      { ...week, authProfileId: "openai:work", resetCredits: { availableCount: 2 } },
      { ...shortWindow, authProfileId: "openai:work", resetCredits: { availableCount: 0 } },
    );
    expect(confirmedZero.providers[0]?.resetCredits).toEqual({ availableCount: 0 });

    const windowlessConfirmedZero = mergeOpenAIUsage(
      { ...week, authProfileId: "openai:work", resetCredits: { availableCount: 2 } },
      { windows: [], authProfileId: "openai:work", resetCredits: { availableCount: 0 } },
    );
    expect(windowlessConfirmedZero.providers[0]).toMatchObject({
      ...week,
      resetCredits: { availableCount: 0 },
    });

    const staleNativeZero: ProviderUsageSnapshot = {
      provider: "openai",
      displayName: "Codex",
      ...shortWindow,
      authProfileId: "openai:work",
      resetCredits: { availableCount: 0 },
    };
    Object.defineProperty(
      staleNativeZero,
      Symbol.for("openclaw.providerUsage.resetCreditsObservedAtMs"),
      { value: 100, enumerable: false },
    );
    const freshWhamOverStaleNative = mergeUsageSummaries(
      {
        updatedAt: 200,
        providers: [
          {
            provider: "openai",
            displayName: "OpenAI",
            ...week,
            authProfileId: "openai:work",
            resetCredits: { availableCount: 2 },
          },
        ],
      },
      { updatedAt: 205, providers: [staleNativeZero] },
    );
    expect(freshWhamOverStaleNative.providers[0]).toMatchObject({
      ...shortWindow,
      resetCredits: { availableCount: 2 },
    });

    const mismatchedEmail = mergeOpenAIUsage(
      {
        ...week,
        authProfileId: "openai:work",
        accountEmail: "a@example.com",
        billing: [balance],
        resetCredits: { availableCount: 2 },
      },
      { ...shortWindow, authProfileId: "openai:work", accountEmail: "b@example.com" },
    );
    expect(mismatchedEmail.providers[0]).not.toHaveProperty("resetCredits");
    expect(mismatchedEmail.providers[0]).not.toHaveProperty("billing");
  });

  it("keeps balances and account metadata with the winning login when accounts are unverified", () => {
    const merged = mergeOpenAIUsage(
      {
        ...week,
        authProfileId: "openai:saved-a",
        accountEmail: "a@example.com",
        plan: "Plus",
        billing: [balance],
        resetCredits: { availableCount: 2 },
      },
      {
        ...shortWindow,
        resetCredits: { availableCount: 1 },
      },
    );
    expect(merged.providers[0]).toEqual({
      provider: "openai",
      displayName: "Codex",
      ...shortWindow,
      resetCredits: { availableCount: 1 },
      error: undefined,
    });
  });

  it("uses the preferred snapshot's banked resets", () => {
    const merged = mergeOpenAIUsage(
      { ...week, resetCredits: { availableCount: 2 } },
      { ...shortWindow, resetCredits: { availableCount: 1 } },
    );
    expect(merged.providers[0]?.resetCredits).toEqual({ availableCount: 1 });
  });

  it("ranks a snapshot with only banked resets as usage data", () => {
    const merged = mergeOpenAIUsage(
      { windows: [], resetCredits: { availableCount: 1 } },
      { windows: [], plan: "empty" },
    );
    expect(merged.providers[0]).toMatchObject({
      displayName: "OpenAI",
      resetCredits: { availableCount: 1 },
    });
  });

  it("preserves configured organization usage separately from subscription quota", () => {
    const org = {
      windows: [],
      plan: "Admin API",
      billing: [spend],
      costHistory: { unit: "USD", periodDays: 30, daily: [], models: [], categories: [] },
      summary: "10 requests · 5,000 tokens",
    };
    const sub = {
      ...shortWindow,
      plan: "pro",
      accountEmail: "user@example.com",
      resetCredits: { availableCount: 2 },
    };
    const merged = mergeOpenAIUsage(org, sub);
    expect(merged.providers).toEqual([
      { provider: "openai", displayName: "OpenAI", ...org },
      { provider: "openai", displayName: "Codex", ...sub },
    ]);

    const failedSub = mergeOpenAIUsage(org, {
      windows: [],
      error: "Codex account authentication required",
    });
    expect(failedSub.providers).toEqual([{ provider: "openai", displayName: "OpenAI", ...org }]);
  });

  it.each([
    [
      "billing above errors",
      { billing: [{ ...balance, amount: 4 }] },
      "Unavailable",
      { billing: [{ ...balance, amount: 4 }], error: undefined },
    ],
    [
      "endpoint error above fallback error",
      { error: "Admin API key required" },
      "Codex account authentication required",
      { error: "Admin API key required" },
    ],
  ] satisfies Array<
    [string, Partial<ProviderUsageSnapshot>, string, Partial<ProviderUsageSnapshot>]
  >)("prefers %s", (_name, base, error, expected) => {
    const merged = mergeOpenAIUsage({ windows: [], ...base }, { windows: [], error });
    expect(merged.providers[0]).toMatchObject({ displayName: "OpenAI", ...expected });
  });
});
