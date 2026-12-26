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

  it.each([{}, { resetCredits: undefined }])(
    "does not inherit another account's banked resets when the preferred snapshot has none",
    (fields) => {
      const merged = mergeOpenAIUsage(
        { ...week, resetCredits: { availableCount: 2 } },
        { ...shortWindow, ...fields },
      );
      expect(merged.providers[0]).not.toHaveProperty("resetCredits");
    },
  );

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

  it.each([
    {},
    { accountEmail: "usage@example.com" },
    { accountEmail: "other@example.com" },
    { accountEmail: " " },
    { authProfileId: "openai:workspace-b", accountEmail: "usage@example.com" },
    { authProfileId: "openai:workspace-a", accountEmail: "other@example.com" },
  ])("keeps WHAM resets with WHAM windows when the native account is unverified %j", (identity) => {
    const merged = mergeOpenAIUsage(
      {
        ...week,
        authProfileId: "openai:workspace-a",
        accountEmail: "usage@example.com",
        resetCredits: { availableCount: 2 },
      },
      { ...identity, windows: [], resetCredits: { availableCount: 1 } },
    );
    expect(merged.providers[0]).toMatchObject({
      ...week,
      authProfileId: "openai:workspace-a",
      accountEmail: "usage@example.com",
      resetCredits: { availableCount: 2 },
    });
  });

  it.each([
    [{ authProfileId: "openai:usage" }, { authProfileId: "openai:usage" }],
    [
      { authProfileId: "openai:usage", accountEmail: "usage@example.com" },
      { authProfileId: "openai:usage", accountEmail: " Usage@example.com " },
    ],
  ])("combines native resets with matching WHAM windows %j", (whamIdentity, nativeIdentity) => {
    const merged = mergeOpenAIUsage(
      { ...week, ...whamIdentity, resetCredits: { availableCount: 2 } },
      { ...nativeIdentity, windows: [], resetCredits: { availableCount: 1 } },
    );
    expect(merged.providers[0]).toMatchObject({ ...week, resetCredits: { availableCount: 1 } });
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
