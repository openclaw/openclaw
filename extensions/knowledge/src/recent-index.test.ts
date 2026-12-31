import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
import { renderRecentIndex } from "./memory-index.js";
import { memoryFixture } from "./memory-provider.test-support.js";
import { parseRecord } from "./record-parse.js";
import { KnowledgeStorage } from "./storage.js";
import { parsePolicy } from "./stores-config.js";
import { Stores } from "./stores.js";
import { afterTest, plainAccess, useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();
type Fixture = Awaited<ReturnType<typeof memoryFixture>>;
const RECENT = "Recently saved in your Knowledge vault";
const FULL = "Your Knowledge vault as of";

const addOldSaves = (f: Fixture) => {
  const db = new DatabaseSync(path.join(path.dirname(f.root), "state.sqlite"));
  db.exec(`INSERT OR IGNORE INTO history (sequence, scope, id, provenance, at, path, revision, hash, raw)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000)
    SELECT -i, 'private', 'deleted', 'synthetic', '2026-01-01T00:00:00.000Z', 'notes/deleted.md', 1, '', '' FROM n`);
  db.close();
};
const newChat = async (f: Fixture, at = Date.now()) => {
  addOldSaves(f);
  return openChat(f, at);
};
const openChat = async (f: Fixture, at = Date.now()) =>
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

it("leaves a small store to the scan", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Harbour plan");
  await search(f);
  expect(await openChat(f)).toContain(FULL);
  expect(await newChat(f)).toContain(RECENT);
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

it("leaves out withdrawn, superseded, evidence-less and edited records at once", async () => {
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
  const edits = await newChat(f);
  expect(edits).toContain(FULL);
  expect(edits).toContain("New outside title");
  expect(edits).not.toContain("Edited outside Knowledge");
});

it("remembers a withdrawal made in the page file after the file is restored", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  const saved = await f.current((await f.save("Harbour plan")).id, { view: "raw" });
  await search(f);
  const file = path.join(f.root, "private", saved.path);
  const withdrawn = saved.raw!.replace(/^("?lifecycle"?:\s*"?)active/mu, "$1withdrawn");
  expect(withdrawn).not.toBe(saved.raw);
  await writeFile(file, withdrawn);
  expect(await newChat(f)).not.toContain("Harbour plan");
  await writeFile(file, saved.raw!);
  const index = await newChat(f);
  expect(index).toContain("Healthy page");
  expect(index).not.toContain("Harbour plan");
});

it("skips a chain with changed evidence and recovers it before another search", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  const saved = await claim(f, "The harbour opens in May.");
  await f.service.save_page(
    {
      requestId: randomUUID(),
      type: "project",
      title: "Ferry service",
      body: "Timetable work",
      dependencies: [saved.id],
    },
    f.tool,
  );
  await claim(f, "The ferry leaves at nine.", "Ferry service");
  const { metadata } = await f.current(saved.id, { metadataView: "full" });
  const evidence = path.join(f.root, "private", metadata!.evidence![0]!.path);
  const original = await readFile(evidence);
  await writeFile(evidence, "changed evidence");
  await search(f);
  const index = await newChat(f);
  expect(index).toContain(RECENT);
  expect(index).toContain("Healthy page");
  expect(index).not.toContain("The harbour opens in May.");
  expect(index).not.toContain("Ferry service");
  expect(index).not.toContain("The ferry leaves at nine.");
  await writeFile(evidence, original);
  const restored = await openChat(f);
  expect(restored).toContain(FULL);
  expect(restored).toContain("The harbour opens in May.");
  expect(restored).toContain("Ferry service (1 new claims)");
});

it.each(["original", "different"])(
  "recovers a missing project and its claim under the %s filename before another search",
  async (filename) => {
    const f = await memoryFixture(tempDirs);
    await f.save("Healthy page");
    const project = await f.service.save_page(
      { requestId: randomUUID(), type: "project", title: "Ferry service", body: "Timetable work" },
      f.tool,
    );
    await claim(f, "The ferry leaves at nine.", "Ferry service");
    const page = path.join(f.root, "private", (await f.current(project.id)).path);
    const contents = await readFile(page);
    await rm(page);
    await search(f);
    const missing = await newChat(f);
    expect(missing).toContain("Healthy page");
    expect(missing).not.toContain("Ferry service");
    expect(missing).not.toContain("The ferry leaves at nine.");
    await writeFile(
      filename === "original" ? page : path.join(path.dirname(page), "moved.md"),
      contents,
    );
    const restored = await openChat(f);
    expect(restored).toContain("Ferry service (1 new claims)");
  },
);

it("keeps the short index when a different note reuses a deleted note's path", async () => {
  const f = await memoryFixture(tempDirs);
  const old = await f.current((await f.save("Old note")).id);
  await writeFile(
    path.join(f.root, "private", old.path),
    record({ id: randomUUID(), type: "note", title: "Replacement note" }),
  );
  await search(f);
  const index = await newChat(f);
  expect(index).toContain("Replacement note");
  expect(index).not.toContain("Old note");
  expect(index).toContain(RECENT);
});

it("does not read a very large import again once a search covered it", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Harbour plan");
  await search(f);
  const db = stateDb(f);
  const { changes } = db
    .prepare(
      `UPDATE git_jobs SET batch=json_set(batch, '$.padding', hex(zeroblob(9000000)))
       WHERE sequence=(SELECT max(sequence) FROM git_jobs)`,
    )
    .run();
  expect(changes).toBe(1);
  expect(await newChat(f)).toContain(RECENT);
});

it("lists a page copied outside Knowledge only until the next scan, while lookup rejects it", async () => {
  const f = await memoryFixture(tempDirs);
  const saved = await f.service.save_page(
    { requestId: randomUUID(), type: "project", title: "Harbour plan", body: "Opening work" },
    f.tool,
  );
  await f.save("Healthy page");
  await claim(f, "The harbour opens in May.", "Harbour plan");
  await search(f);
  const page = await f.current(saved.id, { view: "raw" });
  const copy = path.join(f.root, "private", "notes", "copied-page.md");
  await writeFile(copy, page.raw!);
  const before = await newChat(f);
  expect(before).toContain(RECENT);
  expect(before).toContain("project: Harbour plan");
  expect((await f.service.lookup({ query: "Harbour plan" }, f.tool)).outcome).toBe("missing");
  for (const refresh of [async () => {}, () => search(f)]) {
    await refresh();
    const index = await newChat(f);
    expect(index).toContain(FULL);
    expect(index).toContain("Healthy page");
    expect(index).not.toContain("project: Harbour plan");
    expect(index).not.toContain("The harbour opens in May.");
  }
  await rm(copy);
  expect((await f.service.lookup({ query: "Harbour plan" }, f.tool)).outcome).toBe("found");
  expect(await newChat(f)).toContain("project: Harbour plan");
  await search(f);
  const recovered = await newChat(f);
  expect(recovered).toContain(RECENT);
  expect(recovered).toContain("project: Harbour plan");
  expect(recovered).toContain("The harbour opens in May.");
});

it("drops a page once a scan met its copy in the file of another saved page", async () => {
  const f = await memoryFixture(tempDirs);
  const saved = await f.save("Harbour plan");
  await f.save("Healthy page");
  await search(f);
  const reused = await f.current((await f.save("Replaced page")).id, { view: "raw" });
  const page = await f.current(saved.id, { view: "raw" });
  await writeFile(path.join(f.root, "private", reused.path), page.raw!);
  expect((await f.service.lookup({ query: "Harbour plan" }, f.tool)).outcome).toBe("missing");
  const index = await newChat(f);
  expect(index).toContain(FULL);
  expect(index).toContain("Healthy page");
  expect(index).not.toContain("Harbour plan");
  expect(index).not.toContain("Replaced page");
});

it("keeps a sample record out of a private vault", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  await writeFile(
    path.join(f.root, "private", "notes", "sample.md"),
    record({
      id: randomUUID(),
      title: "Sample page",
      type: "note",
      scope: { visibility: "sample" },
    }),
  );
  await search(f);
  const index = await newChat(f);
  expect(index).toContain(RECENT);
  expect(index).toContain("Healthy page");
  expect(index).not.toContain("Sample page");
  expect((await f.service.lookup({ query: "Sample page" }, f.tool)).outcome).toBe("missing");
});

it("drops a large page once a scan met its copy", async () => {
  const f = await memoryFixture(tempDirs);
  const healthy = await f.save("Healthy page");
  const notes = path.join(f.root, "private", "notes");
  const large = record({ id: randomUUID(), title: "Large page", type: "note" }).concat(
    "Synthetic line.\n".repeat(80_000),
  );
  await writeFile(path.join(notes, "large.md"), large);
  await search(f);
  expect(await newChat(f)).toContain("Large page");
  await writeFile(path.join(notes, "large-copy.md"), large);
  await f.current(healthy.id);
  const index = await newChat(f);
  expect(index).toContain("Healthy page");
  expect(index).not.toContain("Large page");
  await search(f);
  await rm(path.join(notes, "large-copy.md"));
  await search(f);
  const recovered = await newChat(f);
  expect(recovered).toContain(RECENT);
  expect(recovered).toContain("Large page");
});

it("drops a claim once a scan met another kind of record in place of its page", async () => {
  const f = await memoryFixture(tempDirs);
  const healthy = await f.save("Healthy page");
  const saved = await f.service.save_page(
    { requestId: randomUUID(), type: "project", title: "Ferry service", body: "Timetable work" },
    f.tool,
  );
  await claim(f, "The ferry leaves at nine.", "Ferry service");
  const other = await claim(f, "The pier closes in winter.");
  await search(f);
  expect(await newChat(f)).toContain("The ferry leaves at nine.");
  const page = await f.current(saved.id, { view: "raw" });
  await writeFile(
    path.join(f.root, "private", page.path),
    other.raw!.replaceAll(other.id, page.id),
  );
  await f.current(healthy.id);
  const index = await newChat(f);
  expect(index).toContain("Healthy page");
  expect(index).not.toContain("The ferry leaves at nine.");
});

it("lists a claim that became valid after the last search", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  const saved = await claim(f, "The harbour opens in May.");
  const validFrom = Date.now() + 2_000;
  await writeFile(
    path.join(f.root, "private", saved.path),
    saved.raw!.replace(
      /^("?)revision\1:/mu,
      `$1valid_from$1: "${new Date(validFrom).toISOString()}"\n$&`,
    ),
  );
  await search(f);
  await setTimeout(Math.max(0, validFrom - Date.now()) + 5);
  expect(await newChat(f)).toContain("The harbour opens in May.");
});

it("leaves out a claim whose source page is gone", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  const source = await f.current((await f.save("Meeting notes")).id, { view: "raw" });
  const sourced = await claim(f, "The harbour opens in May.");
  await writeFile(
    path.join(f.root, "private", sourced.path),
    sourced.raw!.replace(/^("?)revision\1:/mu, `$1source_page$1: "${source.id}"\n$&`),
  );
  await search(f);
  expect((await f.current(sourced.id, { metadataView: "full" })).metadata!.source_page).toBe(
    source.id,
  );
  expect(await newChat(f)).toContain("The harbour opens in May.");
  await rm(path.join(f.root, "private", source.path));
  const index = await newChat(f);
  expect(index).toContain(FULL);
  expect(index).toContain("Healthy page");
  expect(index).not.toContain("The harbour opens in May.");
});

it("lists a page whose type an outside ontology edit removed only until the next scan, while lookup rejects it", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  const scope = path.join(f.root, "private");
  await mkdir(path.join(scope, "ontologies"));
  const ontology = (name: string, parent: string, definitions: object[]) =>
    JSON.stringify({
      format: "knowledge-ontology-v1",
      name,
      version: "1.0.0",
      description: "Synthetic ontology",
      extends: parent,
      definitions,
    });
  const researcher = {
    name: "researcher",
    label: "Researcher",
    description: "Synthetic type",
    kind: "page",
    primitive: "entity",
    directory: "researchers/",
    fields: [],
  };
  const parent = path.join(scope, "ontologies", "research.yaml");
  await writeFile(path.join(scope, "ontology.yaml"), ontology("active", "research", []));
  await writeFile(parent, ontology("research", "knowledge-default", [researcher]));
  await f.service.save_page(
    { requestId: randomUUID(), type: "researcher", title: "Alex Rivera", body: "Synthetic" },
    f.tool,
  );
  await search(f);
  await writeFile(parent, ontology("research", "knowledge-default", []));
  const before = await newChat(f);
  expect(before).toContain(RECENT);
  expect(before).toContain("researcher: Alex Rivera");
  expect((await f.service.lookup({ query: "Alex Rivera" }, f.tool)).outcome).toBe("missing");
  for (const refresh of [async () => {}, () => search(f)]) {
    await refresh();
    const index = await newChat(f);
    expect(index).toContain("Healthy page");
    expect(index).not.toContain("Alex Rivera");
  }
});

it("lists a page added outside Knowledge after the next scan, without a scan after the next search", async () => {
  const f = await memoryFixture(tempDirs);
  const healthy = await f.save("Healthy page");
  await search(f);
  await writeFile(
    path.join(f.root, "private", "notes", "outside.md"),
    record({ id: randomUUID(), title: "Outside page", type: "note" }),
  );
  await f.current(healthy.id);
  const scanned = await newChat(f);
  expect(scanned).toContain(FULL);
  expect(scanned).toContain("Outside page");
  await search(f);
  const index = await newChat(f);
  expect(index).toContain(RECENT);
  expect(index).toContain("Outside page");
});

it("keeps every claim and speaker before it finishes long titles", () => {
  const entry = (kind: "page" | "claim", n: number) =>
    parseRecord(
      `${kind}-${n}.md`,
      record({
        id: `synthetic_${kind}_${n}`,
        kind,
        title: `${kind} ${n} `.padEnd(kind === "page" ? 60 : 200, "x"),
        ...(kind === "page" ? { type: "note" } : { claim_kind: "fact", attribution: "Owner" }),
      }),
      { visibility: "private" },
      () => "",
    )!;
  const numbers = Array.from({ length: 12 }, (_, n) => n);
  const index = renderRecentIndex(
    numbers.map((n) => entry("page", n)),
    numbers.map((n) => entry("claim", n)),
    Date.now(),
  );
  expect(index.length).toBeLessThanOrEqual(4_000);
  expect(index).toContain("Take care applying another person's memory to the current user.");
  for (const n of numbers) {
    expect(index).toContain(`- note: page ${n} `);
    expect(index).toContain(`[Attribution: Owner] - fact: claim ${n} `);
  }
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
      },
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
  expect(index).toContain(FULL);
  expect(index).toContain("- person: Alex Rivera");
});

it("skips a never-observed identity candidate but recovers the person after a missing candidate returns", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  const origin = await claim(f, "A possible name match.");
  const { metadata } = await f.current(origin.id, { metadataView: "full" });
  const dir = path.join(f.root, "private", "notes");
  const candidate = randomUUID();
  const candidatePath = path.join(dir, "candidate.md");
  await writeFile(
    candidatePath,
    record({ id: candidate, title: "Unverified name", type: "unknown_type" }),
  );
  await writeFile(
    path.join(dir, "person.md"),
    record({
      id: randomUUID(),
      title: "Harbour contact",
      type: "person",
      identity: {
        status: "partial",
        context: "Source name only",
        candidates: [{ id: candidate, basis: "Name match", evidence: metadata!.evidence }],
      },
    }),
  );
  await search(f);
  const index = await newChat(f);
  expect(index).toContain("Healthy page");
  expect(index).toContain(RECENT);
  expect(index).not.toContain("Harbour contact");
  expect(index).not.toContain("Unverified name");
  await rm(candidatePath);
  await search(f);
  expect(await openChat(f)).not.toContain("Harbour contact");
  await writeFile(candidatePath, record({ id: candidate, title: "Verified name", type: "person" }));
  const restored = await openChat(f);
  expect(restored).toContain("Harbour contact");
  expect(restored).toContain("Healthy page");
  expect(restored).toContain(FULL);
});

it.each(["recent", "older", "dependent", "none"])(
  "keeps a later title out of a rebuilt chat when the old revision needs a deleted page (other note: %s)",
  async (otherNote) => {
    const f = await memoryFixture(tempDirs);
    const healthyId = randomUUID();
    const project = await f.service.save_page(
      { requestId: randomUUID(), type: "project", title: "Ferry service", body: "Timetable work" },
      f.tool,
    );
    const page = path.join(f.root, "private", (await f.current(project.id)).path);
    const note = path.join(f.root, "private", "notes", "schedule.md");
    await mkdir(path.dirname(note), { recursive: true });
    const metadata = { id: randomUUID(), type: "note" };
    await writeFile(
      note,
      record({ ...metadata, title: "Old schedule", dependencies: [project.id] }),
    );
    if (otherNote !== "none") {
      await writeFile(
        path.join(path.dirname(note), "healthy.md"),
        record({
          id: healthyId,
          type: "note",
          title: "Healthy page",
          dependencies: otherNote === "dependent" ? [metadata.id] : undefined,
        }),
      );
    }
    await search(f);
    const cutoff = Date.now();
    expect(await newChat(f, cutoff)).toContain("Old schedule");

    await writeFile(note, record({ ...metadata, title: "New schedule", revision: 2 }));
    await rm(page);
    await search(f);
    if (otherNote === "older" || otherNote === "dependent") {
      stateDb(f).prepare("UPDATE history SET sequence=-10001 WHERE id=?").run(healthyId);
    }
    const rebuilt = await openChat(f, cutoff);
    expect(rebuilt).not.toContain("New schedule");
    expect(rebuilt).not.toContain("Old schedule");
    if (otherNote !== "none") {
      expect(rebuilt).toContain(otherNote === "recent" ? RECENT : FULL);
      expect(rebuilt).toContain("Healthy page");
    } else {
      expect(rebuilt).toBe("");
    }
    expect(await openChat(f)).toContain("New schedule");
  },
);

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

it("lists only claims recorded in the last 14 days, whatever number of old ones is imported", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Recent page");
  const text = "The ferry leaves at nine.";
  const { id, raw } = await claim(f, text);
  const day = 86_400_000;
  const copy = (name: string, title: string, age: number, copyId: string = randomUUID()) =>
    writeFile(
      path.join(f.root, "private", "claims", `${name}.md`),
      raw!
        .replaceAll(id, copyId)
        .replaceAll(text, title)
        .replace(
          /^(\s*"?recorded_at"?:\s*)"?[^",\n]+"?/mu,
          `$1"${new Date(Date.now() - age * day).toISOString()}"`,
        ),
    );
  await copy("inside", "Recorded thirteen days ago", 13);
  for (let n = 0; n < 200; n++) {
    await copy(`old-${n}`, `Imported old claim ${n}`, 365);
  }
  await search(f);
  const index = await newChat(f);
  expect(index).toContain(RECENT);
  expect(index).toContain("- note: Recent page");
  expect(index).toContain(`- fact: ${text}`);
  expect(index).toContain("- fact: Recorded thirteen days ago");
  expect(index).not.toContain("Imported old claim");

  const corrected = randomUUID();
  await copy("corrected", "Recorded a year ago", 365, corrected);
  await search(f);
  const at = Date.now();
  await setTimeout(5);
  await copy("corrected", "Recorded yesterday", 1, corrected);
  await search(f);
  const open = await newChat(f, at);
  expect(open).toContain(RECENT);
  expect(open).toContain(`- fact: ${text}`);
  expect(open).not.toContain("Recorded a year ago");
  expect(await newChat(f)).toContain("- fact: Recorded yesterday");

  for (let n = 200; n < 1_200; n++) {
    await copy(`old-${n}`, `Imported old claim ${n}`, 365);
  }
  await search(f);
  await f.save("Page after the import");
  const scanned = await newChat(f);
  expect(scanned).toContain(FULL);
  expect(scanned).toContain(`- fact: ${text}`);
});

it("lists a saved page before the pages that newer claims link to", async () => {
  const f = await memoryFixture(tempDirs);
  const names = Array.from({ length: 13 }, (_, n) => `Harbour project ${n}`);
  for (const title of names) {
    await f.service.save_page(
      { requestId: randomUUID(), type: "project", title, body: "Synthetic" },
      f.tool,
    );
  }
  await f.save("Newest page");
  for (const title of names.slice(1)) {
    await claim(f, `A decision about ${title}.`, title);
  }
  await search(f);
  const index = await newChat(f);
  expect(index).toContain(RECENT);
  expect(index).toContain("- note: Newest page");
  expect(index).toContain("- project: Harbour project 12");
});

it("keeps a recent page when many newer claims follow it", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Healthy page");
  const text = "The ferry leaves at nine.";
  const { id, raw } = await claim(f, text);
  for (let n = 0; n < 200; n++) {
    await writeFile(
      path.join(f.root, "private", "claims", `newer-${n}.md`),
      raw!.replaceAll(id, randomUUID()).replaceAll(text, `Newer claim ${n}`),
    );
  }
  await search(f);
  const index = await newChat(f);
  expect(index).toContain(RECENT);
  expect(index).toContain("- note: Healthy page");
  expect(index).toContain("- fact: Newer claim");
});

it("keeps a recent claim when many newer pages follow it", async () => {
  const f = await memoryFixture(tempDirs);
  await claim(f, "The ferry leaves at nine.");
  const future = (title: string, at: string) =>
    writeFile(
      path.join(f.root, "private", "notes", "dated.md"),
      record({ id: "synthetic_dated", title, type: "note", recorded_at: at, updated_at: at }),
    );
  await f.save("Healthy page");
  await future("Dated tomorrow", new Date(Date.now() + 86_400_000).toISOString());
  await search(f);
  const at = Date.now();
  await setTimeout(5);
  await future("Dated in January", "2026-01-01T00:00:00Z");
  await search(f);
  const open = await newChat(f, at);
  expect(open).toContain("- note: Healthy page");
  expect(open).not.toContain("Dated");

  for (let n = 0; n < 200; n++) {
    await writeFile(
      path.join(f.root, "private", "notes", `newer-${n}.md`),
      record({ id: `synthetic_newer_${n}`, title: `Newer page ${n}`, type: "note" }),
    );
  }
  await search(f);
  const index = await newChat(f);
  expect(index).toContain(RECENT);
  expect(index).toContain("- note: Newer page");
  expect(index).toContain("- fact: The ferry leaves at nine.");
});

it("keeps later saves out of an open chat after the clock steps back", async () => {
  const f = await memoryFixture(tempDirs);
  for (const title of ["First page", "Second page", "Third page", "Fourth page"]) {
    await f.save(title);
  }
  await search(f);
  const db = stateDb(f);
  const rows = db.prepare("SELECT sequence FROM history WHERE sequence>0 ORDER BY sequence").all();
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
