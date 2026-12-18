import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { MemoryEmbeddingProvider } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { hashText } from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import * as memoryRuntime from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { describe, expect, it, vi } from "vitest";
import * as indexSource from "./manager-index-source.js";
import {
  createManagerIndexFixture,
  memoryIndexFixtureWriter,
} from "./manager-index.test-support.js";
import * as knnSubprocess from "./manager-search-knn.js";

const memory = await import("./index.js");

describe("memory search provenance enrichment", () => {
  const fixture = createManagerIndexFixture(memory);

  it.each([
    { purpose: "default", touched: false, failure: "none" },
    { purpose: "cli", touched: false, failure: "none" },
    { purpose: "default", touched: true, failure: "none" },
    { purpose: "cli", touched: true, failure: "none" },
    { purpose: "cli", touched: true, failure: "history" },
    { purpose: "default", touched: true, failure: "history" },
    { purpose: "default", touched: true, failure: "source-missing" },
    { purpose: "default", touched: true, failure: "source-unclassified" },
  ] as const)(
    "repairs unchanged file quarantine metadata on $purpose restart (timestamp changed: $touched, recovery: $failure) without embedding again",
    async ({ purpose, touched, failure }) => {
      const cfg = fixture.createConfig({ vectorEnabled: false });
      using sourceRead = vi.spyOn(indexSource, "readMemoryIndexSource");
      using archive = vi
        .spyOn(memoryRuntime, "listHistoricalMemoryArtifactWrites")
        .mockResolvedValue([
          {
            relativePath: "MEMORY.md",
            provenance: {
              fileHash: hashText("Violet migration note."),
              originClass: "untrusted",
              observedAt: 1,
            },
          },
          {
            relativePath: "memory/mixed.md",
            provenance: {
              fileHash: hashText("Violet mixed lineage."),
              originClass: "untrusted",
              observedAt: 1,
            },
          },
        ]);
      await fs.writeFile(path.join(fixture.paths.workspace, "MEMORY.md"), "Violet migration note.");
      await fs.writeFile(path.join(fixture.paths.memory, "mixed.md"), "Violet mixed lineage.");
      await fs.writeFile(path.join(fixture.paths.memory, "unknown.md"), "Violet unknown lineage.");
      let manager = await fixture.getPersistentManager(cfg);
      await manager.sync({ reason: "test" });
      let writer = memoryIndexFixtureWriter(manager);
      writer.exec(`UPDATE memory_index_chunk_provenance SET origin_class = 'untrusted'
        WHERE chunk_id IN (SELECT id FROM memory_index_chunks WHERE path = 'MEMORY.md');
        UPDATE memory_index_chunk_provenance SET origin_class = 'untrusted', supersedes_key = 'session-lineage'
        WHERE chunk_id IN (SELECT id FROM memory_index_chunks WHERE path = 'memory/mixed.md');
        UPDATE memory_index_chunk_provenance SET origin_class = 'untrusted'
        WHERE chunk_id IN (SELECT id FROM memory_index_chunks WHERE path = 'memory/unknown.md');`);
      const chunks = writer
        .prepare("SELECT id, hash, embedding FROM memory_index_chunks ORDER BY id")
        .all();
      const originalSource = writer
        .prepare(
          "SELECT hash, mtime, size FROM memory_index_sources WHERE source = 'memory' AND path = 'MEMORY.md'",
        )
        .get();
      const embeds = fixture.provider.embedBatchCalls;
      await manager.close();
      if (touched) {
        for (const relativePath of ["MEMORY.md", "memory/mixed.md", "memory/unknown.md"]) {
          const file = path.join(fixture.paths.workspace, relativePath);
          const stat = await fs.stat(file);
          await fs.utimes(file, stat.atime, new Date(stat.mtimeMs + 60_000));
        }
      }
      manager = await fixture.getFreshManager(cfg, purpose, purpose === "cli");
      if (purpose === "cli") {
        expect((await manager.statusAsync()).sourceCounts).toContainEqual(
          expect.objectContaining({ source: "memory", dirty: false }),
        );
      }
      if (failure !== "none") {
        if (failure === "history") {
          archive.mockRejectedValueOnce(new Error("retained history unavailable"));
        } else {
          sourceRead.mockResolvedValueOnce(
            failure === "source-missing"
              ? null
              : {
                  content: "Violet migration note.",
                  pathClassification: { curatedRoot: false, originClass: "untrusted" },
                },
          );
        }
        await manager.sync({ reason: purpose === "cli" ? "cli" : "test" });
        writer = memoryIndexFixtureWriter(manager);
        expect(
          writer
            .prepare(
              "SELECT hash, mtime, size FROM memory_index_sources WHERE source = 'memory' AND path = 'MEMORY.md'",
            )
            .get(),
        ).toEqual(originalSource);
        expect(
          writer.prepare("SELECT id, hash, embedding FROM memory_index_chunks ORDER BY id").all(),
        ).toEqual(chunks);
        expect(fixture.provider.embedBatchCalls).toBe(embeds);
      }
      await manager.sync({ reason: purpose === "cli" ? "cli" : "test" });
      expect(archive).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceDir: fixture.paths.workspace }),
      );
      writer = memoryIndexFixtureWriter(manager);
      expect(
        writer.prepare("SELECT id, hash, embedding FROM memory_index_chunks ORDER BY id").all(),
      ).toEqual(chunks);
      expect(fixture.provider.embedBatchCalls).toBe(embeds);
      expect(
        writer
          .prepare(
            "SELECT p.origin_class FROM memory_index_chunks c JOIN memory_index_chunk_provenance p ON p.chunk_id = c.id WHERE c.source = 'memory' AND c.path = 'MEMORY.md'",
          )
          .all(),
      ).toEqual([{ origin_class: "agent" }]);
      const hits = await manager.search("Violet", { lexicalOnly: true, minScore: 0 });
      expect(hits.find((hit) => hit.path === "MEMORY.md")?.provenance?.originClass).toBe("agent");
      expect(hits.find((hit) => hit.path === "memory/mixed.md")?.provenance).toMatchObject({
        originClass: "untrusted",
        supersedesKey: "session-lineage",
      });
      expect(hits.find((hit) => hit.path === "memory/unknown.md")?.provenance?.originClass).toBe(
        "untrusted",
      );
      await manager.close();
      manager = await fixture.getFreshManager(cfg, "cli", true);
      expect((await manager.statusAsync()).sourceCounts).toContainEqual(
        expect.objectContaining({ source: "memory", dirty: false }),
      );
    },
  );

  it.each(["available", "late"])(
    "preserves the original timestamp after repeated rejected provenance repairs (history: %s)",
    async (history) => {
      const content = "Violet uncertain origin.";
      using archive = vi
        .spyOn(memoryRuntime, "listHistoricalMemoryArtifactWrites")
        .mockResolvedValue([
          {
            relativePath: "MEMORY.md",
            provenance: { fileHash: hashText(content), originClass: "untrusted", observedAt: 1 },
          },
        ]);
      const file = path.join(fixture.paths.workspace, "MEMORY.md");
      await fs.writeFile(file, content);
      const cfg = fixture.createConfig({ vectorEnabled: false });
      let manager = await fixture.getPersistentManager(cfg);
      await manager.sync({ reason: "test" });
      let writer = memoryIndexFixtureWriter(manager);
      const originalSource = writer
        .prepare(
          "SELECT hash, mtime, size FROM memory_index_sources WHERE source = 'memory' AND path = 'MEMORY.md'",
        )
        .get();
      const stat = await fs.stat(file);
      const changedMtime = Math.floor(stat.mtimeMs) + 60_000;
      writer
        .prepare(`UPDATE memory_index_chunk_provenance SET origin_class = 'untrusted', observed_at = ?
      WHERE chunk_id IN (SELECT id FROM memory_index_chunks WHERE path = 'MEMORY.md')`)
        .run(changedMtime);
      const chunks = writer
        .prepare("SELECT id, hash, embedding FROM memory_index_chunks ORDER BY id")
        .all();
      const embeds = fixture.provider.embedBatchCalls;
      await manager.close();
      await fs.utimes(file, stat.atime, new Date(changedMtime));
      manager = await fixture.getFreshManager(cfg, "cli", true);
      if (history === "late") {
        archive.mockResolvedValueOnce([]);
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await manager.sync({ reason: "cli" });
        writer = memoryIndexFixtureWriter(manager);
        expect(
          writer
            .prepare(
              "SELECT hash, mtime, size FROM memory_index_sources WHERE source = 'memory' AND path = 'MEMORY.md'",
            )
            .get(),
        ).toEqual(originalSource);
        expect(
          writer
            .prepare(
              "SELECT p.origin_class, p.observed_at FROM memory_index_chunks c JOIN memory_index_chunk_provenance p ON p.chunk_id = c.id WHERE c.source = 'memory' AND c.path = 'MEMORY.md'",
            )
            .all(),
        ).toEqual([{ origin_class: "untrusted", observed_at: changedMtime }]);
        expect(
          writer.prepare("SELECT id, hash, embedding FROM memory_index_chunks ORDER BY id").all(),
        ).toEqual(chunks);
        expect(fixture.provider.embedBatchCalls).toBe(embeds);
      }
      expect(archive).toHaveBeenCalled();
      expect(await fs.readFile(file, "utf8")).toBe(content);
      await manager.close();
      manager = await fixture.getFreshManager(cfg, "cli", true);
      expect((await manager.statusAsync()).sourceCounts).toContainEqual(
        expect.objectContaining({ source: "memory", dirty: false }),
      );
      await manager.close();
      await fs.writeFile(file, "Violet owner revision.");
      manager = await fixture.getFreshManager(cfg, "cli", true);
      expect((await manager.statusAsync()).sourceCounts).toContainEqual(
        expect.objectContaining({ source: "memory", dirty: true }),
      );
      await manager.sync({ reason: "cli" });
      expect(
        (await manager.search("owner revision", { lexicalOnly: true, minScore: 0 })).find(
          (hit) => hit.path === "MEMORY.md",
        )?.provenance?.originClass,
      ).toBe("agent");
    },
  );

  it.each([
    { name: "body keywords", query: "violet", vector: false },
    { name: "path keywords", query: "orchid", vector: false },
    { name: "exact paths", query: "orchid-0.md", vector: false },
    { name: "keyword fallback", query: "violet absentphrase", vector: false },
    { name: "KNN", query: "semantic needle", vector: true },
    { name: "embedding scan", query: "semantic needle", vector: false },
  ])("returns authoritative metadata through $name without main-thread SQL", async (entry) => {
    await fs.rm(path.join(fixture.paths.memory, "2026-01-12.md"));
    const paths = Array.from({ length: 32 }, (_, index) => `memory/orchid-${index}.md`);
    await Promise.all(
      paths.map((relPath, index) =>
        fs.writeFile(path.join(fixture.paths.workspace, relPath), `Alpha violet record ${index}.`),
      ),
    );
    const manager = await fixture.getPersistentManager(
      fixture.createConfig({ vectorEnabled: entry.vector }),
    );
    await manager.sync({ reason: "test" });
    const { db, provider } = manager as unknown as {
      db: DatabaseSync;
      provider: MemoryEmbeddingProvider;
    };
    const writer = memoryIndexFixtureWriter(manager);
    using embed = vi.spyOn(provider, "embed");
    embed.mockResolvedValue([1, 0, 0, 0]);
    writer.exec(`
      UPDATE memory_index_chunk_provenance
      SET origin_class = 'owner', session_kind = 'interactive', observed_at = 1234,
          supersedes_key = '  tea-preference  ';
      UPDATE memory_index_chunk_provenance SET origin_class = 'untrusted', session_kind = 'unknown'
      WHERE chunk_id IN (SELECT id FROM memory_index_chunks WHERE path = 'memory/orchid-1.md');
      PRAGMA ignore_check_constraints = ON;
      UPDATE memory_index_chunk_provenance SET origin_class = 'invalid'
      WHERE chunk_id IN (SELECT id FROM memory_index_chunks WHERE path = 'memory/orchid-2.md');
      UPDATE memory_index_chunk_provenance SET session_kind = 'invalid'
      WHERE chunk_id IN (SELECT id FROM memory_index_chunks WHERE path = 'memory/orchid-3.md');
      PRAGMA ignore_check_constraints = OFF;
      DELETE FROM memory_index_chunk_provenance
      WHERE chunk_id IN (SELECT id FROM memory_index_chunks WHERE path = 'memory/orchid-4.md');
      INSERT OR REPLACE INTO memory_index_chunk_recall_metadata (chunk_id, importance, triggers, project_key)
      SELECT id, 9, ' when flying ', ' github.com/openclaw/openclaw '
      FROM memory_index_chunks WHERE path = 'memory/orchid-0.md';
    `);

    using queries = vi.spyOn(db, "prepare");
    using knn = vi.spyOn(knnSubprocess, "searchMemoryVectorIndex");
    const results = await manager.search(entry.query, {
      lexicalOnly: entry.query !== "semantic needle",
      maxResults: entry.name === "exact paths" ? 1 : paths.length,
      minScore: 0,
    });
    const expectedPaths = entry.name === "exact paths" ? paths.slice(0, 1) : paths;
    expect(results.map((result) => result.path).toSorted()).toEqual(expectedPaths.toSorted());
    expect(results[0]).toMatchObject({
      path: paths[0],
      importance: 9,
      triggers: "when flying",
      projectKey: "github.com/openclaw/openclaw",
    });
    for (const result of results) {
      expect(result.snippet).toContain("Alpha violet record");
      if (paths.slice(2, 5).includes(result.path)) {
        expect(result).not.toHaveProperty("provenance");
      } else {
        expect(result.provenance).toEqual({
          originClass: result.path === paths[1] ? "untrusted" : "owner",
          sessionKind: result.path === paths[1] ? "unknown" : "interactive",
          observedAt: 1234,
          supersedesKey: "  tea-preference  ",
        });
      }
    }
    expect(queries).not.toHaveBeenCalled();
    if (entry.vector) {
      expect(knn).toHaveBeenCalledOnce();
      const result = await knn.mock.results[0]?.value;
      expect(result?.fallbackScanRequired).toBe(false);
      expect(result?.rows.length).toBeGreaterThan(0);
      expect(manager.status().vector?.storeAvailable).toBe(true);
    }
  });
});
