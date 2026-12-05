import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { hashText } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { describe, expect, it } from "vitest";
import { keepPublishedCacheDuplicates } from "./manager-cache-retention.test-support.js";
import { createManagerIndexFixture } from "./manager-index.test-support.js";
import type { MemoryIndexManager } from "./manager.js";

function indexReader(manager: MemoryIndexManager) {
  // This fixture owns the manager and its published native database.
  const db = Reflect.get(manager, "db") as DatabaseSync;
  return {
    get: (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).get(...params),
    all: (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params),
  };
}

const memoryIndex = await import("./index.js");

describe("memory source changes during indexing", () => {
  const fixture = createManagerIndexFixture(memoryIndex);
  async function baselineIndex(
    files: Record<string, string>,
    config: Parameters<typeof fixture.createConfig>[0] = {
      provider: "none",
      sources: ["memory"],
      vectorEnabled: false,
    },
  ) {
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(fixture.paths.memory, name), content);
    }
    const manager = await fixture.getFreshManager(fixture.createConfig(config), "cli");
    await manager.sync({ reason: "baseline", force: true });
    return manager;
  }

  it.each([
    ...["batch-test", "batch-wide-test"].flatMap((provider) =>
      [false, true].flatMap((force) =>
        ["change", "delete"].map((mutation) => ({ provider, force, mutation, maintenance: false })),
      ),
    ),
    ...["change", "delete"].map((mutation) => ({
      provider: "batch-test",
      force: true,
      mutation,
      maintenance: true,
    })),
  ])(
    "keeps $mutation local during $provider indexing (force=$force, maintenance=$maintenance)",
    async ({ provider, force, mutation, maintenance }) => {
      keepPublishedCacheDuplicates();
      const changingFile = path.join(fixture.paths.memory, "changing.md");
      const siblingFile = path.join(fixture.paths.memory, "sibling.md");
      const obsoleteContent = "Obsolete alpha source awaiting embeddings.";
      const latestContent = "Latest alpha source after the concurrent edit.";
      const manager = await baselineIndex(
        { "changing.md": "Original alpha source.", "sibling.md": "Original beta sibling." },
        {
          provider,
          batchEnabled: true,
          cacheEnabled: true,
          vectorEnabled: false,
          sources: ["memory"],
        },
      );
      await fs.writeFile(changingFile, obsoleteContent);
      await fs.writeFile(siblingFile, "Updated beta sibling survives the concurrent edit.");
      Reflect.set(manager, "dirty", true);
      const embeddingGate = createDeferred<void>();
      const changingSourceReady = createDeferred<void>();
      fixture.provider.providerRuntimeBatchEntered = (_activeCalls, texts) => {
        if (texts.some((text) => text.includes("Obsolete alpha source"))) {
          fixture.provider.providerRuntimeBatchGate = embeddingGate.promise;
          changingSourceReady.resolve();
        }
      };
      if (maintenance) {
        Reflect.set(manager, "memoryFullRetryDirty", true);
      }
      const activeSync = maintenance
        ? (
            manager as unknown as {
              syncPublishedIndexInBackground: (params: { reason: string }) => Promise<void>;
            }
          ).syncPublishedIndexInBackground({ reason: "search" })
        : manager.sync({ reason: "watch", force });
      void activeSync.catch(() => undefined);
      try {
        await Promise.race([changingSourceReady.promise, activeSync]);
        expect(fixture.provider.providerRuntimeBatchGate).toBe(embeddingGate.promise);
        if (!maintenance) {
          expect(manager.status().dirty).toBe(true);
        }
        if (mutation === "delete") {
          await fs.unlink(changingFile);
        } else {
          await fs.writeFile(changingFile, latestContent);
        }
        embeddingGate.resolve();
        await expect(activeSync).resolves.toBeUndefined();
        const { all, get } = indexReader(manager);
        const indexedText = () =>
          all("SELECT text FROM memory_index_chunks")
            .map((row) => row.text)
            .join("\n");
        const expectCurrentSibling = () => {
          expect(indexedText()).toContain("Updated beta sibling");
          expect(indexedText()).not.toContain("Obsolete alpha");
        };
        expectCurrentSibling();
        expect(manager.status().dirty).toBe(true);
        expect(Reflect.get(manager, "memoryFullRetryDirty")).toBe(false);

        fixture.provider.providerRuntimeBatchCalls = [];
        await manager.sync({ reason: "retry-source" });
        expect(manager.status().dirty).toBe(false);
        expectCurrentSibling();
        if (mutation === "delete") {
          expect(
            get("SELECT path FROM memory_index_sources WHERE path = ?", "memory/changing.md"),
          ).toBeUndefined();
        } else {
          expect(indexedText()).toContain("Latest alpha source");
          expect(
            get("SELECT hash FROM memory_embedding_cache WHERE hash = ?", hashText(latestContent)),
          ).toEqual({ hash: hashText(latestContent) });
        }
        expect(fixture.provider.providerRuntimeBatchCalls.flat().join("\n")).not.toContain(
          "beta sibling",
        );
      } finally {
        embeddingGate.resolve();
        await activeSync.catch(() => undefined);
        fixture.provider.providerRuntimeBatchGate = null;
        fixture.provider.providerRuntimeBatchEntered = null;
      }
    },
  );
});
