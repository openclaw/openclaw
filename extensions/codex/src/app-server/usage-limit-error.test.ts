import { expect, it, vi } from "vitest";
import type { JsonValue } from "./protocol.js";
import {
  mergeCodexRateLimitsUpdate,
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

it.each(["startup", "streamed"] as const)(
  "refreshes banked resets for a %s usage error with a known reset time",
  async (phase) => {
    const { client } = createClientHarness();
    const rateLimits = exhaustedLimit();
    const read = vi.spyOn(client, "request").mockResolvedValue({
      ordinaryUsageAllowed: false,
      rateLimits,
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [{ id: "reset-1", expiresAt: rateLimits.primary.resetsAt + 3600 }],
      },
    });
    try {
      mergeCodexRateLimitsUpdate(client, { rateLimits });
      const promptError = resolveCodexPromptError(
        { ...source, rateLimits: readRecentCodexRateLimits(client) },
        runtime,
      );
      expect(promptError).toMatchObject({ message: expect.stringContaining("Next reset in") });
      const result =
        phase === "startup"
          ? await resolveCodexTurnStartError({
              client,
              ...runtime,
              error: Object.assign(new Error(source.message), { data: source }),
            })
          : await refreshCodexUsageLimitPromptError({ client, promptError });
      expect(read).toHaveBeenCalledExactlyOnceWith(
        "account/rateLimits/read",
        undefined,
        expect.any(Object),
      );
      expect(result?.message).toContain("2 banked resets are available (earliest known expires ");
      expect(result?.message).toContain("redeem a banked reset in Codex (/usage)");
      await expect(
        refreshCodexUsageLimitPromptError({ client, promptError: result?.promptError }),
      ).resolves.toBeUndefined();
      expect(read).toHaveBeenCalledOnce();
    } finally {
      client.close();
    }
  },
);

it.each<JsonValue>([null, { availableCount: 0 }])(
  "does not reread an authoritative empty reset inventory %j",
  async (rateLimitResetCredits) => {
    const { client } = createClientHarness();
    const rateLimits = { primary: { usedPercent: 100 } };
    const read = vi
      .spyOn(client, "request")
      .mockResolvedValue({ rateLimits, rateLimitResetCredits });
    try {
      const promptError = resolveCodexPromptError(source, runtime);
      const result = await refreshCodexUsageLimitPromptError({ client, promptError });
      expect(result?.message).not.toMatch(/banked reset|redeem/i);
      await expect(
        refreshCodexUsageLimitPromptError({ client, promptError: result?.promptError }),
      ).resolves.toBeUndefined();
      expect(read).toHaveBeenCalledOnce();
    } finally {
      client.close();
    }
  },
);

it.each(["workspace_owner_credits_depleted", "workspace_member_credits_depleted"])(
  "keeps %s when an inventory refresh omits the rejection reason",
  async (rateLimitReachedType) => {
    const { client } = createClientHarness();
    const read = vi.spyOn(client, "request").mockResolvedValue({
      ordinaryUsageAllowed: false,
      rateLimits: exhaustedLimit(),
      rateLimitResetCredits: { availableCount: 1 },
    });
    try {
      const result = await resolveCodexTurnStartError({
        client,
        ...runtime,
        error: Object.assign(new Error(source.message), {
          data: { ...source, rateLimits: { rateLimits: { rateLimitReachedType } } },
        }),
      });
      expect(read).toHaveBeenCalledOnce();
      expect(result?.promptError).toMatchObject({ code: rateLimitReachedType });
      expect(result?.message).toContain("Next reset in");
      expect(result?.message).not.toMatch(/banked reset|redeem/i);
    } finally {
      client.close();
    }
  },
);

it.each([null, undefined, true, false])(
  "treats refreshed ordinary usage %s separately from a trusted in-turn block",
  async (ordinaryUsageAllowed) => {
    const { client } = createClientHarness();
    const original = { rateLimits: exhaustedLimit() };
    const refreshed = {
      ordinaryUsageAllowed,
      rateLimits: ordinaryUsageAllowed === false ? exhaustedLimit() : {},
      rateLimitResetCredits: { availableCount: 1 },
    };
    const read = vi.spyOn(client, "request").mockResolvedValue(refreshed);
    try {
      rememberCodexRateLimitsRead(client, original);
      const promptError = resolveCodexPromptError({ ...source, rateLimits: original }, runtime);
      const result = await refreshCodexUsageLimitPromptError({
        client,
        promptError,
        rateLimitsTrustedForProfile: true,
      });
      expect(read).toHaveBeenCalledOnce();
      const indeterminate = ordinaryUsageAllowed == null;
      expect(result?.rateLimitsForProfile).toEqual(indeterminate ? original : refreshed);
      if (ordinaryUsageAllowed === true) {
        expect(result?.message).toContain("does not report an exhausted limit");
      } else {
        expect(result?.message).toContain("1 banked reset is available");
        expect(result?.message).toContain("Next reset in");
      }
    } finally {
      client.close();
    }
  },
);

it("keeps a spend-control block after a sparse update without refreshing reset credits", async () => {
  const { client } = createClientHarness();
  const read = vi.spyOn(client, "request");
  const rateLimits = exhaustedLimit();
  const readAt = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(readAt);
  try {
    rememberCodexRateLimitsRead(client, {
      ordinaryUsageAllowed: false,
      rateLimits: { ...rateLimits, spendControlReached: true },
      rateLimitResetCredits: { availableCount: 1 },
    });
    now.mockReturnValue(readAt + 10 * 60_000);
    mergeCodexRateLimitsUpdate(client, {
      rateLimits: { ...rateLimits, spendControlReached: null },
    });
    const cached = readRecentCodexRateLimits(client);
    expect(cached).not.toHaveProperty("rateLimitResetCredits");
    const promptError = resolveCodexPromptError({ ...source, rateLimits: cached }, runtime);
    expect(promptError).toMatchObject({ message: expect.stringContaining("Next reset in") });
    expect(promptError).not.toMatchObject({
      message: expect.stringMatching(/banked reset|redeem/i),
    });
    await expect(
      refreshCodexUsageLimitPromptError({ client, promptError }),
    ).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
    client.close();
  }
});

it.each(["startup", "streamed"] as const)(
  "keeps a spend-control block without resetsAt across a %s inventory refresh",
  async (phase) => {
    const { client } = createClientHarness();
    const refreshed = {
      ordinaryUsageAllowed: false,
      rateLimits: { ...exhaustedLimit(), spendControlReached: null },
      rateLimitResetCredits: { availableCount: 1 },
    };
    const read = vi.spyOn(client, "request").mockResolvedValue(refreshed);
    const spendControlLimits = {
      ordinaryUsageAllowed: false,
      rateLimits: { spendControlReached: true, primary: { usedPercent: 100, resetsAt: null } },
    };
    try {
      const promptError = resolveCodexPromptError(
        { ...source, rateLimits: spendControlLimits },
        runtime,
      );
      const result =
        phase === "startup"
          ? await resolveCodexTurnStartError({
              client,
              ...runtime,
              error: Object.assign(new Error(source.message), {
                data: { ...source, rateLimits: spendControlLimits },
              }),
            })
          : await refreshCodexUsageLimitPromptError({ client, promptError });
      expect(read).toHaveBeenCalledOnce();
      expect(result?.message).toContain("Next reset in");
      expect(result?.message).not.toMatch(/banked reset|redeem/i);
    } finally {
      client.close();
    }
  },
);

it("preserves a trusted prior reset time when refreshed exhausted limits omit resetsAt", async () => {
  const { client } = createClientHarness();
  const original = { rateLimits: exhaustedLimit() };
  const refreshed = {
    ordinaryUsageAllowed: false,
    rateLimits: { primary: { usedPercent: 100, resetsAt: null } },
    rateLimitResetCredits: { availableCount: 1 },
  };
  const read = vi.spyOn(client, "request").mockResolvedValue(refreshed);
  try {
    rememberCodexRateLimitsRead(client, original);
    const promptError = resolveCodexPromptError({ ...source, rateLimits: original }, runtime);
    const result = await refreshCodexUsageLimitPromptError({
      client,
      promptError,
      rateLimitsTrustedForProfile: true,
    });
    expect(read).toHaveBeenCalledOnce();
    expect(result?.rateLimitsForProfile).toEqual(original);
    expect(result?.message).toContain("Next reset in");
    expect(result?.message).toContain("1 banked reset is available.");
    expect(result?.message).not.toContain("could not determine a reset time");
  } finally {
    client.close();
  }
});

it("keeps an account spend-control block when refresh returns false only on a model bucket", async () => {
  const { client } = createClientHarness();
  const read = vi.spyOn(client, "request").mockResolvedValue({
    ordinaryUsageAllowed: false,
    rateLimitsByLimitId: {
      codex: { limitId: "codex", spendControlReached: null },
      model: { limitId: "model", spendControlReached: false, ...exhaustedLimit() },
    },
    rateLimitResetCredits: { availableCount: 2 },
  });
  const spendControlLimits = {
    ordinaryUsageAllowed: false,
    rateLimits: {
      limitId: "codex",
      spendControlReached: true,
      primary: { usedPercent: 100, resetsAt: null },
    },
  };
  try {
    const promptError = resolveCodexPromptError(
      { ...source, rateLimits: spendControlLimits },
      runtime,
    );
    const result = await refreshCodexUsageLimitPromptError({ client, promptError });
    expect(read).toHaveBeenCalledOnce();
    expect(result?.message).toContain("Next reset in");
    expect(result?.message).not.toMatch(/banked reset|redeem/i);
  } finally {
    client.close();
  }
});

it("keeps the compact banked-reset count on modern servers when voucher details stall", async () => {
  const { client } = createClientHarness();
  vi.spyOn(client, "getServerVersion").mockReturnValue(CODEX_APP_SERVER_VERSION);
  const rateLimits = exhaustedLimit();
  const read = vi
    .spyOn(client, "request")
    .mockResolvedValueOnce({
      ordinaryUsageAllowed: false,
      rateLimits,
      rateLimitResetCredits: { availableCount: 2, credits: null },
    })
    .mockRejectedValueOnce(new Error("account/rateLimits/read timed out"));
  try {
    mergeCodexRateLimitsUpdate(client, { rateLimits });
    const promptError = resolveCodexPromptError(
      { ...source, rateLimits: readRecentCodexRateLimits(client) },
      runtime,
    );
    const result = await refreshCodexUsageLimitPromptError({
      client,
      promptError,
      rateLimitsTrustedForProfile: true,
    });
    expect(read).toHaveBeenNthCalledWith(
      1,
      "account/rateLimits/read",
      { excludeResetCreditDetails: true },
      expect.any(Object),
    );
    expect(read).toHaveBeenNthCalledWith(
      2,
      "account/rateLimits/read",
      undefined,
      expect.any(Object),
    );
    expect(result?.message).toContain("Next reset in");
    expect(result?.message).toContain("2 banked resets are available.");
    expect(result?.message).toContain("redeem a banked reset in Codex (/usage)");
  } finally {
    client.close();
  }
});
