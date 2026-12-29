import { describe, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import type { PromptCacheIdleCompaction } from "../prompt-cache-keep-warm-candidates.js";
import {
  agentSessionAutomaticCompaction,
  agentSessionSetContextReplacementHook,
} from "./agent-session-compaction.js";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { prepareAgentCompactionWork } from "./compaction/preparation.js";
import { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";

registerAgentSessionLoopTestLifecycle();

async function fixture() {
  const original = SessionManager.inMemory();
  await original.appendMessageAsync(
    makeUserMessage("Original removed ask #12345, preserve this exact identifier.", 1),
  );
  await original.appendMessageAsync({
    ...createAssistant(testModel, "Earlier answer."),
    timestamp: 2,
  });
  await original.appendMessageAsync(makeUserMessage("Recent request", 3));
  await original.appendMessageAsync({
    ...createAssistant(testModel, "Retained answer."),
    timestamp: 4,
  });
  const branch = original.getBranch();
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false, reserveTokens: 1000, keepRecentTokens: 1 },
    retry: { enabled: false },
  });
  const full = prepareAgentCompactionWork(branch, {
    itemId: "fixture-plan",
    settings: settings.getCompactionSettings(),
    mode: "manual",
  });
  if (full.status !== "prepared") {
    throw new Error("Expected fixture preparation");
  }
  const manager = original;
  const result = {
    summary: "Prepared summary.",
    firstKeptEntryId: full.preparation.firstKeptEntryId,
    tokensBefore: full.preparation.tokensBefore,
  };
  const execute = vi.fn(
    async (_event: unknown, _ctx: { sessionManager: object }) =>
      ({ compaction: result }) as { compaction?: typeof result; cancel?: true },
  );
  const publicBefore = vi.fn(execute);
  const publicAfter = vi.fn();
  const { session } = await createTestSession({
    sessionManager: manager,
    settingsManager: settings,
    extension(api) {
      api.on("session_before_compact", publicBefore);
      api.on("session_compact", publicAfter);
    },
  });
  return {
    session,
    manager,
    full,
    result,
    execute,
    publicBefore,
    publicAfter,
  };
}

describe("public SDK compaction adapter", () => {
  it("settles a hook summary with complete public preparation and the durable executor", async () => {
    const f = await fixture();
    const outcome = await f.session[agentSessionAutomaticCompaction]();
    expect(outcome.status).toBe("completed");
    if (outcome.status !== "completed") {
      throw new Error("Expected compaction receipt");
    }
    expect(f.publicBefore).toHaveBeenCalledOnce();
    expect(f.publicAfter).toHaveBeenCalledOnce();
    expect(f.manager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
    expect(
      f.session.messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content.some(
            (block) => block.type === "text" && block.text === "Retained answer.",
          ),
      ),
    ).toBe(true);
    expect(outcome.result.summary).toContain("Prepared summary.");
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("asks an extension once when it cancels a compaction with a ready summary", async () => {
    const f = await fixture();
    f.execute.mockResolvedValueOnce({ cancel: true });
    const kept = f.manager.getBranch().at(-1)!;
    const attempt = f.session[agentSessionAutomaticCompaction](undefined, undefined, {
      precomputed: {
        source: {
          agentId: "main",
          sessionId: f.manager.getSessionId(),
          storePath: "unused",
          sessionKey: "agent:main:prepared",
          entryId: kept.id,
          generation: "unused",
        },
        route: { provider: testModel.provider, model: testModel.id },
        expiresAt: Date.now() + 60_000,
        endedAt: Date.now(),
        result: f.result,
      } as unknown as PromptCacheIdleCompaction,
    });
    await expect(attempt).rejects.toThrow("cancelled");
    expect(f.publicBefore).toHaveBeenCalledOnce();
    expect(f.manager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
  });

  it.each(["abort", "retire"] as const)(
    "does not publish after %s while the prepared summary awaits",
    async (mode) => {
      const f = await fixture();
      const gate = createEnteredGate();
      let active = true;
      f.session[agentSessionSetContextReplacementHook](undefined, () => {
        if (!active) {
          throw new Error("retired fixture owner");
        }
      });
      f.execute.mockImplementation(async () => {
        await gate.hold();
        return { compaction: f.result };
      });
      const before = f.manager.getPersistedEntries();
      const append = vi.spyOn(f.manager, "appendCompactionAsync");
      const attempt = f.session[agentSessionAutomaticCompaction]();
      const rejected = expect(attempt).rejects.toThrow(
        mode === "abort" ? "cancelled" : "retired fixture owner",
      );
      await gate.waitForEntry(attempt, "Prepared summary settled before its held effect");
      if (mode === "abort") {
        f.session.abortCompaction();
      } else {
        active = false;
      }
      gate.release();
      await rejected;
      expect(append).not.toHaveBeenCalled();
      expect(f.manager.getPersistedEntries()).toEqual(before);
      expect(f.publicBefore).toHaveBeenCalledOnce();
      expect(f.publicAfter).not.toHaveBeenCalled();
    },
  );
});
