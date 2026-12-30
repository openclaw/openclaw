import { expect, it } from "vitest";
import {
  createPublication,
  publicationReplacement,
  publicationState,
} from "./manager-publication-fixture.test-support.js";
import {
  readMemoryDatabaseFacts,
  readMemoryRetrievalIndexState,
} from "./manager-retrieval-read.js";

function replacement(model: string, hash: string) {
  const input = publicationReplacement(hash);
  input.state = { ...input.state, fts: { enabled: false, available: false } };
  for (const source of input.sources) {
    source.header.model = model;
  }
  return input;
}
const readerFor = (writer: ReturnType<typeof createPublication>) =>
  createPublication({ filename: writer.filename, initialize: false });
const publish = (writer: ReturnType<typeof createPublication>, model: string, hash: string) =>
  writer.expectResult({ type: "source.replace.group", input: replacement(model, hash) });

it("refreshes cached facts once per published revision and matches fresh readers", () => {
  using writer = createPublication();
  using reader = readerFor(writer);
  const visits = { model: 0, hash: 0 };
  for (const name of ["model", "hash"] as const) {
    reader.db.function(`visit_${name}`, (value) => {
      visits[name] += 1;
      return value;
    });
  }
  reader.db.exec(`
    CREATE TEMP VIEW memory_index_chunks AS
      SELECT visit_model(model) AS model, source FROM main.memory_index_chunks;
    CREATE TEMP VIEW memory_index_sources AS
      SELECT source, visit_hash(hash) AS hash FROM main.memory_index_sources;
  `);
  const facts = () => reader.backend.execute({ type: "index.facts", input: undefined });
  const check = (expected: object) => {
    const actual = facts();
    expect(actual).toMatchObject(expected);
    using fresh = readerFor(writer);
    expect(actual).toEqual(readMemoryDatabaseFacts(fresh.db));
    const scanned = { ...visits };
    expect(facts()).toEqual(actual);
    expect(visits).toEqual(scanned);
  };
  check({ hasIndexedChunks: false, hasSemanticChunks: false, invalidatedSources: [] });
  publish(writer, "fts-only", "initial");
  check({ revision: 1, hasIndexedChunks: true, hasSemanticChunks: false, invalidatedSources: [] });
  expect(visits).toEqual({ model: 4, hash: 2 });
  writer.expectResult({
    type: "index.writeMetadata",
    input: { provider: "none", model: "fts-only", chunkTokens: 400, chunkOverlap: 80 },
  });
  check({ meta: { provider: "none" } });
  expect(visits).toEqual({ model: 4, hash: 2 });
  for (const [model, hash, expected] of [
    ["fts-only", "", { invalidatedSources: ["memory"], hasSemanticChunks: false }],
    ["fts-only", "restored", { invalidatedSources: [], hasSemanticChunks: false }],
    ["semantic-model", "semantic", { invalidatedSources: [], hasSemanticChunks: true }],
    ["fts-only", "provider-switch", { invalidatedSources: [], hasSemanticChunks: false }],
  ] as const) {
    publish(writer, model, hash);
    check({ ...expected, hasIndexedChunks: true });
  }
  expect(visits).toEqual({ model: 17, hash: 9 });
  const remove = () =>
    writer.backend.execute({
      type: "source.delete",
      input: {
        path: "memory/first.md",
        source: "memory",
        expectedHash: undefined,
        state: { ...publicationState, fts: { enabled: false, available: false } },
      },
    });
  writer.db.exec("DELETE FROM memory_index_sources WHERE path = 'memory/first.md'");
  const { revision } = readMemoryDatabaseFacts(writer.db);
  expect(remove()).toMatchObject({ ok: true, value: true, facts: { revision: revision + 1 } });
  check({ revision: revision + 1, hasIndexedChunks: true });
  const settled = { ...visits };
  const unchanged = remove();
  facts();
  expect(visits).toEqual(settled);
  expect(unchanged).toMatchObject({ ok: true, value: false, facts: { revision: revision + 1 } });
});

it("does not reuse transactional facts after a refused inline publication reuses its revision", () => {
  using fixture = createPublication();
  const { db, admission } = fixture;
  publish(fixture, "fts-only", "initial");
  db.exec("BEGIN IMMEDIATE; UPDATE memory_index_sources SET hash = ''");
  try {
    expect(readMemoryDatabaseFacts(db)).toMatchObject({
      revision: 1,
      invalidatedSources: ["memory"],
    });
  } finally {
    db.exec("ROLLBACK");
  }
  admission.denied = true;
  const refused = replacement("semantic-model", "");
  fixture.expectResult(
    {
      type: "source.replace.inline",
      input: { ...refused.sources[0]!, state: refused.state },
    },
    { ok: false, committed: false },
  );
  admission.denied = false;
  publish(fixture, "fts-only", "committed");
  expect(readMemoryDatabaseFacts(db)).toMatchObject({
    revision: 2,
    hasSemanticChunks: false,
    invalidatedSources: [],
  });
  using fresh = readerFor(fixture);
  expect(readMemoryDatabaseFacts(db)).toEqual(readMemoryDatabaseFacts(fresh.db));
});

it("counts chats as indexed only when chat chunks exist", () => {
  using writer = createPublication();
  publish(writer, "fts-only", "initial");
  const chatsIndexed = () => {
    using reader = readerFor(writer);
    return [
      readMemoryDatabaseFacts(reader.db).hasIndexedSessions,
      readMemoryRetrievalIndexState(reader.db).hasIndexedSessions,
    ];
  };
  expect(chatsIndexed()).toEqual([false, false]);
  writer.db.exec(`
    INSERT INTO memory_index_sources (path, source, hash, mtime, size)
      VALUES ('sessions/main/hidden.jsonl', 'sessions', 'hidden', 1, 1);
  `);
  expect(chatsIndexed()).toEqual([false, false]);
  writer.db.exec(`
    INSERT INTO memory_index_chunks (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
      SELECT 'chat-1', 'sessions/main/hidden.jsonl', 'sessions', start_line, end_line, hash, model, text, embedding, updated_at
      FROM memory_index_chunks LIMIT 1;
  `);
  expect(chatsIndexed()).toEqual([true, true]);
});
