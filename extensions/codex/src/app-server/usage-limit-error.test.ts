import { expect, it, onTestFinished, vi } from "vitest";
import type { JsonObject, JsonValue } from "./protocol.js";
import {
  mergeCodexRateLimitsUpdate,
  readRecentCodexRateLimits,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import { resolveCodexUsageLimitResetAtMs } from "./rate-limits.js";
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
      rateLimitsTrustedForProfile: true,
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

it.each([null, undefined, true, false])(
  "keeps trusted reset evidence unless the account confirms recovery (%s)",
  async (ordinaryUsageAllowed) => {
    const original = { rateLimits: exhaustedLimit() };
    const refreshed: JsonObject = {
      ...(ordinaryUsageAllowed === undefined ? {} : { ordinaryUsageAllowed }),
      rateLimits:
        ordinaryUsageAllowed === false ? { primary: { usedPercent: 100, resetsAt: null } } : {},
      rateLimitResetCredits: { availableCount: 1 },
    };
    const { streamed, client, read } = quotaFailure(refreshed);
    rememberCodexRateLimitsRead(client, original);
    const result = await streamed(original);
    expect(read).toHaveBeenCalledOnce();
    if (ordinaryUsageAllowed) {
      expect(result?.rateLimitsForProfile).toBeUndefined();
      expect(result?.message).toContain("does not report an exhausted limit");
      expect(result?.message).not.toMatch(/banked reset|redeem/i);
    } else {
      expect(result?.rateLimitsForProfile).toEqual(original);
      expect(result?.message).toContain("1 banked reset is available.");
      expect(result?.message).toContain("Next reset in");
    }
  },
);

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

it("preserves the failed bucket reset when a count refresh reports a different exhausted bucket", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const original = {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
  };
  const refreshed = {
    ordinaryUsageAllowed: null,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
      other: {
        limitId: "other",
        primary: { usedPercent: 100, resetsAt: nowSec + 7 * 24 * 3600 },
      },
    },
    rateLimitResetCredits: { availableCount: 2 },
  };
  const { streamed, client, read } = quotaFailure(refreshed);
  rememberCodexRateLimitsRead(client, original);
  const result = await streamed(original);
  expect(read).toHaveBeenCalledOnce();
  expect(result?.rateLimitsForProfile).toEqual(original);
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).toContain("2 banked resets are available.");
  expect(result?.message).not.toContain("7 days");
});

it("skips a new ordinary Codex block when recovery is confirmed even if another bucket is exhausted", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const original = {
    rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
  };
  const refreshed = {
    ordinaryUsageAllowed: true,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 5 * 3600 } },
      other: {
        limitId: "other",
        primary: { usedPercent: 100, resetsAt: nowSec + 7 * 24 * 3600 },
      },
    },
    rateLimitResetCredits: { availableCount: 2 },
  };
  const { streamed, client, read } = quotaFailure(refreshed);
  rememberCodexRateLimitsRead(client, original);
  const result = await streamed(original);
  expect(read).toHaveBeenCalledOnce();
  expect(result?.rateLimitsForProfile).toBeUndefined();
  expect(result?.message).toContain("does not report an exhausted limit");
  expect(result?.message).not.toMatch(/banked reset|redeem|7 days/i);
});

it("preserves a failed non-codex model bucket reset when refresh confirms only ordinary usage and omits that bucket", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const original = {
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
      model: { limitId: "model", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
    },
  };
  const refreshed = {
    ordinaryUsageAllowed: true,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
    },
    rateLimitResetCredits: { availableCount: 2 },
  };
  const { streamed, client, read } = quotaFailure(refreshed);
  rememberCodexRateLimitsRead(client, original);
  const result = await streamed(original);
  expect(read).not.toHaveBeenCalled();
  expect(result).toBeUndefined();
});

it("keeps a failed non-codex model bucket reset across a refresh that omits that bucket", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const original = {
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
      model: { limitId: "model", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
    },
  };
  const refreshed = {
    ordinaryUsageAllowed: true,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
    },
  };
  const { startup, client, read } = quotaFailure(refreshed);
  rememberCodexRateLimitsRead(client, original);
  const result = await startup({
    ordinaryUsageAllowed: false,
    rateLimitsByLimitId: {
      model: { limitId: "model", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
    },
  });
  expect(read).toHaveBeenCalledOnce();
  expect(result?.rateLimitsForProfile).toMatchObject({
    rateLimitsByLimitId: {
      model: { limitId: "model", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
    },
  });
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).not.toContain("does not report an exhausted limit");
});

it("does not declare model recovery while spendControlReached remains active", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const failedModel = {
    ordinaryUsageAllowed: false,
    rateLimitsByLimitId: {
      model: {
        limitId: "model",
        primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 },
      },
    },
  };
  const refreshed = {
    ordinaryUsageAllowed: true,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
      model: {
        limitId: "model",
        spendControlReached: null,
        primary: { usedPercent: 50, resetsAt: nowSec + 5 * 3600 },
      },
    },
    rateLimitResetCredits: { availableCount: 2 },
  };
  const { client, startup, read } = quotaFailure(refreshed);
  rememberCodexRateLimitsRead(client, {
    rateLimitsByLimitId: { model: { limitId: "model", spendControlReached: true } },
  });
  const result = await startup(failedModel);
  expect(read).toHaveBeenCalledOnce();
  expect(result?.rateLimitsForProfile).toEqual(failedModel);
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).not.toContain("does not report an exhausted limit");
  expect(result?.message).not.toMatch(/banked reset|redeem/i);
});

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

it("keeps model cooldown when one of two exhausted model buckets recovers while the sibling stays blocked", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const failedBoth = {
    ordinaryUsageAllowed: false,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
      model_a: { limitId: "model_a", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
      model_b: { limitId: "model_b", primary: { usedPercent: 100, resetsAt: nowSec + 6 * 3600 } },
    },
  };
  const refreshed = {
    ordinaryUsageAllowed: true,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
      model_a: { limitId: "model_a", primary: { usedPercent: 10, resetsAt: nowSec + 5 * 3600 } },
      model_b: { limitId: "model_b", primary: { usedPercent: 100, resetsAt: nowSec + 6 * 3600 } },
    },
    rateLimitResetCredits: { availableCount: 2 },
  };
  const { startup, read } = quotaFailure(refreshed);
  const result = await startup(failedBoth);
  expect(read).toHaveBeenCalledOnce();
  expect(result?.rateLimitsForProfile).toMatchObject({
    rateLimitsByLimitId: {
      model_b: { limitId: "model_b", primary: { usedPercent: 100, resetsAt: nowSec + 6 * 3600 } },
    },
  });
  expect(result?.message).toContain("Next reset in 6 hours");
  expect(result?.message).not.toContain("does not report an exhausted limit");
  expect(result?.message).not.toMatch(/banked reset|redeem/i);
});

it("keeps an omitted failed model reset when another exhausted model bucket stays in the refresh", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const failedBoth = {
    ordinaryUsageAllowed: false,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
      model_a: { limitId: "model_a", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
      model_b: { limitId: "model_b", primary: { usedPercent: 100, resetsAt: nowSec + 6 * 3600 } },
    },
  };
  const sparseRefresh = {
    ordinaryUsageAllowed: true,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
      model_b: { limitId: "model_b", primary: { usedPercent: 100, resetsAt: nowSec + 6 * 3600 } },
    },
    rateLimitResetCredits: { availableCount: 2 },
  };
  const { startup, read } = quotaFailure(sparseRefresh);
  const result = await startup(failedBoth);
  expect(read).toHaveBeenCalledOnce();
  expect(result?.rateLimitsForProfile).toEqual(failedBoth);
  expect(result?.message).toContain("Next reset in 5 hours");
  expect(result?.message).not.toContain("Next reset in 6 hours");
  expect(result?.message).not.toContain("does not report an exhausted limit");
});

it("prunes a recovered model bucket before falling back to an omitted blocked sibling", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const failedBoth = {
    ordinaryUsageAllowed: false,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
      model_a: { limitId: "model_a", primary: { usedPercent: 100, resetsAt: nowSec + 5 * 3600 } },
      model_b: { limitId: "model_b", primary: { usedPercent: 100, resetsAt: nowSec + 6 * 3600 } },
    },
  };
  const sparseRefresh = {
    ordinaryUsageAllowed: true,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", primary: { usedPercent: 10, resetsAt: nowSec + 3600 } },
      model_a: { limitId: "model_a", primary: { usedPercent: 10, resetsAt: nowSec + 5 * 3600 } },
    },
    rateLimitResetCredits: { availableCount: 2 },
  };
  const { startup, read } = quotaFailure(sparseRefresh);
  const result = await startup(failedBoth);
  expect(read).toHaveBeenCalledOnce();
  expect(result?.message).toContain("Next reset in 6 hours");
  expect(result?.message).not.toContain("Next reset in 5 hours");
  expect(result?.message).not.toContain("does not report an exhausted limit");
  expect(resolveCodexUsageLimitResetAtMs(result?.rateLimitsForProfile)).toBe(
    (nowSec + 6 * 3600) * 1000,
  );
  expect(result?.rateLimitsForProfile).not.toHaveProperty("rateLimitsByLimitId.model_a");
});
