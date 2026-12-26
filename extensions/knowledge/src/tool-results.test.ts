import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { HASH_PREFIX_CHARS, hashMatches } from "./hash-fence.js";
import type { FinishConversationInput } from "./remember-contract.js";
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

it("retains and cites the original workspace file on the first remember call", async () => {
  const { f, tool, context } = await registered();
  const excerpt = "The rehearsal was on Tuesday.";
  const workspace = path.join(path.dirname(f.root), "workspace");
  await mkdir(workspace);
  const file = path.join(workspace, "MEMORY.md");
  const original = "Archived schedule\n" + excerpt;
  writeFileSync(file, original);
  context.workspaceDir = workspace;
  const input = {
    requestId: randomUUID(),
    attribution: { filePath: "MEMORY.md", start_line: 2, end_line: 2 },
    excerpt,
    items: [{ kind: "fact", text: excerpt }],
  };
  const save = (extra = {}) => tool("knowledge_remember", { ...input, ...extra });
  const saved = await save();
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", f.root, ...args], { encoding: "utf8" });
  const commit = git("rev-parse", "HEAD").trim();
  const record = await tool("knowledge_record", { id: saved.items[0].id, includeEvidence: true });
  expect(record.record.attribution).toBe("Document: MEMORY.md");
  expect(record.evidence[0]).toMatchObject({
    filename: "MEMORY.md",
    start_line: 2,
    end_line: 2,
    quote: excerpt,
    attribution: record.record.attribution,
  });
  await expect(
    save({
      requestId: randomUUID(),
      attribution: { source: record.evidence[0].source, start_line: 1, end_line: 1 },
    }),
  ).rejects.toThrow(/locator/i);
  expect(git("show", `${commit}:private/${record.evidence[0].path}`)).toBe(original);
  context.sandboxed = true;
  await expect(save({ requestId: randomUUID() })).rejects.toThrow(/sandbox/i);
  await unlink(file);
  await unlink(path.join(f.root, "private", record.evidence[0].path));
  expect(await save()).toEqual(saved);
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

async function seeded(claimFields: Record<string, unknown> = {}, fromMeeting = true) {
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
    ...(fromMeeting ? { source_page: meeting.id, occurred_at: "2026-09-23" } : {}),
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

it("preserves explicit correction subjects across separate conversation windows", async () => {
  const s = await seeded({}, false);
  const original = "The team chose option B.";
  const replacement = "The team chose option C.";
  const originals = [];
  for (const hint of ["Entrance signs", "Exit signs"]) {
    originals.push(await s.saveClaim({ title: hint, body: original, entities: [s.project.id] }));
  }
  const existing = await s.saveClaim({
    title: "Earlier unassigned outcome",
    body: replacement,
    entities: [s.project.id],
  });
  const before = await s.detail(existing.id);
  s.context.toolBindings = {
    knowledge_scribe: "conversations",
    knowledge_finish_conversation: (_key: string, through: number) => through,
  };
  const destinations = [];
  for (const [index, old] of originals.entries()) {
    const hit = (await s.tool("knowledge_grep", { query: "option B", kind: "claim" })).hits.find(
      (row: { id: string }) => row.id === old.id,
    );
    await s.tool("knowledge_finish_conversation", {
      sessionKey: "agent:main:separate-subjects",
      through: 2000 + index,
      lessons: [
        {
          kind: "decision",
          text: replacement,
          subject: "Garden Pilot",
          about: index ? "Exit signs" : "Entrance signs",
          excerpt: "We approved option C.",
          replaces: [{ correctionRef: hit.correctionRef, quote: original }],
        },
      ],
    });
    const retired = await s.detail(old.id);
    expect(retired.lifecycle).toBe("superseded");
    destinations.push(retired.metadata.superseded_by);
  }
  expect(new Set(destinations).size).toBe(2);
  for (const [index, id] of destinations.entries()) {
    expect(id).not.toBe(existing.id);
    expect((await s.detail(id)).metadata.subject_hint).toBe(
      index ? "Exit signs" : "Entrance signs",
    );
  }
  expect(await s.detail(existing.id)).toMatchObject({
    hash: before.hash,
    revision: before.revision,
  });
});

it("does not retire distinct saved subjects in one conversation lesson", async () => {
  const s = await seeded({}, false);
  const original = "The team chose option B.";
  const replacement = "The team chose option C.";
  const hints = ["Entrance signs", "Exit signs"];
  const originals = [];
  for (const hint of hints) {
    originals.push(
      await s.saveClaim({
        title: hint,
        body: original,
        entities: [s.project.id],
        subject_hint: hint,
      }),
    );
  }
  s.context.toolBindings = {
    knowledge_scribe: "conversations",
    knowledge_finish_conversation: () => 2000,
  };
  const hits = (await s.tool("knowledge_grep", { query: "option B", kind: "claim" })).hits;
  const references = originals.map((old) => ({
    correctionRef: hits.find((row: { id: string }) => row.id === old.id).correctionRef,
    quote: original,
  }));
  const sessionKey = "agent:main:combined-subjects";
  const lesson = {
    kind: "decision",
    text: replacement,
    excerpt: "We approved option C for both the entrance and exit signs.",
    subject: "Garden Pilot",
  };
  const wrongSubject = await s
    .tool("knowledge_finish_conversation", {
      sessionKey,
      through: 2000,
      lessons: [
        {
          ...lesson,
          about: "Exit signs",
          excerpt: "The exit signs should use option C instead of option B.",
          replaces: [references[0]],
        },
      ],
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect((await s.detail(originals[0]!.id)).lifecycle).toBe("active");
  expect(String(wrongSubject)).toMatch(/subject/);
  await expect(
    s.tool("knowledge_finish_conversation", {
      sessionKey,
      through: 2000,
      lessons: [{ ...lesson, about: hints[0], replaces: references }],
    }),
  ).rejects.toThrow("subject");
  for (const old of originals) {
    expect(await s.detail(old.id)).toMatchObject({
      lifecycle: "active",
      hash: old.hash,
      revision: old.revision,
    });
  }
  expect(
    await s.tool("knowledge_plan_conversations", {
      sources: [{ sessionKey, updatedAt: 2000 }],
    }),
  ).toMatchObject({ pending: [sessionKey], covered: [] });
  await s.tool("knowledge_finish_conversation", {
    sessionKey,
    through: 2000,
    lessons: references.map((reference, index) =>
      Object.assign({}, lesson, { about: hints[index], replaces: [reference] }),
    ),
  });
  const destinations = [];
  for (const [index, old] of originals.entries()) {
    const retired = await s.detail(old.id);
    expect(retired.lifecycle).toBe("superseded");
    const successor = await s.detail(retired.metadata.superseded_by);
    expect(successor).toMatchObject({
      lifecycle: "active",
      body: replacement,
      metadata: { subject_hint: hints[index] },
    });
    destinations.push(successor.id);
  }
  expect(new Set(destinations).size).toBe(2);
});

it("corrects a meeting-sourced decision when the new chat identifies its project", async () => {
  const s = await seeded({ body: "The team chose option B.", entities: [] });
  const before = await s.detail(s.claim.id);
  expect(before.metadata.entities ?? []).toEqual([]);
  expect(before.metadata.source_page).toBe(s.meeting.id);
  const hit = (await s.tool("knowledge_grep", { query: "option B", kind: "claim" })).hits.find(
    (row: { id: string }) => row.id === s.claim.id,
  );
  s.context.toolBindings = {
    knowledge_scribe: "conversations",
    knowledge_finish_conversation: () => 2000,
  };
  const dependent = await s.page("Retirement followup", "note", { dependencies: [s.claim.id] });
  const child = await s.page("Retirement checklist", "note", { dependencies: [dependent.id] });
  expect((await s.tool("knowledge_grep", { query: "Retirement", kind: "page" })).hits).toHaveLength(
    2,
  );
  const sessionKey = "agent:main:meeting-project-correction";
  const input = {
    sessionKey,
    through: 2000,
    lessons: [
      {
        kind: "decision",
        text: "Garden Pilot chose option C.",
        excerpt: "For Garden Pilot, we chose option C instead of option B.",
        replaces: [{ correctionRef: hit.correctionRef, quote: before.body }],
      },
    ],
  };
  const receipt = await s.tool("knowledge_finish_conversation", input);
  const retired = await s.detail(s.claim.id);
  expect(retired.lifecycle).toBe("superseded");
  expect(retired.metadata.source_page).toBe(s.meeting.id);
  const replacement = await s.detail(retired.metadata.superseded_by);
  expect(replacement.body).toBe("Garden Pilot chose option C.");
  expect(replacement.metadata.entities).toEqual([s.project.id]);
  expect(replacement.metadata.source_page).toBeUndefined();
  expect((await s.tool("knowledge_grep", { query: "Retirement", kind: "page" })).hits).toHaveLength(
    0,
  );
  expect(receipt.items.map((item: { key: string }) => item.key)).toEqual(["checkpoint", "lesson0"]);
  expect(receipt.impact).toMatchObject({
    total: 2,
    items: expect.arrayContaining([
      { id: dependent.id, title: "Retirement followup", kind: "page", direct: true },
      { id: child.id, title: "Retirement checklist", kind: "page", direct: false },
    ]),
  });
  expect((await s.tool("knowledge_finish_conversation", input)).impact).toEqual(receipt.impact);
  expect(
    await s.tool("knowledge_plan_conversations", {
      sources: [{ sessionKey, updatedAt: 2000 }],
    }),
  ).toMatchObject({ pending: [], covered: [{ sessionKey, through: 2000 }] });
});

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

it.each(["decision", "event"] as const)(
  "retains the verified correction passage when identical %s lessons share an outcome",
  async (kind) => {
    const s = await seeded(
      { claim_kind: kind, ...(kind === "event" ? { source_event: true } : {}) },
      kind === "event",
    );
    const [hit] = (await s.tool("knowledge_grep", { query: "option B", kind: "claim" })).hits;
    const { record: target } = await s.tool("knowledge_record", { id: hit.id, offset: 0 });
    const quote = target.text;
    expect(target.hash).toBe(s.claim.hash);
    expect(quote).toBe("Alex chose option B. <!-- project: path:/tmp/garden -->");
    const confirmed = "I approved option C instead of option B.";
    const lesson = { kind, text: "The team chose option C.", subject: "Garden Pilot" };
    s.context.toolBindings = {
      knowledge_scribe: "conversations",
      knowledge_finish_conversation: () => 2000,
    };
    const receipt = await s.tool("knowledge_finish_conversation", {
      sessionKey: "agent:main:materials",
      through: 2000,
      lessons: [
        { ...lesson, excerpt: "The supplier offered option C." },
        {
          ...lesson,
          excerpt: confirmed,
          replaces: [{ correctionRef: hit.correctionRef, quote }],
        },
      ],
    });
    const saved = receipt.items.filter((item: { key: string }) => item.key !== "checkpoint");
    expect(saved).toHaveLength(1);
    const current = await s.tool("knowledge_record", { id: saved[0].id, includeEvidence: true });
    expect(current.evidence[0].excerpt).toBe(confirmed);
    expect((await s.detail(hit.id)).metadata.superseded_by).toBe(saved[0].id);
    const metadata = (await s.detail(saved[0].id)).metadata;
    expect(metadata.entities).toEqual([s.project.id, s.person.id]);
    expect(metadata.source_page).toBeUndefined();
    expect(metadata.source_event).toBeUndefined();
    expect(metadata.occurred_at).toBeUndefined();
    if (kind === "event") {
      expect((await s.detail(hit.id)).metadata).toMatchObject({
        source_page: s.meeting.id,
        source_event: true,
        occurred_at: "2026-09-23",
      });
    }
    for (const scenario of [
      "requirements",
      "reordered",
      "shared",
      "hints",
      "saved-hints",
      "ordinary-hint",
      "saved-ordinary-hint",
      "saved-independent-hint",
      "saved-unhinted",
      "saved-unhinted-ordinary",
    ] as const) {
      const originals = [];
      const independentHint = scenario === "saved-independent-hint";
      const unhinted = scenario === "saved-unhinted" || scenario === "saved-unhinted-ordinary";
      const ordinaryHint =
        scenario === "ordinary-hint" ||
        scenario === "saved-ordinary-hint" ||
        independentHint ||
        scenario === "saved-unhinted-ordinary";
      const links: string[] =
        scenario === "saved-hints" || ordinaryHint || unhinted
          ? [s.project.id]
          : [s.project.id, s.person.id];
      const hinted = scenario === "hints" || scenario === "saved-hints" || ordinaryHint || unhinted;
      const text = "The team chose the " + scenario + " plan.";
      for (const index of ordinaryHint ? [0] : [0, 1]) {
        const ordered = index && scenario !== "requirements" ? links.toReversed() : links;
        originals.push(
          await s.saveClaim({
            title: "Another option B decision",
            body: quote,
            claim_kind: kind,
            entities: ordered,
            ...(scenario === "requirements"
              ? index
                ? { subject_hint: "Garden plan" }
                : {}
              : { dependencies: ordered }),
            ...(hinted && !unhinted
              ? { subject_hint: index ? "Exit signs" : "Entrance signs" }
              : {}),
          }),
        );
      }
      const existing =
        scenario === "saved-hints" ||
        scenario === "saved-ordinary-hint" ||
        independentHint ||
        unhinted
          ? await s.saveClaim({
              title: "Entrance signs outcome",
              body: text,
              claim_kind: kind,
              entities: links,
              dependencies: links,
              ...(unhinted
                ? {}
                : { subject_hint: independentHint ? "Exit signs" : "Entrance signs" }),
            })
          : undefined;
      const hits = (await s.tool("knowledge_grep", { query: "option B", kind: "claim" })).hits;
      const grouped = await s.tool("knowledge_finish_conversation", {
        sessionKey: "agent:main:" + scenario,
        through: 2000,
        lessons: [
          ...(existing && !independentHint && !unhinted
            ? [{ kind, text, subject: "Garden Pilot", excerpt: text }]
            : []),
          ...(ordinaryHint || scenario === "hints"
            ? [{ kind, text, subject: "Garden Pilot", about: "Exit signs", excerpt: text }]
            : []),
          ...originals.map((original, index) => ({
            kind,
            text,
            subject: index && scenario !== "shared" && !hinted ? "Alex Rivera" : "Garden Pilot",
            ...(unhinted ? { about: index ? "Exit signs" : "Entrance signs" } : {}),
            excerpt: "I approved the " + scenario + " plan instead of option B.",
            replaces: [
              {
                correctionRef: hits.find((row: { id: string }) => row.id === original.id)
                  .correctionRef,
                quote,
              },
            ],
          })),
        ],
      });
      expect(
        grouped.items.filter((item: { key: string }) => item.key !== "checkpoint"),
      ).toHaveLength(
        scenario === "requirements" ||
          scenario === "hints" ||
          scenario === "ordinary-hint" ||
          unhinted
          ? 2
          : 1,
      );
      if (ordinaryHint || unhinted) {
        const statements: { id: string }[] = (
          await s.tool("knowledge_grep", { query: text, kind: "claim" })
        ).hits;
        const exact = await Promise.all(statements.map((row: { id: string }) => s.detail(row.id)));
        const matching = exact.filter((record) => record.body === text);
        expect(matching).toHaveLength(unhinted ? 3 : 2);
        expect(
          matching
            .filter((record) => !unhinted || record.id !== existing!.id)
            .map((record) => record.metadata.subject_hint)
            .toSorted((a, b) => String(a).localeCompare(String(b))),
        ).toEqual(["Entrance signs", "Exit signs"]);
        if (independentHint) {
          expect(matching.find((record) => record.metadata.subject_hint === "Exit signs")?.id).toBe(
            existing!.id,
          );
        }
        expect(matching.every((record) => record.lifecycle === "active")).toBe(true);
        expect(
          await s.tool("knowledge_plan_conversations", {
            sources: [{ sessionKey: "agent:main:" + scenario, updatedAt: 2000 }],
          }),
        ).toMatchObject({
          pending: [],
          covered: [{ sessionKey: "agent:main:" + scenario, through: 2000 }],
        });
      }
      for (const [index, original] of originals.entries()) {
        const retired = await s.detail(original.id);
        expect(retired.lifecycle).toBe("superseded");
        const successor = await s.detail(retired.metadata.superseded_by);
        expect(successor.body).toBe(text);
        expect(successor.metadata.entities.toSorted()).toEqual(links.toSorted());
        expect(successor.metadata.subject_hint).toBe(
          hinted
            ? index
              ? "Exit signs"
              : "Entrance signs"
            : scenario === "requirements" && index
              ? "Garden plan"
              : undefined,
        );
        if (existing) {
          if (index || independentHint || unhinted) {
            expect(successor.id).not.toBe(existing.id);
          } else {
            expect(successor.id).toBe(existing.id);
          }
        }
        if (scenario !== "requirements") {
          expect(successor.metadata.dependencies.toSorted()).toEqual(links.toSorted());
        }
      }
      if (existing) {
        expect(await s.detail(existing.id)).toMatchObject({
          revision: existing.revision,
          hash: existing.hash,
          metadata: unhinted
            ? {}
            : { subject_hint: independentHint ? "Exit signs" : "Entrance signs" },
        });
        if (unhinted) {
          expect((await s.detail(existing.id)).metadata.subject_hint).toBeUndefined();
        }
      }
    }
  },
);

it.each(["self-successor", "inactive-reference"] as const)(
  "saves independent lessons when %s rejects a correction",
  async (mode) => {
    const s = await seeded({}, false);
    const before = await s.detail(s.claim.id);
    const hit = (await s.tool("knowledge_grep", { query: "option B", kind: "claim" })).hits.find(
      (row: { id: string }) => row.id === s.claim.id,
    );
    const text = mode === "self-successor" ? before.body : "Alex chose option C.";
    const preference = "Use clear labels.";
    const lessons: FinishConversationInput["lessons"] = [
      {
        kind: "decision",
        text,
        excerpt: text,
        subject: "Garden Pilot",
        replaces: [{ correctionRef: hit.correctionRef, quote: before.body }],
      },
    ];
    if (mode === "inactive-reference") {
      const dependent = await s.page("Decision follow-up", "note", { dependencies: [s.claim.id] });
      lessons.push({
        kind: "preference",
        text: "Use numbered captions.",
        excerpt: "Use numbered captions.",
        subject: dependent.id,
      });
    }
    lessons.push({ kind: "preference", text: preference, excerpt: preference });
    s.context.toolBindings = {
      knowledge_scribe: "conversations",
      knowledge_finish_conversation: () => 2000,
    };
    const sessionKey = "agent:main:" + mode;
    await expect(
      s.tool("knowledge_finish_conversation", { sessionKey, through: 2000, lessons }),
    ).rejects.toThrow(
      mode === "self-successor"
        ? "A correction must leave its replacement current."
        : "Batch reference unavailable or inactive in this scope.",
    );
    expect(await s.detail(s.claim.id)).toMatchObject({ lifecycle: "active", hash: before.hash });
    const learned = (await s.tool("knowledge_grep", { query: "clear labels", kind: "claim" })).hits;
    expect(learned).toHaveLength(1);
    expect((await s.detail(learned[0].id)).body).toBe(preference);
    expect(
      (await s.tool("knowledge_grep", { query: "captions", kind: "claim" })).hits,
    ).toHaveLength(0);
    expect(
      await s.tool("knowledge_plan_conversations", { sources: [{ sessionKey, updatedAt: 2000 }] }),
    ).toMatchObject({ pending: [sessionKey], covered: [] });
  },
);

it("keeps a promise linked through owner merging, rescheduling and delivery", async () => {
  const s = await seeded();
  const fields = {
    entities: [s.project.id, s.person.id],
    dependencies: [s.meeting.id],
    valid_until: "2099-01-01T00:00:00Z",
  };
  const owner = s.person.id;
  let targetId = (
    await s.saveClaim({
      ...fields,
      title: "Delivery",
      body: "Delivery by May 15.",
      claim_kind: "commitment",
      due_at: "2027-05-15",
      owner,
    })
  ).id;
  const mergedOwner = await s.page("Alex Rivera primary", "person");
  await s.write("knowledge_merge", {
    reason: "Both pages describe Alex",
    survivor: fence(mergedOwner),
    absorbed: fence(s.person),
  });
  const currentFields = { ...fields, entities: [s.project.id, mergedOwner.id] };
  s.context.toolBindings = {
    knowledge_scribe: "conversations",
    knowledge_finish_conversation: () => 2000,
  };
  const update = async (through: number, text: string, change: Record<string, string>) => {
    const hit = (await s.tool("knowledge_grep", { query: "Delivery", kind: "claim" })).hits.find(
      (row: { id: string }) => row.id === targetId,
    );
    const quote = (await s.detail(hit.id)).body;
    await s.tool("knowledge_finish_conversation", {
      sessionKey: "agent:main:delivery",
      through,
      lessons: [
        { ...change, text, excerpt: text, replaces: [{ correctionRef: hit.correctionRef, quote }] },
      ],
    });
    const successor = await s.detail((await s.detail(hit.id)).metadata.superseded_by);
    targetId = successor.id;
    return successor.metadata;
  };
  const moved = await update(1001, "Delivery by May 22.", {
    kind: "commitment",
    due_at: "2027-05-22",
  });
  expect(moved).toMatchObject({ ...currentFields, owner: mergedOwner.id, due_at: "2027-05-22" });
  const deliverySource = await s.attach("Delivery completed.", "Delivery update");
  const existingDelivery = await s.saveClaim({
    ...currentFields,
    title: "Delivery completed",
    body: "Delivery completed.",
    claim_kind: "event",
    attribution: "Delivery update",
    evidence: [{ ...deliverySource, start_line: 1, end_line: 1 }],
  });
  const sent = await update(2000, "Delivery completed.", {
    kind: "event",
    subject: "Garden Pilot",
  });
  expect(sent).toMatchObject(currentFields);
  expect(targetId).toBe(existingDelivery.id);
  expect(
    (await s.tool("knowledge_grep", { query: "Delivery completed", kind: "claim" })).hits.map(
      (hit: { id: string }) => hit.id,
    ),
  ).toEqual([existingDelivery.id]);
  expect(sent.owner).toBeUndefined();
  expect(sent.due_at).toBeUndefined();

  for (const [index, missing] of ["subjects", "dependencies", "hint"].entries()) {
    const promised = "Alex will deliver drawing set " + index + ".";
    const completed = "Alex delivered drawing set " + index + ".";
    const hint = "Drawing set " + index;
    const source = await s.attach(promised + "\n" + completed, "Delivery chat");
    const preserved = {
      entities: currentFields.entities,
      dependencies: [s.meeting.id],
      subject_hint: hint,
    };
    const promise = await s.saveClaim({
      ...preserved,
      title: hint,
      body: promised,
      claim_kind: "commitment",
      attribution: "Delivery chat",
      evidence: [{ ...source, start_line: 1, end_line: 1 }],
    });
    const incomplete = await s.saveClaim({
      title: "Drawings delivered",
      body: completed,
      claim_kind: "event",
      entities: missing === "subjects" ? [s.project.id] : preserved.entities,
      dependencies: missing === "dependencies" ? [s.project.id] : preserved.dependencies,
      ...(missing === "hint" ? {} : { subject_hint: hint }),
      attribution: "Delivery chat",
      evidence: [{ ...source, start_line: 2, end_line: 2 }],
    });
    const hit = (await s.tool("knowledge_grep", { query: promised, kind: "claim" })).hits.find(
      (row: { id: string }) => row.id === promise.id,
    );
    const sessionKey = "agent:main:drawings-" + index;
    await s.tool("knowledge_finish_conversation", {
      sessionKey,
      through: 2000,
      lessons: [
        { kind: "event", text: completed, excerpt: completed, subject: "Garden Pilot" },
        {
          kind: "event",
          text: completed,
          excerpt: completed,
          subject: "Garden Pilot",
          replaces: [{ correctionRef: hit.correctionRef, quote: promised }],
        },
      ],
    });
    const retired = await s.detail(promise.id);
    expect(retired.lifecycle).toBe("superseded");
    expect(retired.metadata.superseded_by).not.toBe(incomplete.id);
    expect(await s.detail(retired.metadata.superseded_by)).toMatchObject({
      lifecycle: "active",
      body: completed,
      metadata: preserved,
    });
    expect(await s.detail(incomplete.id)).toMatchObject({
      lifecycle: "active",
      hash: incomplete.hash,
      revision: incomplete.revision,
    });
    expect(
      await s.tool("knowledge_plan_conversations", { sources: [{ sessionKey, updatedAt: 2000 }] }),
    ).toMatchObject({ pending: [], covered: [{ sessionKey, through: 2000 }] });
  }

  const otherOwner = await s.page("Bea Chen", "person");
  const assignments: { owner: string; dependencies: string[] }[] = [
    { owner: mergedOwner.id, dependencies: [s.meeting.id] },
    { owner: otherOwner.id, dependencies: [otherOwner.id] },
  ];
  const schedule = await s.attach("Delivery by May 15.\nDelivery by May 22.", "Parallel schedule");
  const promises: { id: string }[] = [];
  for (const assignment of assignments) {
    promises.push(
      await s.saveClaim({
        ...assignment,
        title: "Parallel delivery",
        body: "Delivery by May 15.",
        claim_kind: "commitment",
        due_at: "2027-05-15",
        entities: [s.project.id],
        attribution: "Parallel schedule",
        evidence: [{ ...schedule, start_line: 1, end_line: 1 }],
      }),
    );
  }
  const scheduled = (await s.tool("knowledge_grep", { query: "Delivery", kind: "claim" })).hits;
  await s.tool("knowledge_finish_conversation", {
    sessionKey: "agent:main:parallel-deliveries",
    through: 2000,
    lessons: promises.map(({ id }) => ({
      kind: "commitment",
      text: "Delivery by May 22.",
      excerpt: "Delivery by May 22.",
      subject: "Garden Pilot",
      due_at: "2027-05-22",
      replaces: [
        {
          correctionRef: scheduled.find((row: { id: string }) => row.id === id).correctionRef,
          quote: "Delivery by May 15.",
        },
      ],
    })),
  });
  const successors: string[] = [];
  for (const [index, promise] of promises.entries()) {
    const retired = await s.detail(promise.id);
    expect(retired.lifecycle).toBe("superseded");
    successors.push(retired.metadata.superseded_by);
    expect((await s.detail(retired.metadata.superseded_by)).metadata).toMatchObject({
      ...assignments[index],
      due_at: "2027-05-22",
      entities: [s.project.id],
    });
  }
  expect(new Set(successors).size).toBe(2);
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
