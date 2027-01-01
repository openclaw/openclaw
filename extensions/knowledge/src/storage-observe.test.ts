import { mkdir, writeFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { SqliteIdentityStore } from "./identity-store.js";
import { StorageBase } from "./storage-base.js";
import { createVault, plainAccess, useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();

it("batches observations while retaining rename, deletion and restoration revisions", async () => {
  const { config, root } = await createVault(tempDirs.make("knowledge-observe-"), {
    writesEnabled: false,
  });
  let reads = 0;
  let writerReads = 0;
  let inserts = 0;
  class CountingStore extends SqliteIdentityStore {
    override withDatabase<T>(run: (db: DatabaseSync) => T): T {
      return super.withDatabase((db) => {
        const prepare = db.prepare.bind(db);
        db.prepare = (sql) => {
          const statement = prepare(sql);
          const writer = /^SELECT/i.test(sql) && /\b(?:FROM|JOIN)\s+"?history"?\b/i.test(sql);
          if (/^INSERT INTO "?(?:history|observations)"?\s/i.test(sql)) {
            inserts++;
          }
          if (writer || /^SELECT .* FROM "?observations"? WHERE/i.test(sql)) {
            const count = <Method extends (...args: never[]) => unknown>(method: Method): Method =>
              new Proxy(method, {
                apply(target, receiver, args) {
                  if (writer) {
                    writerReads++;
                    const competitor = new DatabaseSync(config.statePath, { timeout: 0 });
                    try {
                      competitor.exec("BEGIN IMMEDIATE; COMMIT");
                    } finally {
                      competitor.close();
                    }
                  } else {
                    reads++;
                  }
                  return Reflect.apply(target, receiver, args);
                },
              });
            statement.get = count(statement.get.bind(statement));
            statement.all = count(statement.all.bind(statement));
            statement.iterate = count(statement.iterate.bind(statement));
          }
          return statement;
        };
        return run(db);
      });
    }
  }
  const store = new CountingStore(config.statePath),
    storage = new StorageBase(config, store);
  const access = plainAccess();
  await mkdir(path.join(root, "private", "notes"));
  const raw = (id: string) =>
    `---\n${JSON.stringify({
      format: "knowledge-record-v1",
      id,
      revision: 1,
      kind: "page",
      type: "note",
      title: id,
      scope: access.scope,
      recorded_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      lifecycle: "active",
    })}\n---\nSynthetic note.\n`;
  const a = path.join(root, "private", "notes", "record-a.md"),
    b = path.join(root, "private", "notes", "record-b.md"),
    c = path.join(root, "private", "notes", "record-c.md");
  await writeFile(a, raw("record-a"));
  await writeFile(b, raw("record-b"));
  const scan = async () => {
    reads = 0;
    writerReads = 0;
    const result = await storage.run(access, (vault) => vault.scan());
    expect(result.issues).toEqual([]);
    expect(reads).toBe(1);
    expect(writerReads).toBeLessThanOrEqual(1);
    return result.records
      .map(({ id, revision }) => ({ id, revision }))
      .toSorted((left, right) => left.id.localeCompare(right.id));
  };
  expect(await scan()).toEqual([
    { id: "record-a", revision: 1 },
    { id: "record-b", revision: 1 },
  ]);
  expect(inserts).toBe(2);
  await writeFile(a, raw("record-a"));
  expect(await scan()).toEqual([
    { id: "record-a", revision: 1 },
    { id: "record-b", revision: 1 },
  ]);
  expect(writerReads).toBe(1);
  await rename(a, a + "-renamed.md");
  await rm(b);
  await writeFile(c, raw("record-c"));
  expect(await scan()).toEqual([
    { id: "record-a", revision: 2 },
    { id: "record-c", revision: 1 },
  ]);
  await rm(c);
  await writeFile(b, raw("record-b"));
  expect(await scan()).toEqual([
    { id: "record-a", revision: 2 },
    { id: "record-b", revision: 3 },
  ]);
  store.withDatabase((db) => {
    expect(
      db
        .prepare(
          "SELECT id,provenance FROM history WHERE revision=2 OR id='record-c' ORDER BY sequence",
        )
        .all(),
    ).toEqual([
      { id: "record-a", provenance: "external-edit" },
      { id: "record-c", provenance: "observed" },
      { id: "record-b", provenance: "external-unavailable" },
      { id: "record-c", provenance: "external-unavailable" },
    ]);
    expect(
      db
        .prepare("SELECT provenance,revision FROM history WHERE id='record-b' ORDER BY sequence")
        .all(),
    ).toEqual([
      { provenance: "observed", revision: 1 },
      { provenance: "external-unavailable", revision: 2 },
      { provenance: "external-edit", revision: 3 },
    ]);
  });
  await rm(a + "-renamed.md");
  await rm(b);
  expect(await scan()).toEqual([]);
});
