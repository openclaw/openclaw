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
