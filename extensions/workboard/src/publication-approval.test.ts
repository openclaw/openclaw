import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { WorkboardPublicationApprovals } from "./publication-approval.js";
import {
  createWorkboardSqliteTestHarness,
  createWorkboardSqliteTestStore,
} from "./test/sqlite-store.js";

describe("Workboard publication approvals persistence", () => {
  it("persists a hashed approval across restart and still enforces one-use", async () => {
    const store = createWorkboardSqliteTestStore();
    const card = await store.create({ title: "Persistent approval" });
    await store.claim(card.id, { ownerId: "worker", ttlSeconds: 60 });
    const current = await store.get(card.id);
    const bindings = {
      cardId: card.id,
      channel: "instagram",
      assetSha256: "d".repeat(64),
      revision: "r1",
    };
    const issuer = new WorkboardPublicationApprovals(store.publicationApprovals);
    const issued = await issuer.issue(bindings, current!.metadata!.claim!, 30);
    const restarted = new WorkboardPublicationApprovals(store.publicationApprovals);
    await expect(restarted.consume(issued.grant, bindings, () => {})).resolves.toMatchObject({
      cardId: card.id,
    });
    await expect(restarted.consume(issued.grant, bindings, () => {})).rejects.toThrow(
      "unknown, expired, unbound, or already consumed",
    );
    await store.close();
  });
});

describe("Workboard SQLite schema migration", () => {
  it("migrates schema v4 to v5 preserving existing cards and creating approvals table", async () => {
    const initial = createWorkboardSqliteTestHarness();
    const card = await initial.store.create({ title: "v4 preserved card" });
    const dbPath = initial.dbPath;
    await initial.store.close();
    {
      using db = new DatabaseSync(dbPath);
      db.exec(
        "DROP TABLE workboard_publication_approvals; DELETE FROM workboard_schema_migrations WHERE id='schema-5'; INSERT OR IGNORE INTO workboard_schema_migrations (id, applied_at) VALUES ('schema-4', 1);",
      );
    }
    const migrated = createWorkboardSqliteTestHarness({ dbPath });
    try {
      await expect(migrated.store.get(card.id)).resolves.toMatchObject({
        id: card.id,
        title: "v4 preserved card",
      });
      using db = new DatabaseSync(dbPath, { readOnly: true });
      expect(
        db
          .prepare(
            "SELECT 1 AS found FROM sqlite_schema WHERE type='table' AND name='workboard_publication_approvals'",
          )
          .get(),
      ).toEqual({ found: 1 });
      expect(
        db.prepare("SELECT 1 AS found FROM workboard_schema_migrations WHERE id='schema-5'").get(),
      ).toEqual({ found: 1 });
    } finally {
      await migrated.store.close();
    }
  });
});
