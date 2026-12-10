// Generation 7 fed inline dreaming fences to the chunker. A persisted
// generation 7 index must lose its fenced chunks on the first ordinary
// search after the upgrade, with the note untouched and no forced rebuild.
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  hashText,
  MEMORY_CHUNKING_VERSION,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { expect, it } from "vitest";
import { createManagerIndexFixture } from "./manager-index.test-support.js";
import type { MemoryIndexMeta } from "./manager-reindex-state.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./index.js");
const fixture = createManagerIndexFixture({ getMemorySearchManager, closeAllMemorySearchManagers });

const NOTE_LINES = [
  "# 2026-01-13",
  "Glacier backups run nightly and the restore drill passed.",
  "<!-- openclaw:dreaming:light:start -->",
  "The velvetquasar ledger hums under the pier at midnight.",
  "<!-- openclaw:dreaming:light:end -->",
  "Harborlight maintenance is booked for Friday morning.",
];
const NOTE = `${NOTE_LINES.join("\n")}\n`;

async function closeManager(manager: Awaited<ReturnType<typeof fixture.getFreshManager>>) {
  await manager.close();
  await closeAllMemorySearchManagers();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
}

function withDatabase<T>(dbPath: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function readMeta(db: DatabaseSync): MemoryIndexMeta {
  const value = db
    .prepare("SELECT value FROM memory_index_meta WHERE key = 'memory_index_meta_v1'")
    .get()?.value;
  if (typeof value !== "string") {
    throw new Error("fixture index metadata is missing");
  }
  return JSON.parse(value) as MemoryIndexMeta;
}

function writeChunkingVersion(dbPath: string, chunkingVersion: number) {
  withDatabase(dbPath, (db) =>
    db
      .prepare("UPDATE memory_index_meta SET value = ? WHERE key = 'memory_index_meta_v1'")
      .run(JSON.stringify({ ...readMeta(db), chunkingVersion })),
  );
}

const citation = (hits: Array<{ path: string; startLine: number; endLine: number }>) =>
  hits
    .filter((hit) => hit.path === "memory/2026-01-13.md")
    .map(({ path: hitPath, startLine, endLine }) => ({ path: hitPath, startLine, endLine }));

it("drops fenced dreaming chunks from a persisted generation 7 index on ordinary search", async () => {
  expect(MEMORY_CHUNKING_VERSION).toBeGreaterThan(7);
  const cfg = fixture.createConfig({ vectorEnabled: false });
  const notePath = path.join(fixture.paths.memory, "2026-01-13.md");
  // Recreate the rows generation 7 persisted: it chunked the fenced text
  // inline, so seed the same note with the marker punctuation neutralized
  // (same bytes per line), then restore the real note and point the source
  // record at it. From here the index is exactly what an unchanged daily
  // note looked like in a generation 7 store: fenced chunk present, source
  // hash, mtime, and size all matching the file on disk.
  await fs.writeFile(notePath, NOTE.replaceAll("openclaw:dreaming:", "openclaw-dreaming-"));
  const seeded = await fixture.getFreshManager(cfg);
  await seeded.sync({ reason: "test", force: true });
  const dbPath = seeded.status().dbPath;
  if (!dbPath) {
    throw new Error("fixture database path is missing");
  }
  expect(citation(await seeded.search("velvetquasar", { lexicalOnly: true }))).not.toEqual([]);
  const glacierBefore = citation(await seeded.search("glacier", { lexicalOnly: true }));
  const harborBefore = citation(await seeded.search("harborlight", { lexicalOnly: true }));
  expect(glacierBefore).not.toEqual([]);
  expect(harborBefore).not.toEqual([]);
  await closeManager(seeded);

  await fs.writeFile(notePath, NOTE);
  const stat = await fs.stat(notePath);
  withDatabase(dbPath, (db) =>
    db
      .prepare(
        "UPDATE memory_index_sources SET hash = ?, mtime = ?, size = ? WHERE path = ? AND source = 'memory'",
      )
      .run(hashText(NOTE), stat.mtimeMs, stat.size, "memory/2026-01-13.md"),
  );

  // Control: at the current generation the unchanged note is skipped, so
  // the fenced hit survives. The generation is the only thing that can
  // reconcile it, which is why reusing 7 would have kept it forever.
  const current = await fixture.getFreshManager(cfg, "default");
  expect(citation(await current.search("velvetquasar", { lexicalOnly: true }))).not.toEqual([]);
  await closeManager(current);

  writeChunkingVersion(dbPath, 7);
  const upgraded = await fixture.getFreshManager(cfg, "default");
  // First ordinary search, no forced rebuild and no explicit sync.
  expect(citation(await upgraded.search("glacier", { lexicalOnly: true }))).toEqual(glacierBefore);
  expect(withDatabase(dbPath, readMeta).chunkingVersion).toBe(MEMORY_CHUNKING_VERSION);
  expect(await upgraded.search("velvetquasar", { lexicalOnly: true })).toEqual([]);
  expect(citation(await upgraded.search("harborlight", { lexicalOnly: true }))).toEqual(
    harborBefore,
  );
  expect(await fs.readFile(notePath, "utf8")).toBe(NOTE);
  await closeManager(upgraded);
});
