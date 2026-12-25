import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
import { memoryFixture } from "./memory-provider.test-support.js";
import { KnowledgeStorage } from "./storage.js";
import { parsePolicy } from "./stores-config.js";
import { Stores } from "./stores.js";
import { afterTest, plainAccess, useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();
type Fixture = Awaited<ReturnType<typeof memoryFixture>>;
const RECENT = "Recently saved in your Knowledge vault";
const FULL = "Your Knowledge vault as of";

const newChat = async (f: Fixture, at = Date.now()) =>
  (
    await f.hooks.before_prompt_build(
      { prompt: "hi", messages: [{ role: "user", timestamp: at }] },
      {
        agentId: "main",
        sessionKey: f.context.authority.sessionKey,
        sessionId: randomUUID(),
        sandboxed: false,
        memoryAudience: f.context.authority.audience,
        assertMemoryAudienceCurrent: f.context.assertCurrent,
      },
    )
  )?.appendSystemContext ?? "";
const search = async (f: Fixture) => (await f.open()).provider.search({ query: "anything" });
const claim = async (f: Fixture, text: string, about?: string) => {
  f.tool.tool.resolveUserMessageExcerpt = (quote: string) => (quote === text ? quote : undefined);
  const saved = await f.service.remember(
    { attribution: "Owner", excerpt: text, items: [{ kind: "fact", text, about }] },
    f.tool,
  );
  return f.current(saved.items[0]!.id, { view: "raw", includeEvidence: true });
};
const record = (metadata: Record<string, unknown>) =>
  `---\n${JSON.stringify({
    format: "knowledge-record-v1",
    kind: "page",
    revision: 1,
    scope: { visibility: "private" },
    lifecycle: "active",
    recorded_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...metadata,
  })}\n---\n\nSynthetic body.\n`;
const stateDb = (f: Fixture) => {
  const db = new DatabaseSync(path.join(path.dirname(f.root), "state.sqlite"));
  afterTest(() => db.close());
  return db;
};
const storage = async (f: Fixture, hook?: ConstructorParameters<typeof KnowledgeStorage>[2]) =>
  new KnowledgeStorage(
    {
      root: f.root,
      statePath: path.join(path.dirname(f.root), "state.sqlite"),
      vaultId: f.vaultId,
      publicationId: JSON.parse(await readFile(path.join(f.root, "vault.json"), "utf8"))
        .publicationId,
      writesEnabled: true,
    },
    undefined,
    hook,
  );

it("lists the newest records without a scan, including saves made after the last search", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Harbour plan");
  await search(f);
  await f.save("Saved after the search");
  await claim(f, "The ferry leaves at nine.");
  const index = await newChat(f);
  expect(index).toContain(RECENT);
  for (const line of [
    "- note: Harbour plan",
    "- note: Saved after the search",
    "- fact: The ferry leaves at nine.",
  ]) {
    expect(index).toContain(line);
  }
});

it("scans a store that was saved to but never searched, also after a restart", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Harbour plan");
  const index = await newChat(f);
  expect(index).toContain(FULL);
  expect(index).toContain("- note: Harbour plan");
  const restarted = new Stores(f.api, parsePolicy(f.api.pluginConfig), () => {});
  afterTest(() => restarted.stop());
  const opened = await restarted.open(() => ({ ...plainAccess(), sessionPrivate: true }), {
    provision: false,
  });
  if (opened.kind !== "ready") {
    throw new Error(opened.message);
  }
  const { text } = await restarted.recallRead(f.vaultId, "memoryIndex", opened.access, {
    asOf: Date.now(),
  });
  expect(text).toContain("- note: Harbour plan");
});

it("leaves out withdrawn, superseded and evidence-less records and rereads edited files", async () => {
  const f = await memoryFixture(tempDirs);
  const page = await f.save("Harbour plan");
  const edited = await f.save("Edited outside Knowledge");
  await f.service.save_page(
    { requestId: randomUUID(), type: "project", title: "Ferry service", body: "Timetable work" },
    f.tool,
  );
  const old = await claim(f, "The ferry leaves at nine.", "Ferry service");
  const replacement = await claim(f, "The ferry leaves at ten.", "Ferry service");
  const unsupported = await claim(f, "The pier closes in winter.");
  await search(f);
  const target = ({ id, revision, hash }: typeof old) => ({
    id,
    expectedRevision: revision,
    expectedHash: hash,
  });
  await f.service.supersede(
    {
      requestId: randomUUID(),
      reason: "The timetable changed.",
      by: target(replacement),
      superseded: [target(old)],
    },
    f.tool,
  );
  await f.service.withdraw(
    { ...f.fence(await f.current(page.id)), reason: "No longer current" },
    f.tool,
  );
  const { metadata } = await f.current(unsupported.id, { metadataView: "full" });
  await writeFile(path.join(f.root, "private", metadata!.evidence![0]!.path), "changed evidence");
  const index = await newChat(f);
  expect(index).toContain(RECENT);
  expect(index).toContain("Edited outside Knowledge");
  expect(index).toContain("The ferry leaves at ten.");
  for (const gone of ["Harbour plan", "The ferry leaves at nine.", "The pier closes in winter."]) {
    expect(index).not.toContain(gone);
  }
  const outside = await f.current(edited.id, { view: "raw" });
  await writeFile(
    path.join(f.root, "private", outside.path),
    outside.raw!.replace("Edited outside Knowledge", "New outside title"),
  );
  const reread = await newChat(f);
  expect(reread).toContain(FULL);
  expect(reread).toContain("New outside title");
});

it("leaves out a page copied outside Knowledge, with its claims, whoever reads first", async () => {
  const f = await memoryFixture(tempDirs);
  const saved = await f.service.save_page(
    { requestId: randomUUID(), type: "project", title: "Harbour plan", body: "Opening work" },
    f.tool,
  );
  const healthy = await f.save("Healthy page");
  await claim(f, "The harbour opens in May.", "Harbour plan");
  await search(f);
  expect(await newChat(f)).toContain("project: Harbour plan");
  const page = await f.current(saved.id, { view: "raw" });
  const copy = path.join(f.root, "private", "notes", "copied-page.md");
  await setTimeout(20);
  await writeFile(copy, page.raw!);
  for (const readFirst of [async () => {}, () => f.current(healthy.id), () => search(f)]) {
    await readFirst();
    const index = await newChat(f);
    expect(index).toContain("Healthy page");
    expect(index).not.toContain("project: Harbour plan");
    expect(index).not.toContain("The harbour opens in May.");
  }
  await rm(copy);
  await search(f);
  const recovered = await newChat(f);
  expect(recovered).toContain(RECENT);
  expect(recovered).toContain("project: Harbour plan");
  expect(recovered).toContain("The harbour opens in May.");
});

it("sees files added to a nested or empty folder and an edited ontology", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  const notes = path.join(f.root, "private", "notes");
  await mkdir(path.join(notes, "nested"), { recursive: true });
  await mkdir(path.join(f.root, "private", "empty"));
  await writeFile(
    path.join(notes, "nested", "first.md"),
    record({ id: randomUUID(), title: "First nested page", type: "note" }),
  );
  for (const added of ["notes/nested/second.md", "empty/third.md"]) {
    await search(f);
    expect(await newChat(f)).toContain(RECENT);
    await setTimeout(20);
    await writeFile(
      path.join(f.root, "private", added),
      record({ id: randomUUID(), title: `Page in ${added}`, type: "note" }),
    );
    const index = await newChat(f);
    expect(index).toContain(FULL);
    expect(index).toContain(`Page in ${added}`);
  }
  await search(f);
  await writeFile(path.join(f.root, "private", "ontology.yaml"), "not an ontology");
  expect(await newChat(f)).toBe("");
});

it("omits a waiting edit's store once anything else changed, as ordinary reads do", async () => {
  const f = await memoryFixture(tempDirs);
  const saved = await f.save("Harbour plan");
  const other = await f.save("Healthy page");
  await search(f);
  const page = await f.current(saved.id, { view: "raw" });
  const unrelated = await f.current(other.id, { view: "raw" });
  const interrupted = await storage(f, (stage) => {
    if (stage === "after-accept") {
      throw new Error("interrupted");
    }
  });
  await expect(
    interrupted.save(
      {
        requestId: randomUUID(),
        id: page.id,
        expectedRevision: page.revision,
        expectedHash: page.hash,
        type: "note",
        title: "Harbour plan",
        body: "Revised after review.",
      } as never,
      plainAccess(),
      "agent",
    ),
  ).rejects.toThrow("interrupted");
  const waiting = await newChat(f);
  expect(waiting).toContain(FULL);
  expect(waiting).toContain("Harbour plan");
  expect(waiting).toContain("Healthy page");
  await writeFile(
    path.join(f.root, "private", unrelated.path),
    unrelated.raw!.replace("durable", "changed"),
  );
  await expect(search(f)).rejects.toThrow("Knowledge publication");
  expect(await newChat(f)).toBe("");
});

it("omits the index when the vault does not match its checkpoint", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Harbour plan");
  await search(f);
  const file = path.join(f.root, "vault.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...manifest, generation: manifest.generation + 1 }));
  expect(await newChat(f)).toBe("");
});

it("publishes a save and still lists it while the search table is broken", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Harbour plan");
  await search(f);
  const db = stateDb(f);
  const { name } = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'keyword_rows_v2_%'")
    .get()!;
  db.exec(`ALTER TABLE ${String(name)} RENAME COLUMN hash TO broken`);
  await f.save("Saved meanwhile");
  expect(db.prepare("SELECT 1 FROM mutations WHERE state!='published'").get()).toBeUndefined();
  const index = await newChat(f);
  expect(index).toContain(FULL);
  expect(index).toContain("Harbour plan");
  expect(index).toContain("Saved meanwhile");
});

it("takes a page's type from its folder when the page names none", async () => {
  const f = await memoryFixture(tempDirs);
  const id = randomUUID();
  await mkdir(path.join(f.root, "private", "people"), { recursive: true });
  await writeFile(
    path.join(f.root, "private", "people", "alex-rivera.md"),
    record({ id, title: "Alex Rivera" }),
  );
  await search(f);
  const index = await newChat(f);
  expect(index).toContain(RECENT);
  expect(index).toContain("- person: Alex Rivera");
});

it("never prints an older revision that is itself excluded", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  const dir = path.join(f.root, "private", "notes");
  const cases = [
    { id: "synthetic_fixture", type: "note", record_class: "fixture" },
    { id: "synthetic_source", type: "source" },
  ];
  for (const { id, ...metadata } of cases) {
    await writeFile(
      path.join(dir, `${id}.md`),
      record({ id, title: `Excluded ${id}`, ...metadata }),
    );
  }
  await search(f);
  const at = Date.now();
  await setTimeout(5);
  for (const { id } of cases) {
    await writeFile(
      path.join(dir, `${id}.md`),
      record({ id, title: `Allowed ${id}`, type: "note", revision: 2 }),
    );
  }
  await search(f);
  const open = await newChat(f, at);
  expect(open).toContain("Healthy page");
  expect(open).not.toContain("Excluded");
  expect(open).not.toContain("Allowed");
  expect(await newChat(f)).toContain("Allowed synthetic_fixture");
});

it("lists claims by record kind, whatever their first revision or folder", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  const text = "The ferry leaves at nine.";
  f.tool.tool.resolveUserMessageExcerpt = (quote: string) => (quote === text ? quote : undefined);
  const saved = await f.service.remember(
    { attribution: "Owner", excerpt: text, items: [{ kind: "fact", text }] },
    f.tool,
  );
  const original = await f.current(saved.items[0]!.id, { view: "raw" });
  const imported = (id: string, title: string, revision: number) =>
    original
      .raw!.replaceAll(original.id, id)
      .replaceAll(text, title)
      .replace(/^(\s*"?revision"?:\s*)1\b/mu, `$1${revision}`);
  await writeFile(
    path.join(f.root, "private", "claims", "imported.md"),
    imported(randomUUID(), "Imported at revision three", 3),
  );
  await writeFile(
    path.join(f.root, "private", "notes", "filed-elsewhere.md"),
    imported(randomUUID(), "Filed outside the claims folder", 1),
  );
  await search(f);
  const index = await newChat(f);
  expect(index).toContain("fact: Imported at revision three");
  expect(index).toContain("fact: Filed outside the claims folder");
});

it("keeps later saves out of an open chat after the clock steps back", async () => {
  const f = await memoryFixture(tempDirs);
  for (const title of ["First page", "Second page", "Third page", "Fourth page"]) {
    await f.save(title);
  }
  await search(f);
  const db = stateDb(f);
  const rows = db.prepare("SELECT sequence FROM history ORDER BY sequence").all();
  const move = db.prepare("UPDATE history SET at=? WHERE sequence=?");
  const cutoff = Date.now();
  const stamp = async (offsets: number[]) => {
    offsets.forEach((offset, index) =>
      move.run(new Date(cutoff + offset * 60_000).toISOString(), rows[index]!.sequence!),
    );
    return [...(await newChat(f, cutoff)).matchAll(/^- note: (.*)$/gmu)].map(([, title]) => title);
  };
  expect(rows).toHaveLength(4);
  expect(await stamp([-4, -3, -2, -1])).toEqual([
    "Fourth page",
    "Third page",
    "Second page",
    "First page",
  ]);
  expect(await stamp([-4, -3, 1, 2])).toEqual(["Second page", "First page"]);
  expect(await stamp([-4, -3, 1, -1])).toEqual(["Second page", "First page"]);
  expect(await stamp([-4, 1, -2, -1])).toEqual(["First page"]);
});
