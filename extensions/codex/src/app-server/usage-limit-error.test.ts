import { expect, it, onTestFinished, vi } from "vitest";
import type { JsonObject, JsonValue } from "./protocol.js";
import {
  clearCodexRateLimitsCache,
  mergeCodexRateLimitsUpdate,
  readCodexRateLimitsRevision,
  readRecentCodexRateLimits,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import { createClientHarness } from "./test-support.js";
import {
  refreshCodexUsageLimitPromptError,
  resolveCodexPromptError,
  resolveCodexTurnStartError,
} from "./usage-limit-error.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

const source = { message: "Quota reached.", codexErrorInfo: "usageLimitExceeded" };
const runtime = { model: "codex" };

function exhaustedLimit() {
  return { primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 3600 } };
}

function quotaFailure(reply: JsonValue) {
  const { client } = createClientHarness();
  onTestFinished(() => client.close());
  const read = vi.spyOn(client, "request").mockResolvedValue(reply);
  const startup = (rateLimits?: JsonValue) =>
    resolveCodexTurnStartError({
      client,
      ...runtime,
      error: Object.assign(new Error(source.message), { data: { ...source, rateLimits } }),
    });
  const streamed = (rateLimits?: JsonValue) =>
    refreshCodexUsageLimitPromptError({
      client,
      promptError: resolveCodexPromptError({ ...source, rateLimits }, runtime),
    });
  return { client, read, startup, streamed };
}

it.each([
  [undefined, undefined],
  ["0.149.0", undefined],
  ["0.153.0", undefined],
  ["0.154.0", { excludeResetCreditDetails: true }],
  [CODEX_APP_SERVER_VERSION, { excludeResetCreditDetails: true }],
] as const)(
  "reads once for a missing count with a known quota reset on %s",
  async (version, params) => {
    const rateLimits = exhaustedLimit();
    const { client, read, startup } = quotaFailure({
      ordinaryUsageAllowed: false,
      rateLimits,
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [{ id: "private", expiresAt: rateLimits.primary.resetsAt + 3600 }],
      },
    });
    vi.spyOn(client, "getServerVersion").mockReturnValue(version);
    mergeCodexRateLimitsUpdate(client, { rateLimits });
    const result = await startup();
    expect(result?.message).toContain("Next reset in");
    expect(result?.message).toContain(
      "2 banked resets are available. Wait until the reset time, redeem a banked reset in Codex (/usage) or ChatGPT usage settings",
    );
    expect(result?.message).not.toMatch(/private|expires/);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      "account/rateLimits/read",
      params,
      expect.any(Object),
    );
  },
);

it.each<JsonValue>([null, { availableCount: 0 }])(
  "does not reread an authoritative empty reset inventory %j",
  async (rateLimitResetCredits) => {
    const { client, read, streamed } = quotaFailure({
      rateLimits: { primary: { usedPercent: 100 } },
      rateLimitResetCredits,
    });
    const result = await streamed();
    expect(result?.message).toContain("could not determine a reset time");
    expect(result?.message).not.toMatch(/banked reset|redeem/i);
    expect(
      await refreshCodexUsageLimitPromptError({ client, promptError: result?.promptError }),
    ).toBeUndefined();
    expect(read).toHaveBeenCalledOnce();
  },
);

it("refreshes a later failure when cached reset inventory is null, but skips confirmed zero", async () => {
  const rateLimits = exhaustedLimit();
  const { client, startup, read } = quotaFailure({
    ordinaryUsageAllowed: false,
    rateLimits,
    rateLimitResetCredits: { availableCount: 2 },
  });
  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: false,
    rateLimits,
    rateLimitResetCredits: { availableCount: 0 },
  });
  const zeroResult = await startup();
  expect(read).not.toHaveBeenCalled();
  expect(zeroResult?.message).toContain("Next reset in");
  expect(zeroResult?.message).not.toMatch(/banked reset|redeem/i);

  rememberCodexRateLimitsRead(client, {
    ordinaryUsageAllowed: false,
    rateLimits,
    rateLimitResetCredits: null,
  });
  const refreshed = await startup();
  expect(read).toHaveBeenCalledOnce();
  expect(refreshed?.message).toContain("2 banked resets are available.");
});

it.each([
  "workspace_owner_credits_depleted",
  "workspace_member_credits_depleted",
  "workspace_owner_usage_limit_reached",
  "workspace_member_usage_limit_reached",
])("keeps %s when a refresh omits the rejection reason", async (rateLimitReachedType) => {
  const { startup } = quotaFailure({
    ordinaryUsageAllowed: false,
    rateLimits: exhaustedLimit(),
    rateLimitResetCredits: { availableCount: 1 },
  });
  const result = await startup({ rateLimits: { rateLimitReachedType } });
  expect(result?.promptError).toMatchObject({ code: rateLimitReachedType });
  expect(result?.message).toContain("Next reset in");
  expect(result?.message).not.toMatch(/banked reset|redeem/i);
});

it.each(["startup", "streamed"] as const)(
  "keeps the spend cap through a sparse %s refresh and the next failure",
  async (phase) => {
    const failure = quotaFailure({
      ordinaryUsageAllowed: false,
      rateLimits: { ...exhaustedLimit(), spendControlReached: null },
      rateLimitResetCredits: { availableCount: 1 },
    });
    const first = await failure[phase]({
      ordinaryUsageAllowed: false,
      rateLimits: { spendControlReached: true, primary: { usedPercent: 100, resetsAt: null } },
    });
    const second = await failure.startup();
    for (const result of [first, second]) {
      expect(result?.message).toContain("Next reset in");
      expect(result?.message).not.toMatch(/banked reset|redeem/i);
    }
    expect(failure.read).toHaveBeenCalledOnce();
    expect(readRecentCodexRateLimits(failure.client)).toHaveProperty(
      "rateLimits.spendControlReached",
      true,
    );
  },
);

it.each([false, true])(
  "keeps account spend control when only the model bucket clears (sparse account %s)",
  async (sparse) => {
    const { streamed } = quotaFailure({
      ordinaryUsageAllowed: false,
      rateLimitsByLimitId: {
        ...(sparse ? { codex: { spendControlReached: null } } : {}),
        model: { spendControlReached: false, ...exhaustedLimit() },
      },
      rateLimitResetCredits: { availableCount: 2 },
    });
    const result = await streamed({
      ordinaryUsageAllowed: false,
      rateLimits: { spendControlReached: true },
    });
    expect(result?.message).toContain("Next reset in");
    expect(result?.message).not.toMatch(/banked reset|redeem/i);
  },
);

it.each<{
  name: string;
  refreshed: JsonObject;
  offersBankedResets: boolean;
}>([
  {
    name: "indeterminate refresh preserves failed 5h reset and offers banked resets",
    refreshed: {
      ordinaryUsageAllowed: null,
      rateLimits: {},
      rateLimitResetCredits: { availableCount: 1 },
    },
    offersBankedResets: true,
  },
  {
    name: "unrelated exhausted 7d bucket never replaces failed 5h reset or cooldown",
    refreshed: {
      ordinaryUsageAllowed: null,
      rateLimitsByLimitId: {
        codex: { limitId: "codex", primary: { usedPercent: 100, resetsAt: null } },
        other: {
          limitId: "other",
          primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 7 * 24 * 3600 },
        },
      },
      rateLimitResetCredits: { availableCount: 2 },
    },
    offersBankedResets: true,
  },
  {
    name: "refreshed ordinaryUsageAllowed=true suppresses banked-reset advice without altering cooldown",
    refreshed: {
      ordinaryUsageAllowed: true,
      rateLimits: { limitId: "codex", primary: { usedPercent: 10, resetsAt: null } },
      rateLimitResetCredits: { availableCount: 2 },
    },
    offersBankedResets: false,
  },
  {
    name: "refreshed spendControlReached=true suppresses banked-reset advice without altering cooldown",
    refreshed: {
      ordinaryUsageAllowed: false,
      rateLimits: { limitId: "codex", spendControlReached: true },
      rateLimitResetCredits: { availableCount: 2 },
    },
    offersBankedResets: false,
  },
  {
    name: "refreshed workspace cap suppresses banked-reset advice without altering cooldown",
    refreshed: {
      ordinaryUsageAllowed: false,
      rateLimits: {
        limitId: "codex",
        rateLimitReachedType: "workspace_owner_usage_limit_reached",
      },
      rateLimitResetCredits: { availableCount: 2 },
    },
    offersBankedResets: false,
  },
])("count-only refresh is display-only: $name", async ({ refreshed, offersBankedResets }) => {
  const nowSec = Math.floor(Date.now() / 1000);
  const original = {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
  };
  const { streamed, client, read } = quotaFailure(refreshed);
  rememberCodexRateLimitsRead(client, original);
  const revisionBefore = readCodexRateLimitsRevision(client);
  const result = await streamed(original);
  expect(read).toHaveBeenCalledOnce();
  expect(readCodexRateLimitsRevision(client)).toBe(revisionBefore);
  expect(readRecentCodexRateLimits(client)).not.toHaveProperty("rateLimitsByLimitId.other");
  expect(result?.rateLimitsForProfile).toBeUndefined();
  expect(result?.promptError).toMatchObject({ code: undefined });
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).not.toContain("7 days");
  if (offersBankedResets) {
    expect(result?.message).toMatch(/banked reset/);
  } else {
    expect(result?.message).not.toMatch(/banked reset|redeem/i);
    expect(readRecentCodexRateLimits(client)).not.toHaveProperty("rateLimitResetCredits");
  }
});

it("keeps a known-reset streamed failure on the count-only path after a later sparse quota update", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const original = {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
  };
  const { client, read } = quotaFailure({
    ordinaryUsageAllowed: null,
    rateLimitsByLimitId: {
      other: {
        limitId: "other",
        primary: { usedPercent: 100, resetsAt: nowSec + 7 * 24 * 3600 },
      },
    },
    rateLimitResetCredits: { availableCount: 2 },
  });
  rememberCodexRateLimitsRead(client, original);
  const promptError = resolveCodexPromptError({ ...source, rateLimits: original }, runtime);

  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100 } },
  });
  const revisionBeforeFinalize = readCodexRateLimitsRevision(client);

  const result = await refreshCodexUsageLimitPromptError({
    client,
    promptError,
  });
  expect(read).toHaveBeenCalledOnce();
  expect(readCodexRateLimitsRevision(client)).toBe(revisionBeforeFinalize);
  expect(readRecentCodexRateLimits(client)).not.toHaveProperty("rateLimitsByLimitId.other");
  expect(result?.rateLimitsForProfile).toBeUndefined();
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).not.toContain("7 days");
  expect(result?.message).toContain("2 banked resets are available.");
});

it.each<{
  name: string;
  suppressedReply: JsonObject;
}>([
  {
    name: "spendControlReached",
    suppressedReply: {
      ordinaryUsageAllowed: false,
      rateLimits: { limitId: "codex", spendControlReached: true },
      rateLimitResetCredits: { availableCount: 2 },
    },
  },
  {
    name: "ordinaryUsageAllowed",
    suppressedReply: {
      ordinaryUsageAllowed: true,
      rateLimits: { limitId: "codex", primary: { usedPercent: 10, resetsAt: null } },
      rateLimitResetCredits: { availableCount: 2 },
    },
  },
  {
    name: "workspace cap",
    suppressedReply: {
      ordinaryUsageAllowed: false,
      rateLimits: {
        limitId: "codex",
        rateLimitReachedType: "workspace_owner_usage_limit_reached",
      },
      rateLimitResetCredits: { availableCount: 2 },
    },
  },
])(
  "does not reuse a cached positive count on a second sparse failure after $name suppresses redemption",
  async ({ suppressedReply }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const original = {
      rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
    };
    const { client, read, startup } = quotaFailure(suppressedReply);
    rememberCodexRateLimitsRead(client, original);

    const first = await startup();
    const second = await startup();
    for (const result of [first, second]) {
      expect(result?.message).toContain("Next reset in 5 hours");
      expect(result?.message).not.toMatch(/banked reset|redeem/i);
    }
    expect(read).toHaveBeenCalledTimes(2);
    expect(readRecentCodexRateLimits(client)).not.toHaveProperty("rateLimitResetCredits");
  },
);

it("leaves streamed cooldown selection to the finalizer during a count-only refresh", async () => {
  const original = { rateLimits: exhaustedLimit() };
  const { streamed, client, read } = quotaFailure({
    ordinaryUsageAllowed: false,
    rateLimits: exhaustedLimit(),
    rateLimitResetCredits: { availableCount: 2 },
  });
  rememberCodexRateLimitsRead(client, original);
  const result = await streamed(original);
  expect(read).toHaveBeenCalledOnce();
  expect(result?.rateLimitsForProfile).toBeUndefined();
  expect(result?.message).toContain("2 banked resets are available.");
});

it("preserves the native failover code when a count-only refresh sees a sibling billing depletion", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const original = {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
  };
  const { streamed, client } = quotaFailure({
    ordinaryUsageAllowed: false,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
      sibling: {
        limitId: "sibling",
        rateLimitReachedType: "workspace_owner_credits_depleted",
      },
    },
    rateLimitResetCredits: { availableCount: 2 },
  });
  rememberCodexRateLimitsRead(client, original);
  const result = await streamed(original);
  expect(result?.promptError).toMatchObject({ code: undefined });
  expect(result?.rateLimitsForProfile).toBeUndefined();
});

it("honors a spend-cap notification received while a count-only inventory read is pending", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const original = {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
  };
  const { client } = createClientHarness();
  onTestFinished(() => client.close());
  rememberCodexRateLimitsRead(client, original);
  vi.spyOn(client, "request").mockImplementation(async () => {
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: { limitId: "codex", spendControlReached: true, primary: { usedPercent: 100 } },
    });
    return {
      ordinaryUsageAllowed: false,
      rateLimits: { limitId: "codex", spendControlReached: null },
      rateLimitResetCredits: { availableCount: 2 },
    };
  });
  const result = await refreshCodexUsageLimitPromptError({
    client,
    promptError: resolveCodexPromptError({ ...source, rateLimits: original }, runtime),
  });
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).not.toMatch(/banked reset|redeem/i);
  expect(readRecentCodexRateLimits(client)).toHaveProperty("rateLimits.spendControlReached", true);
  expect(readRecentCodexRateLimits(client)).not.toHaveProperty("rateLimitResetCredits");
});

it("drops a pending count-only refresh reply when account/updated fires in flight", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const original = {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
  };
  const { client } = createClientHarness();
  onTestFinished(() => client.close());
  rememberCodexRateLimitsRead(client, original);
  vi.spyOn(client, "request").mockImplementation(async () => {
    clearCodexRateLimitsCache(client);
    return {
      ordinaryUsageAllowed: false,
      rateLimits: original.rateLimits,
      rateLimitResetCredits: { availableCount: 2 },
    };
  });
  const result = await refreshCodexUsageLimitPromptError({
    client,
    promptError: resolveCodexPromptError({ ...source, rateLimits: original }, runtime),
  });
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).not.toMatch(/banked reset|redeem/i);
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
  });
  expect(readRecentCodexRateLimits(client)).not.toHaveProperty("rateLimitResetCredits");
});

it("uses a newer typed workspace billing depletion on full refresh over an earlier generic rate_limit_reached", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const { client } = quotaFailure({
    ordinaryUsageAllowed: false,
    rateLimits: {
      limitId: "codex",
      rateLimitReachedType: "workspace_owner_credits_depleted",
      primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 },
    },
    rateLimitResetCredits: { availableCount: 2 },
  });
  const projected = resolveCodexPromptError(
    {
      ...source,
      rateLimits: {
        rateLimits: {
          limitId: "codex",
          rateLimitReachedType: "rate_limit_reached",
          primary: { usedPercent: 100 },
        },
      },
    },
    runtime,
  );
  mergeCodexRateLimitsUpdate(client, {
    rateLimits: {
      limitId: "codex",
      rateLimitReachedType: "workspace_owner_credits_depleted",
      primary: { usedPercent: 100 },
    },
  });
  const result = await refreshCodexUsageLimitPromptError({ client, promptError: projected });
  expect(result?.promptError).toMatchObject({ code: "workspace_owner_credits_depleted" });
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).not.toMatch(/banked reset|redeem/i);
});

it("strips cached-count redemption advice without an RPC when a spend cap arrives before finalization", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const cached = {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
    rateLimitResetCredits: { availableCount: 2 },
  };
  const { client, read } = quotaFailure(cached);
  rememberCodexRateLimitsRead(client, cached);
  const projected = resolveCodexPromptError({ ...source, rateLimits: cached }, runtime);
  expect(projected).toBeInstanceOf(Error);
  expect((projected as Error).message).toContain("2 banked resets are available.");

  mergeCodexRateLimitsUpdate(client, {
    rateLimits: { limitId: "codex", spendControlReached: true, primary: { usedPercent: 100 } },
  });
  const result = await refreshCodexUsageLimitPromptError({ client, promptError: projected });
  expect(read).not.toHaveBeenCalled();
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).not.toMatch(/banked reset|redeem/i);
});

it("keeps an in-flight rolling spend cap over an older false source flag on a sparse full refresh", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const { client } = createClientHarness();
  onTestFinished(() => client.close());
  const olderSource = {
    rateLimits: {
      limitId: "codex",
      spendControlReached: false,
      primary: { usedPercent: 100 },
    },
  };
  vi.spyOn(client, "request").mockImplementation(async () => {
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: { limitId: "codex", spendControlReached: true, primary: { usedPercent: 100 } },
    });
    return {
      ordinaryUsageAllowed: false,
      rateLimits: {
        limitId: "codex",
        spendControlReached: null,
        primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 },
      },
      rateLimitResetCredits: { availableCount: 2 },
    };
  });
  const result = await refreshCodexUsageLimitPromptError({
    client,
    promptError: resolveCodexPromptError({ ...source, rateLimits: olderSource }, runtime),
  });
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).not.toMatch(/banked reset|redeem/i);
  expect(readRecentCodexRateLimits(client)).toHaveProperty("rateLimits.spendControlReached", true);
  expect(readRecentCodexRateLimits(client)).not.toHaveProperty("rateLimitResetCredits");
});
