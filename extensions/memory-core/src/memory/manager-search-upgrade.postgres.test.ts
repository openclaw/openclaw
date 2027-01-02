import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import type { EmbeddingInput } from "openclaw/plugin-sdk/embedding-providers";
import { readMemorySearchManagerStatus } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAllMemorySearchManagers, getMemorySearchManager } from "./index.js";
import { createPostgresIndexFixture } from "./postgres-index.test-support.js";

const state = vi.hoisted(() => ({
  olderFormat: false,
  beforeEmbed: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("openclaw/plugin-sdk/memory-core-host-engine-storage", async (original) => {
  const actual =
    await original<typeof import("openclaw/plugin-sdk/memory-core-host-engine-storage")>();
  return {
    ...actual,
    get MEMORY_CHUNKING_VERSION() {
      return actual.MEMORY_CHUNKING_VERSION - (state.olderFormat ? 1 : 0);
    },
  };
});

vi.mock("./embeddings.js", async (original) => ({
  ...(await original<typeof import("./embeddings.js")>()),
  resolveEmbeddingProviderIndexIdentity: ({ model }: { model: string }) => ({
    provider: { id: "openai", model },
  }),
  createEmbeddingProvider: async ({ model }: { model: string }) => ({
    requestedProvider: "openai",
    provider: {
      id: "openai",
      model,
      embed: async () => [1, 0, 0],
      embedBatch: async (inputs: EmbeddingInput[]) => {
        await state.beforeEmbed?.();
        return inputs.map(() => [1, 0, 0]);
      },
    },
  }),
}));

describe("PostgreSQL memory format upgrade", () => {
  const fixture = createPostgresIndexFixture("memory_search_upgrade", "postgres", (workspace) => ({
    database: { engine: "postgres" },
    plugins: { enabled: false },
    agents: { ownership: "explicit", entries: { main: { workspace } } },
    memory: {
      search: {
        provider: "openai",
        model: "three-dimensions",
        fallback: "none",
        sources: ["memory", "sessions"],
        experimental: { sessionMemory: true },
        cache: { enabled: false },
        store: { vector: { enabled: true }, fts: { tokenizer: "unicode61" } },
        query: { minScore: 0 },
      },
    },
  }));

  afterEach(() => {
    state.beforeEmbed = undefined;
    return fixture.run(() => closeAllMemorySearchManagers());
  });

  it.skipIf(fixture.unavailable)("publishes the rebuild while an agent turn is active", async () =>
    fixture.run(async () => {
      const memory = path.join(fixture.workspace, "memory");
      await fs.mkdir(memory, { recursive: true });
      await fs.writeFile(path.join(memory, "quartz.md"), "Quartz compass points north.");
      const session = {
        agentId: "main",
        sessionKey: "agent:main:telegram:direct:upgrade",
        storePath: path.join(
          process.env.OPENCLAW_STATE_DIR!,
          "agents",
          "main",
          "sessions",
          "sessions.json",
        ),
      };
      await upsertSessionEntry({
        ...session,
        entry: { sessionId: "upgrade", updatedAt: Date.now() },
      });
      await appendSessionTranscriptMessageByIdentity({
        ...session,
        sessionId: "upgrade",
        message: { role: "user", content: "Topaz ledger", timestamp: Date.now() },
      });
      const open = async (purpose: "cli" | "default") => {
        const { manager, error } = await getMemorySearchManager({
          cfg: fixture.config,
          agentId: "main",
          purpose,
          runInBackgroundContext: fixture.run,
        });
        assert(manager, error ?? "Expected memory manager");
        return manager;
      };
      state.olderFormat = true;
      await (
        await open("cli")
      ).sync!({ reason: "cli", force: true });
      await closeAllMemorySearchManagers();
      state.olderFormat = false;
      await fs.writeFile(path.join(memory, "amber.md"), "Amber lantern hangs by the door.");

      const embedding = Promise.withResolvers<void>();
      let batches = 0;
      state.beforeEmbed = () => {
        batches += 1;
        return embedding.promise;
      };
      const manager = await open("default");
      const fields = manager as unknown as {
        sessionAgentBusy: boolean;
        awaitManagerIdle(): Promise<void>;
      };
      fields.sessionAgentBusy = true;
      const hit = [{ path: "memory/quartz.md" }];
      const results: Awaited<ReturnType<typeof manager.search>>[] = [];
      const searches = (async () => {
        results.push(await manager.search("quartz"));
        results.push(await manager.search("quartz"));
      })();
      try {
        await vi.waitFor(() => expect(results).toMatchObject([hit, hit]), { timeout: 10_000 });
        expect((await readMemorySearchManagerStatus(manager)).custom?.indexIdentity).toMatchObject({
          status: "mismatched",
        });
        await vi.waitFor(() => expect(batches).toBe(1), { timeout: 10_000 });
      } finally {
        embedding.resolve();
        await searches;
      }
      await fields.awaitManagerIdle();

      expect(batches).toBe(1);
      expect((await manager.search("lantern"))[0]).toMatchObject({ path: "memory/amber.md" });
      const status = await readMemorySearchManagerStatus(manager);
      expect(status.lastSyncError).toBeUndefined();
      expect(status.custom?.indexIdentity).toEqual({ status: "valid" });
      expect(batches).toBe(1);
    }),
  );
});
