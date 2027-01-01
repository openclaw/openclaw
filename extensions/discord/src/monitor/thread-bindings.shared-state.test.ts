import "openclaw/plugin-sdk/compiled-subprocess-testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DISCORD_TEST_CONFIG } from "../test-support/config.js";
import { resetThreadBindingsForTests } from "./thread-bindings.test-support.js";

vi.mock("../runtime.js", async (importOriginal) => {
  const runtime = { state: { openKeyedStoreV2: () => ({ entries: async () => [] }) } };
  return {
    ...(await importOriginal<typeof import("../runtime.js")>()),
    getDiscordRuntime: () => runtime,
    getOptionalDiscordRuntime: () => runtime,
  };
});

describe("thread binding manager state", () => {
  beforeEach(async () => {
    await resetThreadBindingsForTests();
  });

  it("reuses predecessor state across source reloads without losing account scheduling", async () => {
    const stateKey = Symbol.for("openclaw.discordThreadBindingsState");
    const globalStore = globalThis as Record<PropertyKey, unknown>;
    const { THREAD_BINDINGS_STATE: originalState } = await import("./thread-bindings.state.js");
    const predecessor = { ...originalState };
    globalStore[stateKey] = predecessor;

    try {
      vi.resetModules();
      const first = await import("./thread-bindings.manager.js");
      const { THREAD_BINDINGS_STATE: firstState } = await import("./thread-bindings.state.js");
      expect(firstState).toBe(predecessor);
      const manager = await first.createThreadBindingManager({
        cfg: EMPTY_DISCORD_TEST_CONFIG,
        accountId: "work",
        persist: false,
        enableSweeper: false,
      });
      await expect(
        manager.bindTarget({
          threadId: "channel:reload-fixture",
          channelId: "channel:reload-fixture",
          targetKind: "subagent",
          targetSessionKey: "agent:main:subagent:reload-fixture",
          agentId: "main",
        }),
      ).resolves.toMatchObject({ targetSessionKey: "agent:main:subagent:reload-fixture" });
      const accountTails = firstState.accountOperationTails;
      await manager.stop();
      expect(first.getThreadBindingManager("work")).toBeNull();

      vi.resetModules();
      const second = await import("./thread-bindings.manager.js");
      const { THREAD_BINDINGS_STATE: secondState } = await import("./thread-bindings.state.js");
      expect(secondState).toBe(predecessor);
      expect(secondState.accountOperationTails).toBe(accountTails);
      const replacement = await second.createThreadBindingManager({
        cfg: EMPTY_DISCORD_TEST_CONFIG,
        accountId: "work",
        persist: false,
        enableSweeper: false,
      });
      const at = Date.now() + 1_000;
      await expect(
        replacement.touchThread({ threadId: "channel:reload-fixture", at, persist: false }),
      ).resolves.toMatchObject({ lastActivityAt: at });
      await replacement.stop();
      expect(second.getThreadBindingManager("work")).toBeNull();
    } finally {
      try {
        await resetThreadBindingsForTests();
      } finally {
        globalStore[stateKey] = originalState;
        vi.resetModules();
      }
    }
  });
});
