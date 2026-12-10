import { describe, expect, it, vi } from "vitest";
import {
  buildAttemptMemoryCheckpoint,
  runCompactionMemoryCheckpoint,
} from "./memory-checkpoint.js";

const authPlan = {
  providerForAuth: "openai",
  authProfileProviderForAuth: "openai",
  forwardedAuthProfileId: "profile-1",
  forwardedAuthProfileSource: "user" as const,
};

describe("buildAttemptMemoryCheckpoint", () => {
  it("returns nothing when the attempt has no reply-owned checkpoint", () => {
    expect(
      buildAttemptMemoryCheckpoint(
        { sessionId: "session-1", provider: "openai", modelId: "m" },
        100,
      ),
    ).toBeUndefined();
  });

  it("forwards the attempt's session, route, forwarded auth and budget", async () => {
    const hook = vi.fn(async () => "flushed");
    const checkpoint = buildAttemptMemoryCheckpoint(
      {
        beforeRecoveryCompaction: hook,
        sessionId: "session-1",
        provider: "openai",
        modelId: "gpt-5.6-luna",
        runtimePlan: { auth: authPlan },
      },
      18_000,
    );
    await expect(checkpoint?.()).resolves.toBe("flushed");
    expect(hook).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-1",
      provider: "openai",
      model: "gpt-5.6-luna",
      authProfileId: "profile-1",
      authProfileIdSource: "user",
      contextTokenBudget: 18_000,
    });
  });

  it("defaults an unforwarded auth source to auto and omits an absent profile", async () => {
    const hook = vi.fn(async () => "skipped: already attempted this turn");
    const checkpoint = buildAttemptMemoryCheckpoint(
      {
        beforeRecoveryCompaction: hook,
        sessionId: "session-1",
        provider: "openai",
        modelId: "gpt-5.6-luna",
        runtimePlan: { auth: { providerForAuth: "openai", authProfileProviderForAuth: "openai" } },
      },
      5,
    );
    await checkpoint?.();
    expect(hook).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-1",
      provider: "openai",
      model: "gpt-5.6-luna",
      authProfileIdSource: "auto",
      contextTokenBudget: 5,
    });
  });
});

describe("runCompactionMemoryCheckpoint", () => {
  it("reports the checkpoint outcome", async () => {
    await expect(
      runCompactionMemoryCheckpoint({
        checkpoint: async () => "flushed",
        label: "threshold",
        assertActive: () => {},
      }),
    ).resolves.toBe("flushed");
  });

  it("stays silent and returns nothing without a checkpoint", async () => {
    await expect(
      runCompactionMemoryCheckpoint({ label: "threshold", assertActive: () => {} }),
    ).resolves.toBeUndefined();
  });

  it("reports the skip outcome when a path owns no checkpoint", async () => {
    await expect(
      runCompactionMemoryCheckpoint({
        skipped: "skipped: no reply-owned memory checkpoint",
        label: "overflow",
        assertActive: () => {},
      }),
    ).resolves.toBe("skipped: no reply-owned memory checkpoint");
  });

  it("counts a failed checkpoint as failed while the caller is still active", async () => {
    await expect(
      runCompactionMemoryCheckpoint({
        checkpoint: async () => {
          throw new Error("flush failed");
        },
        label: "threshold",
        assertActive: () => {},
      }),
    ).resolves.toBe("failed");
  });

  it("stops on a failed checkpoint when the caller is no longer active", async () => {
    await expect(
      runCompactionMemoryCheckpoint({
        checkpoint: async () => {
          throw new Error("flush failed");
        },
        label: "overflow",
        assertActive: () => {
          throw new Error("no longer active");
        },
      }),
    ).rejects.toThrow("no longer active");
  });
});
