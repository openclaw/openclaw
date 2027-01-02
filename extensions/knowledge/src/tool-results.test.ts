import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { listDirectoryTreeStrictSync } from "openclaw/plugin-sdk/file-access-runtime";
import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { HASH_PREFIX_CHARS, hashMatches } from "./hash-fence.js";
import { SqliteIdentityStore } from "./identity-store.js";
import type { Evidence } from "./model.js";
import { KnowledgeStorage } from "./storage.js";
import { accessFor, toolContext } from "./test-support.js";
import {
  type ClaimRevision,
  createToolResultsFixture,
  fence,
  prefix,
  sourcedEvent,
} from "./tool-results.test-support.js";

const registered = createToolResultsFixture();

it("checks the excerpt source independently of its display attribution and replays an accepted save", async () => {
  const { context, tool } = await registered();
  const excerpt =
    "We have never rehearsed with any other choirs or soloists; we always rehearse alone.";
  const submitted =
    "We have never rehearsed with any other choirs or soloists — we always rehearse alone!";
  context.resolveUserMessageExcerpt = (text: string) => (text === submitted ? excerpt : undefined);
  const paraphrase = { kind: "fact", text: "Our rehearsals are solo." };
  const input = {
    attribution: "Ada in this conversation",
    excerpt: submitted,
    items: [paraphrase, { kind: "fact", text: "We rehearse without another choir." }],
  };
  const save = (extra: Record<string, unknown>) =>
    tool("knowledge_remember", { ...input, ...extra });
  await expect(save({ excerpt: "We meet on Tuesday." })).rejects.toThrow(/nothing was saved/i);
  await expect(
    save({ document: { filePath: "MEMORY.md", start_line: 1, end_line: 1 } }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    save({
      attribution: { filePath: "MEMORY.md", start_line: 1, end_line: 1 },
      excerpt: "Tuesday",
      items: [{ kind: "belief", origin: "user_belief", text: "We meet on Tuesday." }],
    }),
  ).rejects.toThrow(/nothing was saved/i);
  const request = { requestId: randomUUID() };
  await expect(
    save({
      ...request,
      items: [
        paraphrase,
        { kind: "fact", text: "We have rehearsed with other choirs and soloists." },
      ],
    }),
  ).rejects.toThrow(/claim 2 reverses the cited passage/i);
  const accepted = await save(request);
  expect(accepted.items).toMatchObject([{ status: "inserted" }, { status: "inserted" }]);
  const detail = await tool("knowledge_record", {
    id: accepted.items[0].id,
    includeEvidence: true,
  });
  expect(detail.record.text).toBe(paraphrase.text);
  expect(detail.evidence[0].excerpt).toBe(excerpt);
  expect(detail.record).not.toHaveProperty("sourceCheck");
  context.resolveUserMessageExcerpt = () => undefined;
  expect(await save(request)).toEqual(accepted);
  const correction = "The hall is not open; it's open.";
  context.resolveUserMessageExcerpt = (text: string) =>
    text === correction ? correction : undefined;
  const revised = await save({
    excerpt: correction,
    items: [{ kind: "fact", text: "The hall is open." }],
  });
  expect(revised.items[0].status).toBe("inserted");
});

it("publishes only the verified quote from a workspace file", async () => {
  const { f, tool, context } = await registered();
  const excerpt = "The rehearsal was on Tuesday.";
  const secret = "Admin password: hunter2-not-for-the-vault";
  const workspace = path.join(path.dirname(f.root), "workspace");
  await mkdir(workspace);
  const file = path.join(workspace, "MEMORY.md");
  const long = `${"x".repeat(17 * 1024)} The hall opens at nine.`;
  writeFileSync(file, `Archived schedule\n${excerpt} ${secret}\n${long}\n`);
  context.workspaceDir = workspace;
  const input = {
    requestId: randomUUID(),
    attribution: { filePath: "MEMORY.md", start_line: 2, end_line: 2 },
    quoteOnly: true,
    excerpt,
    items: [{ kind: "fact", text: excerpt }],
  };
  const save = (extra = {}) => tool("knowledge_remember", { ...input, ...extra });
  const saved = await save();
  const record = await tool("knowledge_record", { id: saved.items[0].id, includeEvidence: true });
  expect(record.record.attribution).toBe("Document: MEMORY.md");
  expect(record.evidence[0].excerpt).toBe(excerpt);
  const files = listDirectoryTreeStrictSync(f.root)
    .filter((e) => e.dirent.isFile() && !e.relativePath.split(path.sep).includes(".git"))
    .map((e) => readFileSync(path.join(f.root, e.relativePath), "utf8"));
  for (const other of [secret, "Archived schedule"]) {
    expect(
      files.some((text) => text.includes(other)),
      other,
    ).toBe(false);
  }
  const history = execFileSync("git", ["-C", f.root, "log", "--all", "-p"], { encoding: "utf8" });
  expect(history).not.toContain(secret);
  new SqliteIdentityStore(f.config.statePath).withDatabase((db) => {
    const chunkLeaks = db
      .prepare("SELECT count(*) AS n FROM attachment_chunks WHERE instr(CAST(data AS TEXT), ?)")
      .get(secret)?.n;
    expect(chunkLeaks).toBe(0);
    const artifact = `private/artifacts/${input.requestId}/knowledge-quote.txt`;
    const mutation = db
      .prepare(
        "SELECT value FROM mutations, json_each(plan, '$.changes') WHERE request=? AND json_extract(value, '$.path')=?",
      )
      .get(input.requestId, artifact);
    const committed = db
      .prepare(
        "SELECT json_extract(value, '$.raw') AS raw, json_extract(value, '$.fileHash') AS hash FROM git_jobs, json_each(batch, '$.changes') WHERE state='committed' AND json_extract(value, '$.path')=?",
      )
      .get(artifact);
    expect.soft(mutation).toBeUndefined();
    expect(committed).toMatchObject({
      raw: null,
      hash: createHash("sha256").update(excerpt).digest("hex"),
    });
  });
  const reused = await save({
    requestId: randomUUID(),
    attribution: { source: record.evidence[0].source, start_line: 1, end_line: 1 },
  });
  expect(reused.items[0]).toMatchObject({ id: saved.items[0].id, status: "duplicate" });
  const fromLongLine = await save({
    requestId: randomUUID(),
    attribution: { filePath: "MEMORY.md", start_line: 3, end_line: 3 },
    excerpt: "The hall opens at nine.",
    items: [{ kind: "fact", text: "The hall opens at nine." }],
  });
  expect(fromLongLine.items[0].status).toBe("inserted");
  await expect(
    save({
      requestId: randomUUID(),
      attribution: { ...input.attribution, start_line: 1, end_line: 1 },
    }),
  ).rejects.toThrow(/locator/i);
  context.sandboxed = true;
  await expect(save({ requestId: randomUUID() })).rejects.toThrow(/sandbox/i);
  context.sandboxed = false;
  await unlink(file);
  expect(await save()).toEqual(saved);
});

it.each([false, true])(
  "keeps the original file for an explicit file save and only the quote in a flush (flush: %s)",
  async (flush) => {
    const { f, tool, context } = await registered(flush ? { flushId: "compaction-1" } : undefined);
    const workspace = path.join(path.dirname(f.root), "workspace");
    await mkdir(workspace);
    writeFileSync(
      path.join(workspace, "office.md"),
      "# Office\n- Door code rotates monthly.\n- Lease ends 2028.\n",
    );
    context.workspaceDir = workspace;
    context.sessionFileRead = async ({ path: target }: { path: string }) =>
      readFileSync(target, "utf8");
    const saved = await tool("knowledge_remember", {
      requestId: randomUUID(),
      attribution: { filePath: "office.md", start_line: 3, end_line: 3 },
      excerpt: "- Lease ends 2028.",
      items: [{ kind: "fact", text: "The office lease ends in 2028." }],
    });
    const id = saved.items[0].id;
    const record = await tool("knowledge_record", { id, includeEvidence: true });
    const [evidence] = record.evidence;
    expect(evidence.filename).toBe(flush ? "knowledge-quote.txt" : "office.md");
    const files = listDirectoryTreeStrictSync(f.root)
      .filter((e) => e.dirent.isFile() && !e.relativePath.split(path.sep).includes(".git"))
      .map((e) => readFileSync(path.join(f.root, e.relativePath), "utf8"));
    expect(files.some((text) => text.includes("Door code rotates monthly"))).toBe(!flush);
    expect(record.record.sourceCheck).toMatchObject({ status: "verified" });
    if (!flush) {
      const second = await tool("knowledge_remember", {
        requestId: randomUUID(),
        attribution: { filePath: "office.md", start_line: 2, end_line: 2 },
        excerpt: "Door code rotates monthly.",
        items: [{ kind: "fact", text: "The office door code rotates monthly." }],
      });
      const other = await tool("knowledge_record", { id: second.items[0].id });
      expect(other.record.sourceCheck).toMatchObject({ status: "verified" });
    }
  },
);

it("checks each cited passage when a claim has two attached files", async () => {
  const { f, tool, context, write, attach } = await registered();
  const workspace = path.join(path.dirname(f.root), "workspace");
  await mkdir(workspace);
  context.workspaceDir = workspace;
  context.sessionFileRead = async ({ path: target }: { path: string }) =>
    readFileSync(target, "utf8");
  const cite = async (filePath: string, text: string, whole = false) => {
    writeFileSync(path.join(workspace, filePath), text);
    const upload = await write("knowledge_attach_file", {
      filePath,
      filename: filePath,
      sha256: createHash("sha256").update(text).digest("hex"),
      attribution: "Facilities team",
    });
    return whole ? upload.evidence : { ...upload.evidence, start_line: 1, end_line: 1 };
  };
  const expectedOntologyFingerprint = (await tool("knowledge_status")).ontologyFingerprint;
  const room = await cite("rooms.md", "Rehearsals in Room 12.", true);
  const claim = async (title: string, other: Evidence) => {
    const { id } = await write("knowledge_create_claim", {
      expectedOntologyFingerprint,
      title,
      body: title,
      claim_kind: "fact",
      assertion_origin: "source",
      attribution: "Document: Facilities",
      evidence: [room, other],
    });
    return async () => (await tool("knowledge_record", { id })).record.sourceCheck;
  };
  const schedule = "Weekly schedule. ".repeat(200);
  const check = await claim(
    "Rehearsals in Room 12 start at noon.",
    await cite("hours.md", `${schedule}Rehearsals start at noon.`),
  );
  const oversized = await claim(
    "The rehearsal archive.",
    await cite("archive.md", "A".repeat(17 * 1024), true),
  );
  expect.soft(await oversized()).toMatchObject({ status: "unavailable" });
  const mixed = await claim(
    "Rehearsals in Room 12 are on Fridays.",
    await attach("Rehearsals are on Fridays.", "Facilities team"),
  );
  expect.soft(await check()).toMatchObject({
    status: "verified",
    note: "Checked now: rooms.md still has this quote.",
  });
  expect.soft(await mixed()).toMatchObject({ status: "unavailable" });
  writeFileSync(path.join(workspace, "hours.md"), `${schedule}Rehearsals start at two.`);
  expect(await check()).toMatchObject({
    status: "changed",
    note: expect.stringContaining("hours.md"),
  });
});

it("keeps a narrower citation on its original workspace line", async () => {
  const { f, tool, context } = await registered();
  const workspace = path.dirname(f.root);
  const file = path.join(workspace, "meeting.md");
  context.workspaceDir = workspace;
  context.sessionFileRead = async () => readFileSync(file, "utf8");
  const excerpt = "Meet on Tuesday.\nUse Room 12.";
  writeFileSync(file, `# Meeting\n${excerpt}\n`);
  const saved = await tool("knowledge_remember", {
    quoteOnly: true,
    attribution: { filePath: "meeting.md", start_line: 2, end_line: 3 },
    excerpt,
    items: [{ kind: "fact", text: "The meeting is on Tuesday." }],
  });
  const original = await tool("knowledge_record", { id: saved.items[0].id, includeEvidence: true });
  const room = await tool("knowledge_remember", {
    attribution: { source: original.evidence[0].source, start_line: 2, end_line: 2 },
    excerpt: "Use Room 12.",
    items: [{ kind: "fact", text: "The meeting is in Room 12." }],
  });
  const check = async () => (await tool("knowledge_record", { id: room.items[0].id })).record;
  expect(await check()).toMatchObject({
    attribution: "Document: meeting.md",
    sourceCheck: { status: "verified" },
  });
  writeFileSync(file, "# Meeting\nUse Room 12.\nMeet on Tuesday.\n");
  expect((await check()).sourceCheck.status).toBe("changed");
});

it("derives the label of an ordinary upload even when its name matches a saved quote", async () => {
  const { tool, attach } = await registered();
  const excerpt = "The site opens in June.";
  const upload = await attach(excerpt, "Document: Field Notes", "knowledge-quote.txt");
  const saved = await tool("knowledge_remember", {
    attribution: { source: upload.source, start_line: 1, end_line: 1 },
    excerpt,
    items: [{ kind: "fact", text: excerpt }],
  });
  const { record } = await tool("knowledge_record", { id: saved.items[0].id });
  expect(record.attribution).toBe("Document: knowledge-quote.txt");
});

it("checks a year quoted from a full date at the saved precision", async () => {
  const { f, tool, context } = await registered();
  const workspace = path.join(path.dirname(f.root), "workspace");
  await mkdir(workspace);
  context.workspaceDir = workspace;
  context.sessionFileRead = async ({ path: target }: { path: string }) =>
    readFileSync(target, "utf8");
  const file = path.join(workspace, "publication.md");
  writeFileSync(file, "Published: 2026-12-27\nWi-Fi: ocl-guest-east");
  await expect(
    tool("knowledge_remember", {
      attribution: { filePath: "publication.md", start_line: 2, end_line: 2 },
      quoteOnly: true,
      excerpt: "Wi-Fi: ocl-guest",
      items: [{ kind: "fact", text: "The network is ocl-guest." }],
    }),
  ).rejects.toThrow(/locator/i);
  const saved = await tool("knowledge_remember", {
    attribution: { filePath: "publication.md", start_line: 1, end_line: 1 },
    quoteOnly: true,
    excerpt: "2026",
    items: [{ kind: "fact", text: "The publication year is 2026." }],
  });
  const check = async () =>
    (await tool("knowledge_record", { id: saved.items[0].id })).record.sourceCheck.status;
  expect(await check()).toBe("verified");
  writeFileSync(file, "Published: 2027-12-27");
  expect(await check()).toBe("changed");
});

it("checks a saved file quote against the live file only through this chat's read", async () => {
  const { f, tool, context, attach } = await registered();
  const workspace = path.join(path.dirname(f.root), "workspace");
  await mkdir(path.join(workspace, "notes"), { recursive: true });
  const file = path.join(workspace, "notes", "rooms.md");
  writeFileSync(file, "# Rooms\n- Meet in Room 12.\n");
  context.workspaceDir = workspace;
  const reads: string[] = [];
  const sessionFileRead = async ({ path: target }: { path: string }) => {
    reads.push(target);
    try {
      return readFileSync(target, "utf8");
    } catch {
      return undefined;
    }
  };
  const saved = await tool("knowledge_remember", {
    attribution: { filePath: "notes/rooms.md", start_line: 2, end_line: 2 },
    quoteOnly: true,
    excerpt: "- Meet in Room 12.",
    items: [{ kind: "fact", text: "The team meets in Room 12." }],
  });
  const id = saved.items[0].id;
  const check = async () => (await tool("knowledge_record", { id })).record.sourceCheck;
  const hit = async () => (await tool("knowledge_grep", { query: "team meets Room" })).hits[0];

  expect(await check()).toMatchObject({
    status: "unavailable",
    note: expect.stringMatching(/cannot read workspace files/u),
  });
  expect(reads).toEqual([]);

  context.sessionFileRead = sessionFileRead;
  expect(await check()).toEqual({
    status: "verified",
    note: "Checked now: notes/rooms.md still has this quote on line 2.",
  });
  expect(reads).toEqual([file]);

  writeFileSync(file, "# Rooms\nUpdated after the last review.\n- Meet in Room 120.\n");
  expect(await hit()).toMatchObject({
    id,
    sourceCheck: {
      status: "changed",
      note: expect.stringMatching(
        /^Checked now: notes\/rooms\.md no longer has this quote where it was saved\. Read it for the current value/u,
      ),
    },
  });
  writeFileSync(file, "# Rooms\nMoved.\n- Meet in Room 12.\n");
  expect(await check()).toMatchObject({
    status: "changed",
    note: expect.stringMatching(/same words appear elsewhere in the file/u),
  });

  await unlink(file);
  expect(await check()).toMatchObject({
    status: "unavailable",
    note: expect.stringMatching(/could not be read/u),
  });

  context.workspaceDir = path.join(path.dirname(f.root), "other-workspace");
  reads.length = 0;
  expect(await check()).toMatchObject({
    status: "unavailable",
    note: expect.stringMatching(/no workspace file on record/u),
  });
  expect(reads).toEqual([]);

  context.workspaceDir = workspace;
  const evidence = await attach(
    "- Approver: Tomasz.\n",
    "Document: approvals-line-4.md",
    "approvals-line-4.md",
  );
  const attached = await tool("knowledge_remember", {
    attribution: { source: evidence.source, start_line: 1, end_line: 1 },
    excerpt: "- Approver: Tomasz.",
    items: [{ kind: "fact", text: "Tomasz approves migrations." }],
  });
  expect(
    (await tool("knowledge_record", { id: attached.items[0].id })).record.sourceCheck,
  ).toMatchObject({
    status: "unavailable",
    note: expect.stringMatching(/no workspace file on record/u),
  });

  const team = path.join(workspace, "team.md");
  const original = "# Team\n- Approver: Tomasz. Backup: Lee.\n";
  writeFileSync(team, original);
  const upload = await tool("knowledge_attach_file", {
    requestId: randomUUID(),
    filePath: "team.md",
    sha256: createHash("sha256").update(original).digest("hex"),
    filename: "team.md",
    attribution: "Document: team.md",
  });
  const fromFile = await tool("knowledge_remember", {
    attribution: { source: upload.evidence.source, start_line: 2, end_line: 2 },
    excerpt: "Approver: Tomasz.",
    items: [{ kind: "fact", text: "Tomasz signs off releases." }],
  });
  const teamCheck = async () =>
    (await tool("knowledge_record", { id: fromFile.items[0].id })).record.sourceCheck;
  expect(await teamCheck()).toEqual({
    status: "verified",
    note: "Checked now: team.md still has this quote on line 2.",
  });
  writeFileSync(team, "# Team\n- Approver: Tomasz. Backup: Kim.\n");
  expect(await teamCheck()).toMatchObject({ status: "verified" });
  const copy = await attach(original, "Document: team.md", "team-copy.md");
  const fromCopy = await tool("knowledge_remember", {
    attribution: { source: copy.source, start_line: 2, end_line: 2 },
    excerpt: "Approver: Tomasz.",
    items: [{ kind: "fact", text: "Tomasz approves deploys." }],
  });
  expect(
    (await tool("knowledge_record", { id: fromCopy.items[0].id })).record.sourceCheck,
  ).toMatchObject({
    status: "unavailable",
    note: expect.stringMatching(/no workspace file on record/u),
  });
  writeFileSync(team, "# Team\n- Approver: Ada. Backup: Kim.\n");
  expect(await teamCheck()).toMatchObject({ status: "changed" });
});

it.each(["a whole retained file", "a retained cited line", "a saved quote"] as const)(
  "matches a date-corrected claim stored with %s when the same quote is saved from the file",
  async (stored) => {
    const { f, tool, context, attach } = await registered();
    const { ontologyFingerprint } = await tool("knowledge_status");
    const workspace = path.join(path.dirname(f.root), "workspace");
    await mkdir(workspace);
    context.workspaceDir = workspace;
    const quote = "The workshop opened in January 2025.";
    const line = `Agenda: ${quote}`;
    const content = `# Events\n${line}\n`;
    writeFileSync(path.join(workspace, "events.md"), content);
    const item = { kind: "event", text: "The workshop opened.", occurred_at: "2025-01" };
    const saveFile = (quoteOnly: boolean) =>
      tool("knowledge_remember", {
        requestId: randomUUID(),
        attribution: { filePath: "events.md", start_line: 2, end_line: 2 },
        ...(quoteOnly ? { quoteOnly: true } : {}),
        excerpt: quote,
        items: [item],
      });
    if (stored === "a saved quote") {
      await saveFile(true);
    } else if (stored === "a whole retained file") {
      const evidence = await attach(content, "Document: events.md", "events.md");
      await tool("knowledge_remember", {
        requestId: randomUUID(),
        attribution: { source: evidence.source, start_line: 2, end_line: 2 },
        excerpt: quote,
        items: [item],
      });
    } else {
      const evidence = await attach(line, "Document: events.md", "excerpt.txt");
      await tool("knowledge_create_claim", {
        requestId: randomUUID(),
        expectedOntologyFingerprint: ontologyFingerprint,
        title: item.text,
        body: item.text,
        claim_kind: "event",
        assertion_origin: "source",
        attribution: "Document: events.md",
        evidence: [{ ...evidence, start_line: 1, end_line: 1, quote }],
        occurred_at: "2025-01",
      });
    }
    const [hit] = (await tool("knowledge_grep", { query: "workshop opened", kind: "claim" })).hits;
    const corrected = await tool("knowledge_correct", {
      requestId: randomUUID(),
      correctionRef: hit.correctionRef,
      reason: "The minutes give the day.",
      replacement: { kind: "claim", occurred_at: "2025-01-15" },
    });
    const again = await saveFile(stored !== "a saved quote");
    expect(again.items[0]).toMatchObject({ id: corrected.id, status: "duplicate" });
  },
);

it("keeps a date-corrected line apart from the same sentence on another line", async () => {
  const { f, tool, context, attach } = await registered();
  const workspace = path.join(path.dirname(f.root), "workspace");
  await mkdir(workspace);
  context.workspaceDir = workspace;
  const quote = "The workshop opened in January 2025.";
  const content = `# Events\nAgenda: ${quote}\nMinutes: ${quote}\nSummary: ${quote}\n`;
  writeFileSync(path.join(workspace, "events.md"), content);
  const item = { kind: "event", text: "The workshop opened.", occurred_at: "2025-01" };
  const evidence = await attach(content, "Document: events.md", "events.md");
  await tool("knowledge_remember", {
    requestId: randomUUID(),
    attribution: { source: evidence.source, start_line: 2, end_line: 2 },
    excerpt: quote,
    items: [item],
  });
  const [hit] = (await tool("knowledge_grep", { query: "workshop opened", kind: "claim" })).hits;
  const corrected = await tool("knowledge_correct", {
    requestId: randomUUID(),
    correctionRef: hit.correctionRef,
    reason: "The agenda gives the day.",
    replacement: { kind: "claim", occurred_at: "2025-01-15" },
  });
  const index = await new KnowledgeStorage(f.config).memoryIndex(
    { asOf: Date.now() },
    accessFor(toolContext(f.api)),
  );
  expect.soft(index.text).toContain("2025-01-15");
  const fromFile = (line: number) =>
    tool("knowledge_remember", {
      requestId: randomUUID(),
      attribution: { filePath: "events.md", start_line: line, end_line: line },
      quoteOnly: true,
      excerpt: quote,
      items: [item],
    });
  const minutes = await fromFile(3);
  expect(minutes.items[0].status).toBe("inserted");
  expect((await fromFile(4)).items[0].status).toBe("inserted");
  expect((await fromFile(2)).items[0]).toMatchObject({ id: corrected.id, status: "duplicate" });
  expect((await fromFile(3)).items[0]).toMatchObject({
    id: minutes.items[0].id,
    status: "duplicate",
  });
});

it("keeps an older claim whose whole line equals the quote apart from a longer line", async () => {
  const { f, tool, context, attach } = await registered();
  const workspace = path.join(path.dirname(f.root), "workspace");
  await mkdir(workspace);
  context.workspaceDir = workspace;
  const quote = "The workshop opened in January 2025.";
  const content = `# Events\n${quote}\nMinutes: ${quote}\n`;
  writeFileSync(path.join(workspace, "events.md"), content);
  const item = { kind: "event", text: "The workshop opened.", occurred_at: "2025-01" };
  const evidence = await attach(content, "Document: events.md", "events.md");
  await tool("knowledge_remember", {
    requestId: randomUUID(),
    attribution: { source: evidence.source, start_line: 2, end_line: 2 },
    excerpt: quote,
    items: [item],
  });
  const [hit] = (await tool("knowledge_grep", { query: "workshop opened", kind: "claim" })).hits;
  const corrected = await tool("knowledge_correct", {
    requestId: randomUUID(),
    correctionRef: hit.correctionRef,
    reason: "The agenda gives the day.",
    replacement: { kind: "claim", occurred_at: "2025-01-15" },
  });
  const minutes = await tool("knowledge_remember", {
    requestId: randomUUID(),
    attribution: { filePath: "events.md", start_line: 3, end_line: 3 },
    quoteOnly: true,
    excerpt: quote,
    items: [item],
  });
  expect(minutes.items[0].status).toBe("inserted");
  expect(minutes.items[0].id).not.toBe(corrected.id);
});

it("matches a quote from an overlong line as main does, without reusing an older correction", async () => {
  const { f, tool, context, attach } = await registered();
  const workspace = path.join(path.dirname(f.root), "workspace");
  await mkdir(workspace);
  context.workspaceDir = workspace;
  const quote = "The workshop opened in January 2025.";
  const content = `# Events\n${quote}\n${"x".repeat(17 * 1024)} ${quote}\n`;
  writeFileSync(path.join(workspace, "events.md"), content);
  const item = { kind: "event", text: "The workshop opened.", occurred_at: "2025-01" };
  const evidence = await attach(content, "Document: events.md", "events.md");
  await tool("knowledge_remember", {
    requestId: randomUUID(),
    attribution: { source: evidence.source, start_line: 2, end_line: 2 },
    excerpt: quote,
    items: [item],
  });
  const [hit] = (await tool("knowledge_grep", { query: "workshop opened", kind: "claim" })).hits;
  const corrected = await tool("knowledge_correct", {
    requestId: randomUUID(),
    correctionRef: hit.correctionRef,
    reason: "The agenda gives the day.",
    replacement: { kind: "claim", occurred_at: "2025-01-15" },
  });
  const fromLongLine = await tool("knowledge_remember", {
    requestId: randomUUID(),
    attribution: { filePath: "events.md", start_line: 3, end_line: 3 },
    quoteOnly: true,
    excerpt: quote,
    items: [item],
  });
  expect(fromLongLine.items[0].status).toBe("inserted");
  expect(fromLongLine.items[0].id).not.toBe(corrected.id);
});

it("re-cites an attached excerpt.txt under its file name when two labels have corrections", async () => {
  const { tool, attach } = await registered();
  const { ontologyFingerprint } = await tool("knowledge_status");
  const quote = "The workshop opened in January 2025.";
  const evidence = await attach(quote, "Document: Field Notes", "excerpt.txt");
  const correctedUnder = async (attribution: string, day: string) => {
    const claim = await tool("knowledge_create_claim", {
      requestId: randomUUID(),
      expectedOntologyFingerprint: ontologyFingerprint,
      title: "The workshop opened.",
      body: "The workshop opened.",
      claim_kind: "event",
      assertion_origin: "source",
      attribution,
      evidence: [{ ...evidence, start_line: 1, end_line: 1 }],
      occurred_at: "2025-01",
    });
    const record = await tool("knowledge_record", { id: claim.id });
    return tool("knowledge_correct", {
      requestId: randomUUID(),
      id: claim.id,
      expectedRevision: record.record.revision,
      expectedHash: record.record.hash,
      expectedOntologyFingerprint: ontologyFingerprint,
      reason: "The notes give the day.",
      replacement: { kind: "claim", occurred_at: day },
    });
  };
  const byFileName = await correctedUnder("Document: excerpt.txt", "2025-01-15");
  await correctedUnder("Document: Field Notes", "2025-01-20");
  const again = await tool("knowledge_remember", {
    requestId: randomUUID(),
    attribution: { source: evidence.source, start_line: 1, end_line: 1 },
    excerpt: quote,
    items: [{ kind: "event", text: "The workshop opened.", occurred_at: "2025-01" }],
  });
  expect(again.items[0]).toMatchObject({ id: byFileName.id, status: "duplicate" });
});

it("exposes Scribe tools directly without changing ordinary tool placement", async () => {
  const t = await registered();
  const mode = (name: string) =>
    t.registeredTools().find((tool) => tool.name === name)?.catalogMode;
  expect(mode("knowledge_status")).toBeUndefined();
  for (const [scribe, checkpoint] of [
    ["memory", "knowledge_memory_import_progress"],
    [{ kind: "memory", sources: ["daily-notes"] }, "knowledge_memory_import_progress"],
    ["conversations", "knowledge_finish_conversation"],
  ] as const) {
    t.context.toolBindings = { knowledge_scribe: scribe };
    expect(mode("knowledge_status")).toBe("direct-only");
    expect(mode(checkpoint)).toBe("direct-only");
  }
  t.context.toolBindings = {};
  expect(mode("knowledge_status")).toBeUndefined();
});

it("reports the resolved scope before a store is provisioned", async () => {
  const { f, context, tool } = await registered();
  f.host.config.agents.list.push({ id: "research" });
  context.agentId = "research";
  context.memoryAudience = { kind: "owner-private", agentId: "research" };
  expect(await tool("knowledge_status")).toMatchObject({
    agent: "research",
    store: "unprovisioned",
    scope: "private",
    writesEnabled: true,
  });
  context.memoryAudience = {
    kind: "conversation",
    agentId: "research",
    sessionKey: "agent:research:discord:channel:test",
    sessionId: "test-session",
  };
  expect(await tool("knowledge_status")).toMatchObject({
    agent: "research",
    store: "unprovisioned",
    scope: "conversation:test-session",
    writesEnabled: true,
  });
});

it("keeps scribe progress in the private store's database, not the vault", async () => {
  const { context, tool } = await registered();
  expect(
    await tool("knowledge_scribe_checkpoint", {
      operation: "record",
      scribe: "slack",
      entries: [{ key: "channel/C1", state: { finished: "2026-12-07", newest: "1.0" } }],
    }),
  ).toEqual({ recorded: 1 });
  expect(
    (await tool("knowledge_scribe_checkpoint", { operation: "read", scribe: "slack" })).entries,
  ).toMatchObject([{ key: "channel/C1", state: { finished: "2026-12-07", newest: "1.0" } }]);
  expect((await tool("knowledge_status")).records).toBe(0);
  await expect(
    tool("knowledge_scribe_checkpoint", {
      operation: "read",
      scribe: "slack",
      timezone: "Invalid/Zone",
    }),
  ).rejects.toThrow(/time zone/i);
  context.memoryAudience = {
    kind: "conversation",
    agentId: "main",
    sessionKey: "agent:main:discord:channel:test",
    sessionId: "test-session",
  };
  await expect(
    tool("knowledge_scribe_checkpoint", { operation: "read", scribe: "slack" }),
  ).rejects.toThrow(/private store/);
});

it("replays one claim call and gives an independent save its own receipt", async () => {
  const { actions, attach, call, context, registeredTools, tool } = await registered();
  const input = {
    ...sourcedEvent,
    expectedOntologyFingerprint: (await tool("knowledge_status")).ontologyFingerprint,
    title: "Opening",
    body: "The workshop opened.",
    attribution: "Minutes",
    evidence: [await attach("The workshop opened.", "Minutes")],
  };
  const save = async (callId: string, extra = {}) =>
    (await call("knowledge_create_claim", { ...input, ...extra }, callId)).value;
  await expect(save("invalid", { requestId: "invalid" })).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  const first = await save("first");
  context.toolBindings = { knowledge_remember: () => "first" };
  expect(await save("redelivered")).toEqual(first);
  context.toolBindings = {};
  await expect(save("first", { body: "Changed." })).rejects.toThrow(/different payload/);
  expect((await save("retry", { requestId: first.requestId })).id).toBe(first.id);
  expect((await save("new")).id).not.toBe(first.id);
  const request = { requestId: randomUUID() };
  const saved = await save("original", request);
  expect(await save("lost-receipt", request)).toEqual(saved);
  const claim = registeredTools().find((t) => t.name === "knowledge_create_claim");
  expect(Check(claim!.parameters, input)).toBe(true);
  const schema = actions.get("create_claim").schema;
  expect(Check(schema, { ...input, ...request })).toBe(true);
  expect(Check(schema, input)).toBe(false);
});

it("distinguishes redelivery, receipt replay and a fresh save after withdrawal", async () => {
  const { call, tool, context } = await registered();
  const input = {
    attribution: "Planning",
    excerpt: "Meet Tuesday.",
    items: [{ kind: "fact", text: "Meet Tuesday." }],
  };
  const save = async (callId: string, extra = {}) =>
    (await call("knowledge_remember", { ...input, ...extra }, callId)).value;
  context.resolveUserMessageExcerpt = (excerpt: string) =>
    excerpt === input.excerpt ? excerpt : undefined;
  const first = await save("first");
  const receipt = first.receipt;
  expect(first.items[0]).toMatchObject({ status: "inserted", id: receipt.id });
  expect(receipt.requestId).toEqual(expect.any(String));
  context.toolBindings = { knowledge_remember: () => "first" };
  expect(await save("redelivered-with-a-new-child-id")).toEqual(first);
  context.toolBindings = {};

  const message = await save("wrong-vault", { expectedVaultId: randomUUID() }).then(
    () => "",
    (reason: unknown) => (reason instanceof Error ? reason.message : ""),
  );
  expect(message).toMatch(/check expectedVaultId/i);
  const rejectedId = /This call used request ID ([a-f0-9-]{36})/.exec(message)?.[1];
  const inspect = (requestId: string | undefined) =>
    tool("knowledge_mutation", { requestId, includeFiles: false });
  expect((await inspect(rejectedId)).receipt).toBeNull();

  const duplicate = await save("duplicate");
  expect(duplicate).toMatchObject({
    requestId: expect.any(String),
    items: [{ status: "duplicate", id: receipt.id }],
    receipt: null,
  });
  await tool("knowledge_withdraw", {
    requestId: randomUUID(),
    id: receipt.id,
    expectedRevision: receipt.revision,
    expectedHash: receipt.hash,
    reason: "No longer current.",
  });
  expect(await save("first")).toEqual(first);
  expect(await save("retry", { requestId: receipt.requestId })).toEqual(first);
  expect(await save("retry-duplicate", { requestId: duplicate.requestId })).toEqual(duplicate);
  expect(await inspect(duplicate.requestId)).toMatchObject({
    receipt: { state: "published", items: [] },
    totalFiles: 0,
    files: [],
  });
  const resumed = await tool("knowledge_resume", { requestId: duplicate.requestId });
  expect(resumed.state).toBe("published");
  await expect(save("duplicate", { attribution: "Changed" })).rejects.toThrow(/different payload/);
  const fresh = await save("deliberate-new-save");
  expect(fresh.items[0].status).toBe("inserted");
  expect(fresh.items[0].id).not.toBe(receipt.id);
});

it("recovers a hold retirement submitted with the lift's already-published request ID", async () => {
  const { tool, write, context } = await registered();
  context.resolveUserMessageExcerpt = (excerpt: string) =>
    ["Pause packing.", "Packing can proceed."].includes(excerpt) ? excerpt : undefined;
  const page = await write("knowledge_save_page", {
    title: "Orchid",
    type: "project",
    body: "Packing.",
  });
  const save = async (text: string) =>
    (
      await tool("knowledge_remember", {
        attribution: "Packing coordinator",
        excerpt: text,
        items: [{ kind: "decision", text, subject: page.id }],
      })
    ).receipt;
  const hold = await save("Pause packing."),
    lift = await save("Packing can proceed.");
  const retire = (requestId: string) =>
    tool("knowledge_supersede", {
      requestId,
      by: fence(lift),
      superseded: [fence(hold)],
      reason: "The coordinator lifted the packing hold.",
    });
  const collision = await retire(lift.requestId).then(
    () => "",
    (error: unknown) => (error instanceof Error ? error.message : ""),
  );
  const fresh = /new requestId: ([a-f0-9-]{36})/.exec(collision)?.[1];
  expect(fresh).toBeDefined();
  const receipt = await retire(fresh!);
  expect(await retire(fresh!)).toEqual(receipt);
  expect((await tool("knowledge_record", { id: hold.id })).record.supersededBy).toBe(lift.id);
});

it.each(["flush replay", "interrupted date save", "first date save"] as const)(
  "returns the conflict receipt without per-item decisions for %s",
  async (scenario) => {
    const flush = scenario === "flush replay";
    const interrupted = scenario !== "first date save";
    const { f, tool, attach } = await registered(
      flush ? { flushId: "interrupted-save" } : undefined,
    );
    const requestId = randomUUID();
    const text = "The workshop opened.";
    const input = {
      requestId,
      attribution: {
        source: (await attach(text, "Minutes")).source!,
        start_line: 1,
        end_line: 1,
      },
      excerpt: text,
      items: [
        flush
          ? { kind: "fact" as const, text }
          : { kind: "event" as const, text, occurred_at: "2025-01" },
      ],
    };
    const access = accessFor(toolContext(f.api), true);
    const accepted = () => storage.mutation(access, requestId, { includeFiles: false }).receipt!;
    const displace = () =>
      writeFileSync(path.join(f.root, "private", accepted().path), "An external edit.", {
        flag: "wx",
      });
    const storage = new KnowledgeStorage(f.config, undefined, (stage) => {
      if (stage === "after-accept") {
        if (interrupted) {
          throw new Error("interrupted");
        }
        displace();
      }
    });
    await mkdir(path.join(f.root, "private", "claims"), { recursive: true });
    const save = storage.remember(input, access, "agent");
    if (interrupted) {
      await expect(save).rejects.toThrow("interrupted");
      displace();
    } else {
      expect(await save).toMatchObject({ items: [], receipt: { state: "conflict" } });
    }
    const replay = await tool("knowledge_remember", input);
    expect(replay).toMatchObject({
      items: [],
      receipt: { id: accepted().id, requestId, state: "conflict" },
    });
    if (flush) {
      expect(replay.error).toEqual(expect.stringContaining(requestId));
    }
    expect(
      (await tool("knowledge_mutation", { requestId, includeFiles: false })).receipt.state,
    ).toBe("conflict");
  },
);

it.each(["page", "dated claim", "excerpt", "attribution"] as const)(
  "a duplicate-only flush remember leaves a distinct %s writable and replayable",
  async (next) => {
    const { tool, context } = await registered({ flushId: "compaction-1" });
    context.resolveUserMessageExcerpt = (excerpt: string) =>
      "We agreed: Meet Tuesday.".includes(excerpt) ? excerpt : undefined;
    const text = "Meet Tuesday.";
    const original = {
      attribution: "Meeting notes",
      excerpt: text,
      items: [{ text, kind: "event", occurred_at: "2026-11-03" }],
    };
    const first = await tool("knowledge_remember", { ...original, requestId: randomUUID() });
    const duplicate = await tool("knowledge_remember", original);
    expect(duplicate).toMatchObject({
      receipt: null,
      items: [{ status: "duplicate", id: first.receipt.id }],
    });
    if (next === "page") {
      const page = { title: text, type: "note", body: "A separate meeting note." };
      const saved = await tool("knowledge_save_page", page);
      expect(saved.id).not.toBe(first.receipt.id);
      expect((await tool("knowledge_record", { id: saved.id })).record.body).toContain(page.body);
      expect(await tool("knowledge_save_page", page)).toEqual(saved);
    } else if (next === "dated claim") {
      const later = { ...original, items: [{ ...original.items[0]!, occurred_at: "2026-11-10" }] };
      const saved = await tool("knowledge_remember", later);
      expect(saved.items[0]).toMatchObject({ status: "inserted", id: saved.receipt.id });
      expect(saved.receipt.id).not.toBe(first.receipt.id);
      expect(await tool("knowledge_remember", later)).toEqual(saved);
    } else {
      const changed = {
        ...original,
        [next]: next === "excerpt" ? "We agreed: Meet Tuesday." : "Approved minutes",
      };
      const revised = await tool("knowledge_remember", changed);
      expect(revised.items).toEqual(duplicate.items);
      expect(revised.receipt).toBeNull();
      expect(await tool("knowledge_remember", changed)).toEqual(revised);
    }
  },
);

async function seeded(claimFields: Record<string, unknown> = {}) {
  const t = await registered();
  const status = await t.tool("knowledge_status");
  const retained = await t.attach(
    "Alex: We chose option B.\n",
    "Meeting transcript",
    "meeting.txt",
  );
  const evidence = { ...retained, start_line: 1, end_line: 1, quote: "We chose option B." };
  const page = (title: string, type: string, extra: Record<string, unknown> = {}) =>
    t.write("knowledge_save_page", {
      title,
      type,
      body: "# " + title + "\n\nAuthored text about option B.\n",
      ...extra,
    });
  const person = await page("Alex Rivera", "person", { aliases: ["Alex"] });
  const project = await page("Garden Pilot", "project");
  const meeting = await page("Planning sync", "meeting");
  const saveClaim = (input: Record<string, unknown>) =>
    t.write("knowledge_create_claim", {
      expectedOntologyFingerprint: meeting.ontologyFingerprint,
      claim_kind: "decision",
      assertion_origin: "source",
      attribution: "Alex, meeting transcript line 1",
      evidence: [evidence],
      ...input,
    });
  const claim = await saveClaim({
    title: "Option B decision",
    body: "Alex chose option B. <!-- project: path:/tmp/garden -->",
    entities: [project.id, person.id],
    source_page: meeting.id,
    occurred_at: "2026-09-23",
    ...claimFields,
  });
  const edge = await t.write("knowledge_create_relationship", {
    expectedOntologyFingerprint: meeting.ontologyFingerprint,
    title: "Meeting discusses project",
    body: "Explicit meeting/project connection",
    from: meeting.id,
    to: project.id,
    label: "discusses",
    attribution: "Meeting transcript",
    evidence: [evidence],
  });
  return { ...t, status, page, saveClaim, evidence, person, project, meeting, claim, edge };
}

it("agent write receipts carry the new revision, full hash and ontology fingerprint only", async () => {
  const s = await seeded();
  expect(s.status).toEqual({
    vault: expect.any(String),
    agent: "main",
    store: "ready",
    scope: "private",
    writesEnabled: true,
    records: expect.any(Number),
    ontologyFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  for (const receipt of [s.person, s.project, s.meeting, s.claim, s.edge]) {
    const { git, ...rest } = receipt;
    expect(rest).toEqual({
      id: expect.any(String),
      revision: 1,
      hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      ontologyFingerprint: s.status.ontologyFingerprint,
    });
    expect(git === undefined || git.state !== "committed").toBe(true);
  }
  const full = await s.tool("knowledge_history", { id: s.person.id });
  const snapshot = await s.tool("knowledge_history", { sequence: full.entries[0].sequence });
  expect(snapshot.raw).toContain("Authored text about option B");
  await expect(
    s.tool("knowledge_history", { id: s.person.id, sequence: full.entries[0].sequence }),
  ).rejects.toThrow(/sequence/);
  const { issues, total, mergeCandidates } = await s.ui("diagnostics", {});
  expect(await s.tool("knowledge_status", { view: "diagnostics" })).toMatchObject({
    issues,
    total,
    ...(mergeCandidates ? { mergeCandidates } : {}),
  });
  expect(full.mutations[0]).toMatchObject({
    state: "published",
    indexed: false,
    path: expect.any(String),
  });
  expect(await s.ui("status", {})).toMatchObject({
    service: "knowledge",
    limits: expect.any(Object),
  });
});

it("connections default to one lean row per connection, with claim text", async () => {
  const s = await seeded();
  const lean = await s.tool("knowledge_connections", { id: s.project.id });
  expect(lean.snapshot).toBeUndefined();
  expect(lean.connections).toContainEqual({
    direction: "claims",
    id: s.claim.id,
    revision: 1,
    hash: prefix(s.claim.hash),
    claimKind: "decision",
    date: "2026-09-23",
    text: "Alex chose option B.",
    about: expect.arrayContaining(["Garden Pilot", "Alex Rivera"]),
    source: { id: s.meeting.id, title: "Planning sync" },
  });
  expect(lean.connections).toContainEqual({
    direction: "incoming",
    id: s.edge.id,
    title: "Meeting discusses project",
    type: "discusses",
    from: s.meeting.id,
    to: s.project.id,
    revision: 1,
    hash: prefix(s.edge.hash),
  });
  const full = await s.ui("connections_detail", {
    id: s.project.id,
    view: "full",
    includeCards: true,
  });
  const claim = full.connections.find((c: any) => c.record.id === s.claim.id);
  expect(claim.record).toMatchObject({ path: expect.any(String), card: { hash: s.claim.hash } });
  expect(full.snapshot).toMatch(/^[a-f0-9]{64}$/);
  const paged = await s.tool("knowledge_connections", { id: s.project.id, limit: 1 });
  expect(paged).toMatchObject({ nextOffset: 1, snapshot: full.snapshot });
  const last = await s.tool("knowledge_connections", { id: s.project.id, limit: 1, offset: 1 });
  expect(last.nextOffset).toBeNull();
  expect(last.snapshot).toBe(full.snapshot);
});

it("records return identity, text and full hash; explicit options add what they name", async () => {
  const s = await seeded();
  expect(await s.tool("knowledge_record", { id: s.person.id })).toEqual({
    record: {
      id: s.person.id,
      revision: 1,
      hash: s.person.hash,
      title: "Alex Rivera",
      type: "person",
      aliases: ["Alex"],
      body: "# Alex Rivera\n\nAuthored text about option B.\n",
    },
  });
  expect(await s.tool("knowledge_record", { id: s.claim.id })).toEqual({
    record: {
      id: s.claim.id,
      revision: 1,
      hash: s.claim.hash,
      claimKind: "decision",
      date: "2026-09-23",
      about: expect.arrayContaining([
        { id: s.project.id, title: "Garden Pilot" },
        { id: s.person.id, title: "Alex Rivera" },
      ]),
      source: { id: s.meeting.id, title: "Planning sync" },
      attribution: "Alex, meeting transcript line 1",
      text: "Alex chose option B.",
    },
  });
  const evidence = await s.tool("knowledge_record", { id: s.claim.id, includeEvidence: true });
  expect(evidence.evidence[0]).toMatchObject({
    path: s.evidence.path,
    excerpt: expect.any(String),
  });
  expect(evidence.evidence[0].verified).toBeUndefined();
  for (const option of [
    { metadataView: "full" },
    { includeReferences: true },
    { view: "raw" },
    { detail: "full" },
  ]) {
    await expect(s.tool("knowledge_record", { id: s.claim.id, ...option })).rejects.toThrow();
  }
  await expect(
    s.tool("knowledge_connections", { id: s.project.id, view: "full" }),
  ).rejects.toThrow();
  await expect(s.tool("knowledge_grep", { query: "option", detail: "full" })).rejects.toThrow();
  expect(
    await s.ui("record_detail", { id: s.claim.id, includeMetadata: true, includeReferences: true }),
  ).toMatchObject({
    view: "content",
    record: { path: expect.any(String), metadata: { claim_kind: "decision" } },
    references: expect.any(Array),
  });
  expect(await s.tool("knowledge_record", { id: "missing-record-id" })).toEqual({ record: null });
});

it("maxChars bounds the whole record response and continues by offset", async () => {
  const s = await seeded();
  const body = Array.from({ length: 400 }, (_, i) => "Line " + i + " of the long page.").join("\n");
  const saved = await s.write("knowledge_save_page", {
    title: "Long page",
    type: "project",
    body,
  });
  let offset: number | undefined = 0,
    read = "",
    reads = 0;
  while (offset !== undefined) {
    const page = await s.call("knowledge_record", { id: saved.id, offset, maxChars: 1000 });
    expect(JSON.stringify(page.value).length).toBeLessThanOrEqual(1000);
    expect(page.value.record.hash).toBe(saved.hash);
    read += page.value.record.body;
    offset = page.value.nextOffset;
    if (offset !== undefined) {
      expect(page.value.totalChars).toBe(body.length);
    }
    reads++;
  }
  expect(read).toBe(body);
  expect(reads).toBeGreaterThan(body.length / 1000);
});

it("search, lookup, timeline, records, ontology, verify and passages default to lean shapes", async () => {
  const s = await seeded();
  const grep = await s.tool("knowledge_grep", { query: "option" });
  expect(grep.hits).toContainEqual({
    id: s.person.id,
    title: "Alex Rivera",
    type: "person",
    revision: 1,
    hash: prefix(s.person.hash),
    snippet: expect.any(String),
  });
  const claimHit = grep.hits.find((h: any) => h.id === s.claim.id);
  expect(claimHit).toMatchObject({ kind: "claim", type: "decision", hash: prefix(s.claim.hash) });
  const [edge] = (await s.tool("knowledge_grep", { query: "discusses", kind: "relationship" }))
    .hits;
  expect(edge).toMatchObject({ id: s.edge.id, correctionRef: expect.any(String) });
  expect(claimHit.title).toBeUndefined();
  expect(claimHit.snippet).not.toContain("<!--");
  expect(Object.keys(grep).toSorted()).toEqual(["hits", "resultCount", "total", "writeFences"]);
  const fullGrep = await s.ui("grep", { query: "option" });
  expect(fullGrep.hits[0]).toMatchObject({
    citation: expect.any(Object),
    score: expect.anything(),
  });
  expect(await s.tool("knowledge_lookup", { query: "Alex" })).toEqual({
    outcome: "found",
    hits: [
      {
        id: s.person.id,
        title: "Alex Rivera",
        type: "person",
        revision: 1,
        hash: prefix(s.person.hash),
      },
    ],
    resultCount: 1,
    total: 1,
  });
  const timeline = await s.tool("knowledge_timeline", { entity: s.project.id });
  expect(timeline).toEqual({
    items: [
      {
        date: "2026-09-23",
        id: s.claim.id,
        type: "decision",
        revision: 1,
        hash: prefix(s.claim.hash),
        summary: "Alex chose option B.",
      },
    ],
    total: 1,
  });
  const dates = (args: Record<string, unknown>) =>
    s.tool("knowledge_timeline", { entity: s.project.id, ...args });
  expect(
    await dates({ mode: "day", date: "2026-09-21", week: true, timezone: "America/Los_Angeles" }),
  ).toEqual(timeline);
  expect(await dates({ since: "2026-09-23", until: "2026-09-23", order: "asc" })).toEqual(timeline);
  expect(await dates({ mode: "last_seen", occurredOnOrBefore: "2026-09-22" })).toMatchObject({
    last: null,
    message: expect.stringMatching(/no match|absence|no eligible/i),
  });
  await expect(dates({ mode: "last_seen", limit: 2 })).rejects.toThrow(
    /limit|additional properties/,
  );
  expect(await dates({ mode: "last_seen" })).toEqual({
    entity: s.project.id,
    last: timeline.items[0],
  });
  const records = await s.tool("knowledge_records", { kind: "claim" });
  expect(records.records).toEqual([
    {
      id: s.claim.id,
      revision: 1,
      hash: prefix(s.claim.hash),
      claimKind: "decision",
      date: "2026-09-23",
      text: "Alex chose option B.",
      about: expect.any(Array),
      source: { id: s.meeting.id, title: "Planning sync" },
    },
  ]);
  expect(await s.tool("knowledge_records", { kind: "page", query: "Alex" })).toMatchObject({
    records: [
      {
        id: s.person.id,
        title: "Alex Rivera",
        type: "person",
        revision: 1,
        hash: prefix(s.person.hash),
      },
    ],
    total: 1,
  });
  const ontology = await s.tool("knowledge_ontology", { kind: "page", limit: 2 });
  expect(ontology.fingerprint).toBe(s.status.ontologyFingerprint);
  expect(Object.keys(ontology.definitions[0]).toSorted()).toEqual(["description", "kind", "name"]);
  expect(ontology.nextOffset).toBe(2);
  const verify = await s.tool("knowledge_verify", {
    records: [{ id: s.claim.id, expectedRevision: 1, expectedHash: prefix(s.claim.hash) }],
  });
  expect(verify).toEqual({ checked: 1, passed: 1, failed: 0 });
  const passage = await s.tool("knowledge_evidence_read", {
    id: s.claim.id,
    path: s.evidence.path,
    sha256: s.evidence.sha256,
  });
  expect(passage).toEqual({
    text: "Alex: We chose option B.\n",
    range: { startLine: 1, endLine: 2 },
  });
});

it("binds a correction reference to the selected active record and its search scope", async () => {
  const s = await seeded({ body: "Alex chose the bluebird option." });
  const query = { query: "bluebird", kind: "claim" };
  const [hit] = (await s.tool("knowledge_grep", query)).hits;
  expect(hit.correctionRef).toEqual(expect.any(String));
  const excerpt = "Alex chose option C.";
  s.context.resolveUserMessageExcerpt = (text: string) => (text === excerpt ? text : undefined);
  const input = {
    requestId: randomUUID(),
    correctionRef: hit.correctionRef,
    reason: "Alex changed the decision.",
    replacement: { kind: "claim", userExcerpt: excerpt },
  };
  const correct = (overrides = {}) => s.tool("knowledge_correct", { ...input, ...overrides });
  const tool = s.registeredTools().find((t) => t.name === "knowledge_correct");
  expect(Check(tool!.parameters, input)).toBe(true);
  await expect(correct({ id: hit.id })).rejects.toThrow(/correctionRef/);
  await expect(correct({ expectedVaultId: randomUUID() })).rejects.toThrow(/correctionRef/);
  await expect(correct({ correctionRef: hit.correctionRef + ":extra" })).rejects.toThrow(
    /correctionRef/,
  );
  await expect(
    correct({
      correctionRef: hit.correctionRef.replace(s.status.ontologyFingerprint, "0".repeat(64)),
    }),
  ).rejects.toThrow(/Ontology changed/);
  const audience = s.context.memoryAudience;
  s.context.memoryAudience = {
    kind: "conversation",
    agentId: "main",
    sessionKey: "agent:main:discord:channel:test",
    sessionId: "test-session",
  };
  await expect(correct()).rejects.toThrow(/Lifecycle conflict|different vault/);
  s.context.memoryAudience = audience;

  const receipt = await correct();
  expect((await s.detail(hit.id)).lifecycle).toBe("superseded");
  expect((await s.detail(receipt.id)).body).toContain(excerpt);
  await expect(correct({ requestId: randomUUID() })).rejects.toThrow(/Lifecycle conflict/);
  s.context.resolveUserMessageExcerpt = () => undefined;
  expect((await correct()).id).toBe(receipt.id);
  const historical = await s.tool("knowledge_grep", { ...query, lifecycle: "superseded" });
  expect(historical.hits[0]).not.toHaveProperty("correctionRef");
  const [current] = (await s.tool("knowledge_grep", query)).hits;
  expect(current).toMatchObject({ id: receipt.id, via: { id: hit.id } });
  expect(current.correctionRef).toEqual(
    (await s.tool("knowledge_grep", { query: "option", kind: "claim" })).hits[0].correctionRef,
  );
  expect(current.correctionRef).not.toBe(hit.correctionRef);
});

it("corrects a deadline from retained source lines and replays the generated receipt", async () => {
  const s = await seeded();
  const validUntil = "2099-01-01T00:00:00Z";
  const claim = await s.saveClaim({
    title: "Delivery",
    valid_until: validUntil,
    claim_kind: "commitment",
    assertion_origin: "agent_inference",
    body: "Delivery by May 15.",
    due_at: "2027-05-15",
    owner: s.person.id,
    entities: [s.project.id, s.person.id],
  });
  const body = "Delivery by May 22.";
  const attribution = "Project notes";
  const page = await s.page("Updated schedule", "meeting", {
    source: { text: "Schedule\nDelivery is due the day before the May 23 launch.", attribution },
  });
  const { evidence } = await s.tool("knowledge_record", { id: page.id, includeEvidence: true });
  const [hit] = (await s.tool("knowledge_grep", { query: "Delivery", kind: "claim" })).hits;
  const citation = { source: evidence[0].source, start_line: 2, end_line: 2 };
  const input = {
    correctionRef: hit.correctionRef,
    reason: "Delivery moved",
    replacement: {
      kind: "claim",
      body,
      owner: s.person.id,
      due_at: "2027-05-22",
      evidence: [citation],
    },
  };
  await expect(
    s.tool("knowledge_correct", {
      ...input,
      replacement: { kind: "claim", body, evidence: [citation] },
    }),
  ).rejects.toThrow(/(?=.*\bowner\b)(?=.*\bdue_at\b)/);
  await expect(
    s.tool("knowledge_correct", {
      ...input,
      replacement: { ...input.replacement, evidence: [{ source: "0".repeat(64) }] },
    }),
  ).rejects.toThrow(/^[^/\\]*knowledge_record[^/\\]*$/u);
  const callId = randomUUID();
  const { value: receipt } = await s.call("knowledge_correct", input, callId);
  expect((await s.call("knowledge_correct", input, callId)).value).toEqual(receipt);
  expect(await s.detail(receipt.id)).toMatchObject({
    title: body,
    metadata: {
      supersedes: claim.id,
      valid_until: validUntil,
      claim_kind: "commitment",
      due_at: "2027-05-22",
      owner: s.person.id,
      assertion_origin: "agent_inference",
      entities: [s.project.id, s.person.id],
      attribution,
      evidence: [{ ...citation, path: evidence[0].path, sha256: evidence[0].sha256, attribution }],
    },
  });
  expect(await s.tool("knowledge_correct", { ...input, requestId: receipt.requestId })).toEqual(
    receipt,
  );
});

it("saves a page citing a saved claim's source by ID and lines", async () => {
  const s = await seeded();
  const { evidence } = await s.tool("knowledge_record", { id: s.claim.id, includeEvidence: true });
  const { excerpt: _excerpt, quote: _quote, ...retained } = evidence[0];
  const lines = { start_line: 1, end_line: 1 };
  const save = (attachment: Record<string, unknown>) =>
    s.page("Garden Pilot plan", "project", { attachments: [attachment] });
  const { source, path: file, sha256 } = retained;
  await expect(save({ source, path: file, sha256, ...lines })).rejects.toThrow(
    /same retained source/,
  );
  const page = await save({ source, ...lines });
  expect((await s.detail(page.id)).metadata.evidence).toEqual([{ ...retained, ...lines }]);
});

it("corrects an active claim with fences copied from one scoped search", async () => {
  const s = await seeded();
  const query = { query: "option", kind: "claim" };
  const search = await s.tool("knowledge_grep", query);
  expect(search.hits).toHaveLength(1);
  const [hit] = search.hits;
  expect(search.writeFences).toEqual({
    expectedVaultId: s.status.vault,
    expectedOntologyFingerprint: s.status.ontologyFingerprint,
  });
  expect((await s.ui("grep", query)).writeFences).toEqual(search.writeFences);
  expect(
    (await s.tool("knowledge_grep", { ...query, lifecycle: "all" })).writeFences,
  ).toBeUndefined();
  const correct = (overrides = {}) =>
    s.write("knowledge_correct", {
      ...search.writeFences,
      ...fence(hit),
      reason: "The meeting was a day later.",
      replacement: { kind: "claim", occurred_at: "2026-09-24" },
      ...overrides,
    });
  const requestId = randomUUID();
  await expect(correct({ id: "Named task", requestId })).rejects.toMatchObject({
    name: "ToolArgumentValidationError",
    message: expect.stringMatching(
      /one current.*correctionRef.*expectedRevision.*expectedHash.*expectedVaultId.*expectedOntologyFingerprint.*writeFences/u,
    ),
  });
  expect(
    (await s.tool("knowledge_mutation", { requestId, includeFiles: false })).receipt,
  ).toBeNull();
  await expect(correct({ expectedVaultId: randomUUID() })).rejects.toThrow(/different vault/);
  await expect(correct({ expectedOntologyFingerprint: "0".repeat(64) })).rejects.toThrow(
    /Ontology changed/,
  );
  await expect(correct({ expectedRevision: hit.revision + 1 })).rejects.toThrow(
    /Lifecycle conflict/,
  );

  const privateAudience = s.context.memoryAudience;
  s.context.memoryAudience = {
    kind: "conversation",
    agentId: "main",
    sessionKey: "agent:main:discord:channel:test",
    sessionId: "test-session",
  };
  const other = await s.tool("knowledge_grep", query);
  expect(other.hits).toEqual([]);
  expect(other.writeFences).toBeUndefined();
  await expect(correct()).rejects.toThrow(/Lifecycle conflict|different vault/);

  s.context.memoryAudience = privateAudience;
  await correct({ requestId });
  expect((await s.tool("knowledge_record", { id: hit.id })).record.lifecycle).toBe("superseded");
  const historical = await s.tool("knowledge_grep", { ...query, lifecycle: "superseded" });
  expect(historical.hits.map((row: ClaimRevision) => row.id)).toEqual([hit.id]);
  expect(historical.writeFences).toBeUndefined();
});

it("write fences accept a 16+ character hash prefix and reject short, wrong or stale fences", async () => {
  const s = await seeded();
  const edit = (expectedHash: string, expectedRevision = 1) =>
    s.write("knowledge_save_page", {
      id: s.person.id,
      expectedRevision,
      expectedHash,
      title: "Alex Rivera",
      type: "person",
      body: "# Alex Rivera\n\nEdited.\n",
    });
  await expect(edit(s.person.hash.slice(0, HASH_PREFIX_CHARS - 1))).rejects.toThrow(/expectedHash/);
  await expect(edit("0".repeat(HASH_PREFIX_CHARS))).rejects.toThrow(/Edit conflict/);
  await expect(edit(prefix(s.person.hash), 2)).rejects.toThrow(/Edit conflict/);
  const edited = await edit(prefix(s.person.hash));
  expect(edited).toMatchObject({ id: s.person.id, revision: 2 });
  await expect(edit(prefix(s.person.hash), 2)).rejects.toThrow(/Edit conflict/);
  const row = (await s.tool("knowledge_connections", { id: s.project.id, direction: "claims" }))
    .connections[0];
  const annotated = await s.write("knowledge_annotate", {
    ...fence(row),
    reason: "Link the meeting attendee",
    annotations: {},
    entities: [s.project.id],
  });
  expect(annotated).toMatchObject({ id: row.id, revision: 2 });
  await expect(
    s.write("knowledge_withdraw", {
      id: row.id,
      expectedRevision: 2,
      expectedHash: row.hash,
      reason: "Stale fence",
    }),
  ).rejects.toThrow(/Lifecycle conflict/);
  const withdrawn = await s.write("knowledge_withdraw", {
    id: row.id,
    expectedRevision: 2,
    expectedHash: prefix(annotated.hash),
    reason: "Duplicate of a later decision",
  });
  expect(withdrawn.id).toBeDefined();
});

it("batch items and correction replacements still reject invalid nested fields by path", async () => {
  const s = await seeded();
  const item = {
    key: "decision",
    kind: "claim",
    input: {
      title: "Option C decision",
      body: "Alex chose option C.",
      claim_kind: "decision",
      assertion_origin: "source",
      attribution: "Meeting transcript",
      evidence: [],
    },
  };
  await expect(
    s.write("knowledge_publish_batch", {
      expectedVaultId: s.status.vault,
      expectedOntologyFingerprint: s.status.ontologyFingerprint,
      items: [item],
    }),
  ).rejects.toThrow("Invalid batch input: /items/0/input/evidence");
  const correct = (evidence: (typeof s.evidence)[], clear?: string[]) =>
    s.write("knowledge_correct", {
      ...fence(s.claim),
      expectedOntologyFingerprint: s.status.ontologyFingerprint,
      reason: "User corrected the decision",
      replacement: { kind: "claim", ...item.input, evidence, ...(clear ? { clear } : {}) },
    });
  await expect(correct([])).rejects.toThrow("Invalid correction input: /replacement/evidence");
  await expect(correct([s.evidence])).rejects.toThrow(/occurred_at/);
  const full = await correct([s.evidence], ["entities", "source_page", "occurred_at"]);
  expect((await s.detail(full.id)).metadata.entities).toBeUndefined();
});

it("hashMatches accepts the full hash or a 16+ character lowercase prefix", () => {
  const hash = "a".repeat(32) + "b".repeat(32);
  expect(hashMatches(hash, hash)).toBe(true);
  expect(hashMatches(hash, hash.slice(0, 16))).toBe(true);
  expect(hashMatches(hash, "b".repeat(16))).toBe(false);
  expect(() => hashMatches(hash, hash.slice(0, 15))).toThrow(/at least|16 or more/);
  expect(() => hashMatches(hash, hash.slice(0, 16).toUpperCase())).toThrow(/lowercase/);
});

it("lean agent responses are a fraction of the complete ones", async () => {
  const s = await seeded();
  const pairs: [string, string, Record<string, unknown>, Record<string, unknown>?][] = [
    [
      "knowledge_connections",
      "connections_detail",
      { id: s.project.id },
      { view: "full", includeCards: true },
    ],
    ["knowledge_record", "record_detail", { id: s.claim.id }],
    ["knowledge_grep", "grep", { query: "option" }],
    ["knowledge_lookup", "lookup", { query: "Alex" }],
    ["knowledge_timeline", "timeline", { entity: s.project.id }],
    ["knowledge_records", "records_detail", {}, { includeCards: true }],
    ["knowledge_ontology", "ontology", {}],
    ["knowledge_status", "status", {}],
  ];
  for (const [tool, operation, input, ui = {}] of pairs) {
    const lean = (await s.call(tool, input)).value;
    const full = await s.ui(operation, { ...input, ...ui });
    expect(JSON.stringify(lean).length, tool).toBeLessThan(JSON.stringify(full).length * 0.6);
  }
});

it("maxChars bounds claim text too, continuing over the stored text", async () => {
  const s = await seeded();
  const body = Array.from({ length: 60 }, (_, i) => "Clause " + i + " of the decision.").join(" ");
  const claim = await s.saveClaim({ title: "Long decision", body, entities: [s.project.id] });
  let offset: number | undefined = 0,
    read = "";
  while (offset !== undefined) {
    const page = await s.call("knowledge_record", { id: claim.id, offset, maxChars: 600 });
    expect(JSON.stringify(page.value).length).toBeLessThanOrEqual(600);
    read += page.value.record.text;
    offset = page.value.nextOffset;
  }
  expect(read).toBe(body);
});

it("undoing an identity merge restores separate pages and preserves later edits", async () => {
  const s = await registered();
  const save = (title: string) =>
    s.write("knowledge_save_page", { title, type: "person", body: title });
  const a = await save("Alex Rivera"),
    b = await save("Alex R.");
  const page = async (id: string) => (await s.tool("knowledge_record", { id })).record;
  const pair = async () => ({
    survivor: fence(await page(a.id)),
    absorbed: fence(await page(b.id)),
    reason: "Reviewed identities",
  });
  await s.write("knowledge_merge", await pair());
  const stale = await pair();
  await s.write("knowledge_save_page", {
    ...fence(await page(a.id)),
    title: "Alex Rivera",
    type: "person",
    body: "Edited after the merge",
  });
  await expect(s.write("knowledge_merge", { ...stale, undo: true })).rejects.toThrow(/changed/);
  const undo = { ...(await pair()), undo: true, requestId: randomUUID() };
  await expect(s.tool("knowledge_merge", { ...undo, title: "Changed" })).rejects.toThrow(
    /title|additional properties/,
  );
  const receipt = await s.tool("knowledge_merge", undo);
  expect(await s.tool("knowledge_merge", undo)).toEqual(receipt);
  expect(await page(a.id)).toMatchObject({ body: "Edited after the merge" });
  expect(
    (await s.tool("knowledge_lookup", { query: "Alex R." })).hits.map(
      (hit: { id: string }) => hit.id,
    ),
  ).toEqual([b.id]);
});

it("authored IDs of merged pages count once, as the page they resolve to", async () => {
  const s = await seeded({ ...sourcedEvent, occurred_at: "2026-09" });
  const absorbed = await s.page("Alex from the meeting", "person");
  await s.write("knowledge_annotate", {
    ...fence(s.claim),
    reason: "Link both authored identities",
    annotations: { source_page: absorbed.id, source_event: true },
    entities: [absorbed.id, s.person.id],
  });
  await s.write("knowledge_merge", {
    reason: "Both pages describe Alex",
    survivor: fence(s.person),
    absorbed: fence(absorbed),
  });
  const { record } = await s.tool("knowledge_record", { id: s.claim.id, offset: 0 });
  expect(record.about).toStrictEqual([{ id: s.person.id, title: "Alex Rivera" }]);
  expect(record.source.id).toBe(s.person.id);
  const correct = (
    r: ClaimRevision,
    occurred_at: string,
    source_page: string,
    source_event = true,
  ) =>
    s.correctEvent(r, s.status.ontologyFingerprint, {
      claim_kind: record.claimKind,
      title: "Workshop opening",
      body: record.text,
      attribution: record.attribution,
      entities: record.about.map((page: { id: string }) => page.id),
      evidence: [s.evidence],
      occurred_at,
      source_page,
      source_event,
    });
  const corrected = await correct(record, "2026-09-23", record.source.id);
  expect((await s.detail(corrected.id)).metadata.claim_occurrence?.originalPeriod).toBe("2026-09");
  const moved = await correct(corrected, "2026-10", s.meeting.id);
  expect.soft((await s.detail(moved.id)).metadata.claim_occurrence?.originalPeriod).toBeUndefined();
  const unmarked = await correct(moved, "2026-10-23", s.meeting.id, false);
  expect((await s.detail(unmarked.id)).metadata.claim_occurrence?.originalPeriod).toBeUndefined();
});

it("record reads keep domain fields whole when they fill the response budget", async () => {
  const s = await seeded();
  const role = "r".repeat(16_000);
  const body = "# Sam Field\n\n" + "Background. ".repeat(1_500);
  const saved = await s.page("Sam Field", "person", {
    body,
    fields: { role },
  });
  const read = await s.tool("knowledge_record", { id: saved.id });
  expect(read.record.fields).toStrictEqual({ role });
  expect(read.nextOffset).toBeGreaterThan(0);
});

it("record reads keep attribution doubt and never date a claim by when it was recorded", async () => {
  const s = await seeded();
  const claim = await s.saveClaim({
    title: "A fact",
    body: "A fact.",
    claim_kind: "fact",
    attribution: "Someone on the call",
    attribution_confidence: { level: "low", basis: "Two similar voices", evidence: [s.evidence] },
  });
  const { record } = await s.tool("knowledge_record", { id: claim.id });
  expect(record.attributionConfidence).toStrictEqual({ level: "low", basis: "Two similar voices" });
  expect(record).not.toHaveProperty("date");
  const list = await s.tool("knowledge_records", { kind: "claim" });
  const day = (await s.detail(claim.id)).recordedAt.slice(0, 10);
  expect(list.records).toContainEqual(expect.objectContaining({ id: claim.id, date: day }));
});

it("fields too large for any body text are omitted, and the read still ends", async () => {
  const s = await seeded();
  const saved = await s.page("Wide Field", "person", {
    body: "# Wide Field\n\nShort body.\n",
    fields: { role: "r".repeat(25_000) },
  });
  const read = await s.tool("knowledge_record", { id: saved.id });
  expect(read.record.body).toBe("# Wide Field\n\nShort body.\n");
  expect(read).not.toHaveProperty("nextOffset");
  expect(read.omitted).toContain("metadata.fields");
  const summary = await s.ui("record_detail", { id: saved.id, view: "summary" });
  expect(summary.omitted).toContain("metadata.fields");
});
