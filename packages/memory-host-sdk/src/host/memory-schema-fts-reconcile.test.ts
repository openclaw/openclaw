// Memory FTS reconciliation keeps derived schemas aligned with canonical data.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  dropMemoryChunkFtsTriggers,
  dropMemoryPathFtsTriggers,
  ensureMemoryIndexSchema,
} from "./memory-schema.js";

describe("memory FTS schema reconciliation", () => {
  it("rebuilds pre-trigger body and path FTS rowids even when the row counts match", () => {
    const db = new DatabaseSync(":memory:");
    try {
      ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: true });
      dropMemoryChunkFtsTriggers(db);
      dropMemoryPathFtsTriggers(db);
      db.exec(`
        INSERT INTO memory_index_sources(id, path, source, hash, mtime, size)
        VALUES (23, 'memory/kept.md', 'memory', 'source-hash', 1, 1);
        INSERT INTO memory_index_paths_fts(rowid, path, source) VALUES (7, 'stale.md', 'memory');
        INSERT INTO memory_index_chunks
          (chunk_rowid, id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
        VALUES (41, 'kept', 'memory/kept.md', 'memory', 1, 1, 'hash', 'model', 'kept body', X'', 1);
        INSERT INTO memory_index_chunks_fts
          (rowid, text, id, path, source, model, start_line, end_line)
        VALUES (7, 'kept body', 'kept', 'memory/kept.md', 'memory', 'model', 1, 1);
      `);

      expect(
        ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: true }).ftsAvailable,
      ).toBe(true);
      expect(db.prepare("SELECT rowid, id FROM memory_index_chunks_fts").all()).toEqual([
        { rowid: 41, id: "kept" },
      ]);
      expect(db.prepare("SELECT rowid, path FROM memory_index_paths_fts").all()).toEqual([
        { rowid: 23, path: "memory/kept.md" },
      ]);
      db.exec("DELETE FROM memory_index_chunks WHERE id = 'kept'");
      expect(
        db
          .prepare(
            "SELECT id FROM memory_index_chunks_fts WHERE memory_index_chunks_fts MATCH 'kept'",
          )
          .all(),
      ).toEqual([]);
      expect(db.prepare("SELECT id FROM memory_index_chunks_fts").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("rebuilds a populated body index when its row count diverges", () => {
    const db = new DatabaseSync(":memory:");
    try {
      ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: false });
      db.exec(`
        INSERT INTO memory_index_chunks
          (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
        VALUES
          ('kept', 'memory/kept.md', 'memory', 1, 1, 'kept-hash', 'model', 'kept body', X'', 1),
          ('missing', 'memory/missing.md', 'memory', 1, 1, 'missing-hash', 'model', 'missing body', X'', 1);
      `);
      expect(
        ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: true }).ftsAvailable,
      ).toBe(true);
      db.exec("DELETE FROM memory_index_chunks_fts WHERE id = 'missing'");

      expect(
        ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: true }).ftsAvailable,
      ).toBe(true);

      expect(db.prepare("SELECT id FROM memory_index_chunks_fts ORDER BY id").all()).toEqual([
        { id: "kept" },
        { id: "missing" },
      ]);
      expect(
        db
          .prepare("SELECT id FROM memory_index_chunks_fts WHERE memory_index_chunks_fts MATCH ?")
          .all("missing"),
      ).toEqual([{ id: "missing" }]);
      expect(db.prepare("SELECT id FROM memory_index_chunks ORDER BY id").all()).toEqual([
        { id: "kept" },
        { id: "missing" },
      ]);
    } finally {
      db.close();
    }
  });

  it("counts derived rows from the FTS5 docsize table, not by scanning the FTS table", () => {
    const db = new DatabaseSync(":memory:");
    try {
      expect(
        ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: true }).ftsAvailable,
      ).toBe(true);
      const insert = db.prepare(
        `INSERT INTO memory_index_chunks
           (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
         VALUES (?, 'memory/seed.md', 'memory', 1, 1, ?, 'model', ?, X'', 1)`,
      );
      // Deletes, re-inserts and empty-text rows move %_docsize alongside the FTS content rows.
      for (let i = 0; i < 40; i++) {
        insert.run(`chunk-${i}`, `hash-${i}`, i % 10 === 0 ? "" : `seed body ${i}`);
      }
      db.exec("DELETE FROM memory_index_chunks WHERE CAST(substr(id, 7) AS INTEGER) % 3 = 0");
      for (const i of [3, 6, 9]) {
        insert.run(`chunk-${i}`, `rehash-${i}`, `reinserted body ${i}`);
      }
      db.exec("UPDATE memory_index_chunks SET text = 'edited body' WHERE id = 'chunk-1'");

      const prepare = vi.spyOn(db, "prepare");
      let preparedSql: string[] = [];
      try {
        expect(
          ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: true }).ftsAvailable,
        ).toBe(true);
        preparedSql = prepare.mock.calls.map(([sql]) => sql);
      } finally {
        prepare.mockRestore();
      }
      const countSql = preparedSql.find((sql) => sql.includes("derived_count"));
      expect(countSql).toBeDefined();
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${countSql}`)
        .all()
        .map((row) => String(row.detail));
      expect(plan.filter((detail) => detail.includes("VIRTUAL TABLE"))).toEqual([]);
      expect(plan.join("\n")).toContain("memory_index_chunks_fts_docsize");

      const counts = db.prepare(String(countSql)).get() as {
        canonical_count: number;
        derived_count: number;
      };
      const ftsCount = db.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks_fts").get() as {
        n: number;
      };
      expect(counts).toEqual({ canonical_count: 29, derived_count: ftsCount.n });
      expect(ftsCount.n).toBe(29);
    } finally {
      db.close();
    }
  });

  it("rebuilds body and path indexes when their tokenizer changes", () => {
    const db = new DatabaseSync(":memory:");
    try {
      expect(
        ensureMemoryIndexSchema({
          db,
          cacheEnabled: false,
          ftsEnabled: true,
          ftsTokenizer: "unicode61",
        }).ftsAvailable,
      ).toBe(true);
      db.exec(`
        INSERT INTO memory_index_sources (path, source, hash, mtime, size)
        VALUES ('memory/needle.md', 'memory', 'source-hash', 1, 1);
        INSERT INTO memory_index_chunks
          (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
        VALUES
          ('kept', 'memory/needle.md', 'memory', 1, 1, 'chunk-hash', 'model', 'needle body', X'', 1);
      `);

      expect(
        ensureMemoryIndexSchema({
          db,
          cacheEnabled: false,
          ftsEnabled: true,
          ftsTokenizer: "trigram",
        }).ftsAvailable,
      ).toBe(true);

      const derivedSchemas = db
        .prepare(
          "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name IN ('memory_index_chunks_fts', 'memory_index_paths_fts') ORDER BY name",
        )
        .all() as Array<{ name: string; sql: string }>;
      expect(derivedSchemas).toHaveLength(2);
      expect(
        derivedSchemas.every((schema) =>
          schema.sql.includes("tokenize='trigram case_sensitive 0'"),
        ),
      ).toBe(true);
      expect(db.prepare("SELECT id, text FROM memory_index_chunks_fts").all()).toEqual([
        { id: "kept", text: "needle body" },
      ]);
      expect(db.prepare("SELECT path, source FROM memory_index_paths_fts").all()).toEqual([
        { path: "memory/needle.md", source: "memory" },
      ]);
      expect(db.prepare("SELECT id, text FROM memory_index_chunks").all()).toEqual([
        { id: "kept", text: "needle body" },
      ]);
    } finally {
      db.close();
    }
  });

  it.each(["fts5", "ordinary"])("repairs malformed %s derived tables", (kind) => {
    const db = new DatabaseSync(":memory:");
    try {
      ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: false });
      const tableDefinition = kind === "fts5" ? "VIRTUAL TABLE" : "TABLE";
      const columns = kind === "fts5" ? "USING fts5(wrong)" : "(wrong TEXT)";
      db.exec(`
        INSERT INTO memory_index_sources (path, source, hash, mtime, size)
        VALUES ('memory/kept.md', 'memory', 'source-hash', 1, 1);
        INSERT INTO memory_index_chunks
          (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
        VALUES
          ('kept', 'memory/kept.md', 'memory', 1, 1, 'chunk-hash', 'model', 'kept body', X'', 1);
        CREATE ${tableDefinition} memory_index_chunks_fts ${columns};
        CREATE ${tableDefinition} memory_index_paths_fts ${columns};
        CREATE TRIGGER memory_index_paths_fts_after_insert
        AFTER INSERT ON memory_index_sources BEGIN SELECT 1; END;
      `);

      expect(
        ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: true }).ftsAvailable,
      ).toBe(true);
      expect(db.prepare("SELECT id, text FROM memory_index_chunks_fts").all()).toEqual([
        { id: "kept", text: "kept body" },
      ]);
      expect(db.prepare("SELECT path, source FROM memory_index_paths_fts").all()).toEqual([
        { path: "memory/kept.md", source: "memory" },
      ]);
      expect(db.prepare("SELECT id, text FROM memory_index_chunks").all()).toEqual([
        { id: "kept", text: "kept body" },
      ]);
      db.prepare(
        "INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?, ?, ?, ?, ?)",
      ).run("memory/later.md", "memory", "later-hash", 2, 2);
      expect(db.prepare("SELECT path FROM memory_index_paths_fts ORDER BY path").all()).toEqual([
        { path: "memory/kept.md" },
        { path: "memory/later.md" },
      ]);
    } finally {
      db.close();
    }
  });

  it.each(["memory_index_chunks_fts", "memory_index_paths_fts", "custom_memory_fts"])(
    "rejects a colliding view at %s without changing it or canonical rows",
    (viewName) => {
      const db = new DatabaseSync(":memory:");
      try {
        ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: false });
        db.exec(`
          INSERT INTO memory_index_sources (path, source, hash, mtime, size)
          VALUES ('memory/kept.md', 'memory', 'source-hash', 1, 1);
          INSERT INTO memory_index_chunks
            (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
          VALUES
            ('kept', 'memory/kept.md', 'memory', 1, 1, 'chunk-hash', 'model', 'kept body', X'', 1);
          CREATE VIEW ${viewName} AS SELECT ${
            viewName === "memory_index_paths_fts"
              ? "path, source FROM memory_index_sources"
              : "text, id, path, source, model, start_line, end_line FROM memory_index_chunks"
          };
        `);
        const readView = () =>
          db.prepare("SELECT type, sql FROM sqlite_schema WHERE name = ?").get(viewName);
        const viewBefore = readView();
        const rowsBefore = db.prepare(`SELECT * FROM ${viewName}`).all();

        expect(
          ensureMemoryIndexSchema({
            db,
            cacheEnabled: false,
            ftsEnabled: true,
            ...(viewName === "custom_memory_fts" ? { ftsTable: viewName } : {}),
          }).ftsAvailable,
        ).toBe(false);

        expect(readView()).toEqual(viewBefore);
        expect(db.prepare(`SELECT * FROM ${viewName}`).all()).toEqual(rowsBefore);
        expect(db.prepare("SELECT id, text FROM memory_index_chunks").all()).toEqual([
          { id: "kept", text: "kept body" },
        ]);
        expect(db.prepare("SELECT path, source FROM memory_index_sources").all()).toEqual([
          { path: "memory/kept.md", source: "memory" },
        ]);
      } finally {
        db.close();
      }
    },
  );

  it.each([
    {
      name: "indexed metadata columns",
      definition: "fts5(text, id, path, source, model, start_line, end_line)",
    },
    {
      name: "contentless storage",
      definition:
        "fts5(text, id UNINDEXED, path UNINDEXED, source UNINDEXED, model UNINDEXED, start_line UNINDEXED, end_line UNINDEXED, content='')",
    },
  ])("repairs body indexes with $name", ({ definition }) => {
    const db = new DatabaseSync(":memory:");
    try {
      ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: false });
      db.exec(`
        INSERT INTO memory_index_chunks
          (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
        VALUES
          ('kept', 'memory/kept.md', 'memory', 1, 1, 'chunk-hash', 'model', 'kept body', X'', 1);
        CREATE VIRTUAL TABLE memory_index_chunks_fts USING ${definition};
      `);

      expect(
        ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: true }).ftsAvailable,
      ).toBe(true);
      expect(db.prepare("SELECT id, text FROM memory_index_chunks_fts").all()).toEqual([
        { id: "kept", text: "kept body" },
      ]);
      expect(
        db
          .prepare("SELECT id FROM memory_index_chunks_fts WHERE memory_index_chunks_fts MATCH ?")
          .all("kept"),
      ).toEqual([{ id: "kept" }]);
      expect(
        db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'memory_index_chunks_fts'").get(),
      ).toEqual({
        sql: expect.stringContaining("id UNINDEXED"),
      });
    } finally {
      db.close();
    }
  });

  it.each(["memory_index_chunks", "MEMORY_INDEX_CHUNKS"])(
    "never drops canonical chunks for the colliding custom FTS table name %s",
    (ftsTable) => {
      const db = new DatabaseSync(":memory:");
      try {
        ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: false });
        db.exec(`
        INSERT INTO memory_index_chunks
          (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
        VALUES
          ('kept', 'memory/kept.md', 'memory', 1, 1, 'chunk-hash', 'model', 'kept body', X'', 1);
      `);

        expect(
          ensureMemoryIndexSchema({
            db,
            cacheEnabled: false,
            ftsEnabled: true,
            ftsTable,
          }).ftsAvailable,
        ).toBe(false);
        expect(db.prepare("SELECT id, text FROM memory_index_chunks").all()).toEqual([
          { id: "kept", text: "kept body" },
        ]);
      } finally {
        db.close();
      }
    },
  );

  it("never treats FTS-like text in an ordinary custom table as an FTS declaration", () => {
    const db = new DatabaseSync(":memory:");
    try {
      ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: false });
      db.exec(`
        CREATE TABLE custom_memory_fts (
          description TEXT NOT NULL DEFAULT 'USING fts5(text, id)'
        );
        INSERT INTO custom_memory_fts DEFAULT VALUES;
      `);

      expect(
        ensureMemoryIndexSchema({
          db,
          cacheEnabled: false,
          ftsEnabled: true,
          ftsTable: "custom_memory_fts",
        }).ftsAvailable,
      ).toBe(false);
      expect(db.prepare("SELECT description FROM custom_memory_fts").all()).toEqual([
        { description: "USING fts5(text, id)" },
      ]);
    } finally {
      db.close();
    }
  });

  it.each(["memory_index_paths_fts", "MEMORY_INDEX_PATHS_FTS"])(
    "never replaces the reserved path FTS table through the custom body alias %s",
    (ftsTable) => {
      const db = new DatabaseSync(":memory:");
      try {
        expect(
          ensureMemoryIndexSchema({ db, cacheEnabled: false, ftsEnabled: true }).ftsAvailable,
        ).toBe(true);
        db.prepare(
          "INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?, ?, ?, ?, ?)",
        ).run("memory/kept.md", "memory", "source-hash", 1, 1);

        expect(
          ensureMemoryIndexSchema({
            db,
            cacheEnabled: false,
            ftsEnabled: true,
            ftsTable,
          }).ftsAvailable,
        ).toBe(false);
        db.prepare(
          "INSERT INTO memory_index_sources (path, source, hash, mtime, size) VALUES (?, ?, ?, ?, ?)",
        ).run("memory/later.md", "memory", "later-hash", 2, 2);
        expect(db.prepare("SELECT path FROM memory_index_paths_fts ORDER BY path").all()).toEqual([
          { path: "memory/kept.md" },
          { path: "memory/later.md" },
        ]);
      } finally {
        db.close();
      }
    },
  );
});
