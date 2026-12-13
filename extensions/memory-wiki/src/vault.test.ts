// Memory Wiki tests cover vault plugin behavior.
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { configureMemoryWikiCompiledCacheStore } from "./compiled-cache.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";
import { activateExistingMemoryWikiVault, initializeMemoryWikiVault } from "./vault.js";

const { configureCompiledCacheStore, createVault } = createMemoryWikiTestHarness();

describe("initializeMemoryWikiVault", () => {
  it("creates the wiki layout and seed files", async () => {
    const { rootDir, config, read } = await createVault({
      prefix: "memory-wiki-",
      config: {
        vault: {
          renderMode: "obsidian",
        },
      },
    });

    const result = await initializeMemoryWikiVault(config, {
      nowMs: Date.UTC(2026, 3, 5, 12, 0, 0),
    });

    expect(result.created).toBe(true);
    await Promise.all(
      ["sources", "entities", "concepts", "syntheses", "reports"].map(async (relativeDir) => {
        const dirStat = await fs.stat(path.join(rootDir, relativeDir));
        expect(dirStat.isDirectory()).toBe(true);
      }),
    );
    await expect(read("AGENTS.md")).resolves.toContain("Memory Wiki Agent Guide");
    const wiki = await read("WIKI.md");
    expect(wiki).toContain("Render mode: `obsidian`");
    expect(wiki).toContain("snapshots live in OpenClaw plugin state");
    for (const name of ["cache", "state.json", "locks"]) {
      await expect(fs.access(path.join(rootDir, ".openclaw-wiki", name))).rejects.toThrow(/ENOENT/);
    }
  });

  it("is idempotent when the vault already exists", async () => {
    const { config } = await createVault({
      prefix: "memory-wiki-",
    });

    await initializeMemoryWikiVault(config);
    const second = await initializeMemoryWikiVault(config);

    expect(second.created).toBe(false);
    expect(second.createdDirectories).toHaveLength(0);
    expect(second.createdFiles).toHaveLength(0);
  });

  it("reactivates an existing vault without recreating scaffold or rewriting source pages", async () => {
    const { rootDir, config, read, write } = await createVault({
      prefix: "memory-wiki-",
      initialize: true,
    });
    const source = "# Preserved\n";
    const removedScaffoldPath = path.join(rootDir, "AGENTS.md");
    await write("sources/preserved.md", source);
    await fs.rm(removedScaffoldPath);
    configureMemoryWikiCompiledCacheStore(undefined);
    configureCompiledCacheStore();

    await activateExistingMemoryWikiVault(config);

    await expect(read("sources/preserved.md")).resolves.toBe(source);
    await expect(fs.access(removedScaffoldPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
