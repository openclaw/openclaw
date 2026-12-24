import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { exactToolGrant } from "../../../shared/tool-grant.js";
import { readCommandMemoryCheckpointSessionEntry } from "../../command/maintenance.js";
import {
  buildAttemptMemoryCheckpoint,
  combineMemoryCheckpointSignal,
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

  it("forwards the attempt's session, route, person, forwarded auth, budget, and run-budget signal", async () => {
    const hook = vi.fn(async () => "flushed");
    const lane = new AbortController();
    const runBudget = new AbortController();
    const checkpoint = buildAttemptMemoryCheckpoint(
      {
        beforeRecoveryCompaction: hook,
        sessionId: "session-1",
        provider: "openai",
        modelId: "gpt-5.6-luna",
        sessionUserProfileId: "selected-human",
        abortSignal: lane.signal,
        runtimePlan: { auth: authPlan },
      },
      18_000,
      runBudget.signal,
    );
    await expect(checkpoint?.(true)).resolves.toBe("flushed");
    expect(hook).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-1",
      provider: "openai",
      model: "gpt-5.6-luna",
      authProfileId: "profile-1",
      authProfileIdSource: "user",
      contextTokenBudget: 18_000,
      sessionUserProfileId: "selected-human",
      reusePrompt: true,
      signal: runBudget.signal,
    });
  });

  it("combines the turn and attempt signals so either one cancels the flush", () => {
    const turn = new AbortController();
    const attempt = new AbortController();
    const combined = combineMemoryCheckpointSignal(turn.signal, attempt.signal);
    expect(combined).toBeDefined();
    expect(combined?.aborted).toBe(false);
    const reason = new Error("attempt timed out");
    attempt.abort(reason);
    expect(combined?.aborted).toBe(true);
    expect(combined?.reason).toBe(reason);

    const turnOnly = new AbortController();
    const combinedTurnOnly = combineMemoryCheckpointSignal(turnOnly.signal, undefined);
    expect(combinedTurnOnly).toBe(turnOnly.signal);
    expect(combineMemoryCheckpointSignal(undefined, undefined)).toBeUndefined();
  });

  it.each([
    { source: { toolsAllow: ["read", "write"] }, off: true },
    { source: { exactToolGrant: exactToolGrant(["read"]) }, off: true },
    { source: { toolOverrides: { webSearch: false } }, off: true },
    { source: { toolsAllow: ["read", "web_search"] }, off: false },
  ])(
    "turns web search off for the flush when the turn has none ($source)",
    async ({ source, off }) => {
      const hook = vi.fn(async () => "completed");
      await buildAttemptMemoryCheckpoint(
        {
          ...source,
          beforeRecoveryCompaction: hook,
          sessionId: "session-1",
          provider: "openai",
          modelId: "gpt-5.6-luna",
        },
        5,
      )?.();
      expect(hook).toHaveBeenCalledExactlyOnceWith(
        off
          ? expect.objectContaining({ toolOverrides: { webSearch: false } })
          : expect.not.objectContaining({ toolOverrides: expect.anything() }),
      );
    },
  );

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
  it("waits for the checkpoint before continuing", async () => {
    let flushed = false;
    await runCompactionMemoryCheckpoint({
      checkpoint: async () => {
        flushed = true;
        return "flushed";
      },
      assertActive: () => {},
    });
    expect(flushed).toBe(true);
  });

  it("stays silent without a checkpoint", async () => {
    await expect(
      runCompactionMemoryCheckpoint({ assertActive: () => {} }),
    ).resolves.toBeUndefined();
  });

  it("continues after a failed checkpoint while the caller is still active", async () => {
    await expect(
      runCompactionMemoryCheckpoint({
        checkpoint: async () => {
          throw new Error("flush failed");
        },
        assertActive: () => {},
      }),
    ).resolves.toBeUndefined();
  });

  it("stops on a failed checkpoint when the caller is no longer active", async () => {
    await expect(
      runCompactionMemoryCheckpoint({
        checkpoint: async () => {
          throw new Error("flush failed");
        },
        assertActive: () => {
          throw new Error("no longer active");
        },
      }),
    ).rejects.toThrow("no longer active");
  });

  it("does not start a checkpoint when the session owner already moved", async () => {
    const checkpoint = vi.fn(async () => "flushed");
    await expect(
      runCompactionMemoryCheckpoint({
        checkpoint,
        assertActive: () => {
          throw new Error("source revoked");
        },
      }),
    ).rejects.toThrow("source revoked");
    expect(checkpoint).not.toHaveBeenCalled();
  });
});

describe("readCommandMemoryCheckpointSessionEntry", () => {
  it("reads the admitted session entry and rejects a replacement session after reset", async () => {
    const state = await createOpenClawTestState({
      label: "command-memory-checkpoint-owner",
      applyEnv: false,
    });
    onTestFinished(() => state.cleanup());
    const target = {
      agentId: "main",
      storePath: state.path("sessions.json"),
      sessionKey: "agent:main:command-reset",
    };
    await upsertSessionEntry({ ...target, entry: { sessionId: "session-1", updatedAt: 1 } });
    await expect(
      readCommandMemoryCheckpointSessionEntry({
        ...target,
        sessionId: "session-1",
        assertCurrent: () => {},
      }),
    ).resolves.toMatchObject({ sessionId: "session-1" });

    await upsertSessionEntry({ ...target, entry: { sessionId: "session-2", updatedAt: 2 } });
    await expect(
      readCommandMemoryCheckpointSessionEntry({
        ...target,
        sessionId: "session-1",
        assertCurrent: () => {},
      }),
    ).resolves.toBeUndefined();

    let calls = 0;
    await expect(
      readCommandMemoryCheckpointSessionEntry({
        ...target,
        sessionId: "session-2",
        assertCurrent: () => {
          calls += 1;
          if (calls >= 3) {
            throw new Error("source reset during read");
          }
        },
      }),
    ).rejects.toThrow("source reset during read");
  });
});
