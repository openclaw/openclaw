import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { HASH_PREFIX_CHARS, hashMatches } from "./hash-fence.js";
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

it("exposes Scribe tools directly without changing ordinary tool placement", async () => {
  const t = await registered();
  const mode = (name: string) =>
    t.registeredTools().find((tool) => tool.name === name)?.catalogMode;
  expect(mode("knowledge_status")).toBeUndefined();
  t.context.toolBindings = { knowledge_scribe: "memory" };
  const fileOnly = t.registeredTools().map((tool) => tool.name);
  for (const [scribe, checkpoint] of [
    ["memory", "knowledge_memory_import_progress"],
    [{ kind: "memory", sources: ["daily-notes"] }, "knowledge_memory_import_progress"],
    ["conversations", "knowledge_finish_conversation"],
  ] as const) {
    t.context.toolBindings = { knowledge_scribe: scribe };
    expect(mode("knowledge_status")).toBe("direct-only");
    expect(mode(checkpoint)).toBe("direct-only");
    if (typeof scribe === "object") {
      const writers = [
        "knowledge_remember",
        "knowledge_create_claim",
        "knowledge_publish_batch",
        "knowledge_scribe_checkpoint",
      ];
      expect(fileOnly).toEqual(expect.arrayContaining(writers));
      expect(t.registeredTools().map((tool) => tool.name)).toEqual(
        fileOnly.filter((name) => !writers.includes(name)),
      );
    }
  }
  t.context.toolBindings = {};
  expect(mode("knowledge_status")).toBeUndefined();
});

function selectDiary(fixture: Awaited<ReturnType<typeof registered>>) {
  const { f, context, tool } = fixture;
  const checkpoints = new Map<string, string>();
  context.workspaceDir = f.stateRoot;
  context.toolBindings = { knowledge_scribe: { kind: "memory", sources: ["dreams", "memory-md"] } };
  Object.assign(f.api.runtime.state, {
    openKeyedStoreV2: () => ({
      lookup: checkpoints.get.bind(checkpoints),
      register: checkpoints.set.bind(checkpoints),
      lookupMany: (keys: string[]) =>
        keys.map((key) => ({ ok: true, value: checkpoints.get(key) })),
    }),
  });
  const progress = (args: Record<string, unknown>) =>
    tool("knowledge_memory_import_progress", args);
  return { ...fixture, checkpoints, progress, diaryPath: path.join(f.stateRoot, "DREAMS.md") };
}

it("rechecks only legacy diary checkpoints and verifies hashless observations before writing", async () => {
  const { f, context, checkpoints, progress, diaryPath, tool } = selectDiary(await registered());
  const observation = "Copper labels seemed clearer.";
  const diary = {
    path: "DREAMS.md",
    sha256: createHash("sha256").update(observation).digest("hex"),
  };
  const note = { path: "MEMORY.md", sha256: createHash("sha256").update("Note.").digest("hex") };
  writeFileSync(diaryPath, observation);
  writeFileSync(path.join(f.stateRoot, note.path), "Note.");
  const selected = context.toolBindings;
  context.toolBindings = { knowledge_scribe: "memory" };
  for (const file of [diary, note]) {
    await progress({ operation: "complete", file });
  }
  context.toolBindings = selected;
  const check = () => progress({ operation: "check", files: [diary, note] });
  expect((await check()).completed).toEqual([note.path]);
  const save = { operation: "record_observation", about: "Copper labels", observation };
  const prior = new Map(checkpoints);
  context.sandboxed = true;
  await expect(progress(save)).rejects.toThrow(/cannot be verified/);
  expect(
    await progress({
      operation: "save",
      file: { path: note.path },
      result: { excerpt: "Note.", items: [{ kind: "fact", text: "Note." }] },
    }),
  ).toMatchObject({ saved: 1, completed: [] });
  expect(checkpoints).toEqual(prior);
  expect(
    (await tool("knowledge_grep", { query: "Copper labels", kind: "claim" })).hits,
  ).toHaveLength(0);
  context.sandboxed = false;
  expect((await progress(save)).saved).toBe(1);
  const empty = await progress({
    operation: "no_grounded_observations",
    sha256: diary.sha256,
    reason: "No further items.",
  });
  expect(empty).toMatchObject({
    completed: [],
    nextAction: expect.stringContaining("already has a saved observation"),
  });
  expect((await check()).completed).toEqual([note.path]);
  expect((await progress({ ...save, sha256: diary.sha256 })).alreadyKnown).toBe(1);
  expect((await check()).completed).toEqual([diary.path, note.path]);
});

it("keeps a rejected diary quotation pending until the source wording is verified", async () => {
  const { diaryPath, progress } = selectDiary(await registered());
  const observation = "Yesterday’s logs said the west sensor seemed less responsive.";
  writeFileSync(diaryPath, observation);
  const check = () => progress({ operation: "check" });
  const { sha256 } = (await check()).files[0];
  const save = { operation: "record_observation", about: "west sensor", sha256 };
  await expect(progress({ ...save, observation: observation.replace("’", "'") })).rejects.toThrow(
    "does not occur",
  );
  expect((await check()).completed).toEqual([]);
  await expect(
    progress({
      operation: "no_grounded_observations",
      sha256,
      reason: "Could not verify the quote.",
    }),
  ).rejects.toThrow("leave the diary pending");
  expect((await check()).completed).toEqual([]);
  expect(await progress({ ...save, observation })).toMatchObject({
    saved: 1,
    completed: ["DREAMS.md"],
  });
});

it("finishes from one sandbox snapshot when the source path disappears after opening", async () => {
  const { context, progress } = selectDiary(await registered());
  const observation = "The west gate stuck.";
  const source = observation.padEnd(256 * 1024);
  const opened = { code: 0, stdout: Buffer.from(source).toString("base64"), stderr: "" };
  const replies = [opened];
  context.sandboxed = true;
  context.sandbox = {
    workspaceDir: "/workspace",
    installedSkillRoots: {},
    run: async () => replies.shift() ?? { code: 3, stdout: "", stderr: "" },
  };
  expect(
    await progress({
      operation: "record_observation",
      about: "west gate",
      observation,
      sha256: createHash("sha256").update(source).digest("hex"),
    }),
  ).toMatchObject({ saved: 1, completed: ["DREAMS.md"] });
});

it("recognizes a legacy diary claim and preserves its withdrawal after upgrade", async () => {
  const fixture = await registered();
  const { f, write, attach, tool, ui } = fixture;
  const text = "Amber labels seemed clearer at dusk.";
  const original = `# Diary\n${text}\n`;
  const legacy = await write("knowledge_create_claim", {
    expectedOntologyFingerprint: (await ui("ontology", {})).fingerprint,
    title: "Label visibility",
    body: "The amber labels were more legible in the evening.",
    claim_kind: "fact",
    assertion_origin: "user_belief",
    attribution: "Diary entry",
    evidence: [await attach(original, "Dream diary", "DREAMS.md")],
  });
  const { progress, diaryPath } = selectDiary(fixture);
  writeFileSync(diaryPath, original);
  const save = () =>
    progress({
      operation: "record_observation",
      about: "Amber labels",
      observation: text,
    });
  await new KnowledgeStorage(f.config).withdraw(
    { requestId: randomUUID(), ...fence(legacy), reason: "Retire the observation." },
    accessFor(toolContext(f.api, "research"), true),
    "agent",
  );
  writeFileSync(diaryPath, original + "More context.\n");
  expect((await save()).alreadyKnown).toBe(1);
  expect(
    (await tool("knowledge_grep", { query: "Amber labels", kind: "claim" })).hits,
  ).toHaveLength(0);
});

it.each(["whole diary", "line range", "expanded later line", "appended entry"] as const)(
  "resolves two dated occurrences only with a specific legacy citation (%s)",
  async (scope) => {
    const ambiguous = scope === "whole diary";
    const fixture = await registered();
    const observation = "The gate stuck during rehearsal.";
    const later =
      scope === "expanded later line" || scope === "appended entry"
        ? observation + " This time the backup opened."
        : observation;
    const newline = scope === "expanded later line" ? "\r\n" : "\n";
    const entries = [observation, later].map((text, index) => {
      const heading = `*December ${index + 1}, 2026*`;
      const start =
        scope === "appended entry" && index === 0
          ? `\uFEFF${heading}`
          : ["---", "", heading].join(newline);
      return [start, "", text].join(newline);
    });
    const preface = scope === "expanded later line" ? "é".repeat(17_000) + newline : "";
    const diary = preface + entries.join(newline + newline);
    const firstAssertionLine = preface ? 6 : 5;
    const citation = await fixture.attach(
      scope === "appended entry" ? entries[0]! : diary,
      "Dream diary",
      "DREAMS.md",
    );
    await fixture.write("knowledge_create_claim", {
      expectedOntologyFingerprint: (await fixture.ui("ontology", {})).fingerprint,
      title: "Gate rehearsal",
      body: observation,
      claim_kind: "fact",
      assertion_origin: "agent_inference",
      attribution: "Dream diary",
      evidence: [
        ambiguous || scope === "appended entry"
          ? citation
          : { ...citation, start_line: firstAssertionLine, end_line: firstAssertionLine },
      ],
    });
    const { progress, diaryPath, tool } = selectDiary(fixture);
    const extra = "The chime sounded twice.";
    const current = ambiguous ? diary + "\n\n---\n\n*December 3, 2026*\n\n" + extra : diary;
    writeFileSync(diaryPath, current);
    const sha256 = createHash("sha256").update(current).digest("hex");
    for (const [i, excerpt] of entries.entries()) {
      const result = progress({
        operation: "record_observation",
        about: "gate",
        observation: i === 0 ? observation : later,
        excerpt,
        ...(i === 1 && { sha256 }),
      });
      if (!ambiguous) {
        expect((await result).saved).toBe(i);
      } else {
        await expect(result).rejects.toThrow(/citation.*(ambiguous|identify|more than one)/i);
      }
    }
    if (ambiguous) {
      const pending = /citation.*identify/i;
      await expect(
        progress({ operation: "record_observation", about: "chime", observation: extra, sha256 }),
      ).rejects.toThrow(pending);
      await expect(
        progress({ operation: "no_grounded_observations", reason: "No further items.", sha256 }),
      ).rejects.toThrow(pending);
    }
    expect(
      (await progress({ operation: "check", files: [{ path: "DREAMS.md" }] })).completed,
    ).toEqual(ambiguous ? [] : ["DREAMS.md"]);
    expect(
      (await tool("knowledge_grep", { query: "gate stuck", kind: "claim" })).hits,
    ).toHaveLength(ambiguous ? 1 : 2);
  },
);

it("keeps an expanded journaled observation pending until the additional finding is saved", async () => {
  const { diaryPath, progress, tool } = selectDiary(await registered());
  const first = "The gate stuck during rehearsal.";
  const second = "The gate opened smoothly during testing.";
  const both = `${first} ${second}`;
  writeFileSync(diaryPath, both);
  const check = () => progress({ operation: "check" });
  const { sha256 } = (await check()).files[0];
  const save = { operation: "record_observation", about: "gate" };
  expect((await progress({ ...save, observation: first })).saved).toBe(1);
  await expect(progress({ ...save, observation: both, sha256 })).rejects.toThrow(
    /additional finding/,
  );
  expect((await check()).completed).toEqual([]);
  expect(await progress({ ...save, observation: second, sha256 })).toMatchObject({
    saved: 1,
    completed: ["DREAMS.md"],
  });
  expect((await tool("knowledge_grep", { query: "gate", kind: "claim" })).hits).toHaveLength(2);
});

it.each([true, false])(
  "preserves distinct observations in one legacy paragraph (verbatim: %s)",
  async (verbatim) => {
    const t = await registered();
    const first = "The gate stuck during rehearsal.";
    const second = "The gate opened smoothly during testing.";
    const diary = `${first} ${second}`;
    await t.write("knowledge_create_claim", {
      expectedOntologyFingerprint: (await t.ui("ontology", {})).fingerprint,
      title: "Gate rehearsal",
      body: verbatim ? first : "There was trouble opening the gate at rehearsal.",
      claim_kind: "fact",
      assertion_origin: "agent_inference",
      attribution: "Dream diary",
      evidence: [await t.attach(diary, "Dream diary", "DREAMS.md")],
    });
    const { progress, diaryPath, tool } = selectDiary(t);
    writeFileSync(diaryPath, diary);
    const sha256 = createHash("sha256").update(diary).digest("hex");
    const save = { operation: "record_observation", about: "gate" };
    if (verbatim) {
      expect((await progress({ ...save, observation: first })).alreadyKnown).toBe(1);
      expect(await progress({ ...save, observation: second, sha256 })).toMatchObject({
        saved: 1,
        completed: ["DREAMS.md"],
      });
      expect((await tool("knowledge_grep", { query: "gate", kind: "claim" })).hits).toHaveLength(2);
    } else {
      await expect(progress({ ...save, observation: second, sha256 })).rejects.toThrow(
        /retained diary citation/,
      );
      await expect(
        progress({ operation: "no_grounded_observations", reason: "Nothing else.", sha256 }),
      ).rejects.toThrow(/retained diary citation/);
      expect((await progress({ operation: "check" })).completed).toEqual([]);
    }
  },
);

it("lists a selected diary while an unrelated note publication awaits recovery", async () => {
  const { f, progress, diaryPath } = selectDiary(await registered());
  writeFileSync(diaryPath, "No entries.");
  writeFileSync(path.join(f.stateRoot, "MEMORY.md"), "A note.");
  const access = accessFor(toolContext(f.api), true);
  const writer = new KnowledgeStorage(f.config, undefined, (stage) => {
    if (stage === "after-accept") {
      throw new Error("Interrupted ordinary note");
    }
  });
  const note = {
    requestId: randomUUID(),
    attribution: "MEMORY.md",
    excerpt: "A note.",
    items: [{ kind: "fact" as const, text: "A note." }],
  };
  await expect(writer.remember(note, access, "agent")).rejects.toThrow("Interrupted ordinary note");
  const inventory = await progress({ operation: "check" });
  expect(inventory.files.map((file: { path: string }) => file.path)).toEqual([
    "DREAMS.md",
    "MEMORY.md",
  ]);
  expect(writer.mutation(access, note.requestId).receipt?.state).toBe("accepted");
  expect((await writer.remember(note, access, "agent")).receipt?.state).toBe("published");
});

it("replays a month-dated observation across subject phrases, quote widths and withdrawal", async () => {
  const { diaryPath, progress, tool, write } = selectDiary(await registered());
  const observation = "The west gate stuck during rehearsal.";
  const first = `---\n\n*December 1, 2026*\n\n${observation}`;
  const second = first.replace("December 1", "December 2");
  const full = first + "\n\n" + "Supporting notes. ".repeat(1000);
  writeFileSync(diaryPath, full);
  const save = (excerpt: string, quote = observation, about = "west gate") =>
    progress({
      operation: "record_observation",
      observation: quote,
      about,
      excerpt,
      occurred_at: "2026-12",
    });
  const search = () => tool("knowledge_grep", { query: "gate stuck", kind: "claim" });
  await expect(
    progress({
      operation: "record_observation",
      about: "December 1, 2026",
      observation,
      excerpt: first,
    }),
  ).rejects.toThrow(/date heading/);
  expect((await save(first)).saved).toBe(1);
  const { hits } = await search();
  expect(hits).toHaveLength(1);
  expect((await save(observation, observation, "The west gate")).alreadyKnown).toBe(1);
  expect((await save(observation, "gate stuck")).alreadyKnown).toBe(1);
  expect((await search()).hits).toEqual(hits);
  await write("knowledge_withdraw", { ...fence(hits[0]), reason: "Retire this observation." });
  expect(
    await progress({
      operation: "record_observation",
      observation,
      about: "gate",
      sha256: createHash("sha256").update(full).digest("hex"),
    }),
  ).toMatchObject({ alreadyKnown: 1, completed: ["DREAMS.md"] });
  expect((await search()).hits).toHaveLength(0);
  writeFileSync(
    diaryPath,
    full.replace(observation, "## Rehearsal notes\nAn extra detail.\n" + observation) +
      "\nOne more detail.",
  );
  expect((await save(observation)).alreadyKnown).toBe(1);
  expect((await search()).hits).toHaveLength(0);
  writeFileSync(diaryPath, [full, second].join("\n\n"));
  await expect(save(observation)).rejects.toThrow(/more than once/);
  expect((await save(first)).alreadyKnown).toBe(1);
  expect((await save(second)).saved).toBe(1);
  expect((await search()).hits).toHaveLength(1);
});

it.each([true, false])(
  "keeps identical diary observations on distinct subjects (linked: %s)",
  async (linked) => {
    const { diaryPath, checkpoints, progress, write, tool } = selectDiary(await registered());
    const subjects = ["Birch", "Cedar"];
    const observation = "It seemed delayed.";
    const passages = subjects.map((subject) => `${subject}: ${observation}`);
    const diary = passages.join("\n");
    const file = { path: "DREAMS.md", sha256: createHash("sha256").update(diary).digest("hex") };
    if (linked) {
      for (const title of subjects) {
        await write("knowledge_save_page", { type: "project", title, body: "Project notes." });
      }
    }
    writeFileSync(diaryPath, diary);
    for (const [i, about] of subjects.entries()) {
      const result = await progress({
        operation: "record_observation",
        ...(i === 0 ? {} : { sha256: file.sha256 }),
        about,
        observation,
        excerpt: passages[i],
      });
      expect(result.saved).toBe(1);
    }
    expect([...checkpoints.values()]).toEqual([file.sha256]);
    const { hits } = await tool("knowledge_grep", { query: observation, kind: "claim" });
    expect(hits).toHaveLength(2);
    const remaining = new Set(subjects);
    for (const hit of hits) {
      const { record, evidence } = await tool("knowledge_record", {
        id: hit.id,
        includeEvidence: true,
      });
      expect(remaining.delete(record.subjectHint)).toBe(true);
      if (linked) {
        expect(record.about.map((page: { title: string }) => page.title)).toEqual([
          record.subjectHint,
        ]);
      }
      expect(evidence.map((citation: { excerpt: string }) => citation.excerpt)).toEqual([
        `${record.subjectHint}: ${observation}`,
      ]);
    }
  },
);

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

it("distinguishes redelivery, receipt replay and a fresh save after withdrawal", async () => {
  const { call, tool, context } = await registered();
  const input = {
    attribution: "Planning",
    excerpt: "Meet Tuesday.",
    items: [{ kind: "fact", text: "Meet Tuesday." }],
  };
  const save = async (callId: string, extra = {}) =>
    (await call("knowledge_remember", { ...input, ...extra }, callId)).value;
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
  const { tool, write } = await registered();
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
    const { f, tool } = await registered(flush ? { flushId: "interrupted-save" } : undefined);
    const requestId = randomUUID();
    const text = "The workshop opened.";
    const input = {
      requestId,
      attribution: "Minutes",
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
    const { tool } = await registered({ flushId: "compaction-1" });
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
    // A local Git checkpoint appears only when it needs attention.
    expect(git === undefined || git.state !== "committed").toBe(true);
  }
  // The targeted recovery tool keeps the complete receipt.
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
  // Operators and the Control UI always get the complete status.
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
  // The Control UI keeps its complete view through its own operation.
  const full = await s.ui("connections_detail", {
    id: s.project.id,
    view: "full",
    includeCards: true,
  });
  const claim = full.connections.find((c: any) => c.record.id === s.claim.id);
  expect(claim.record).toMatchObject({ path: expect.any(String), card: { hash: s.claim.hash } });
  expect(full.snapshot).toMatch(/^[a-f0-9]{64}$/);
  // A two-row page carries the snapshot needed to compare the next page.
  const paged = await s.tool("knowledge_connections", { id: s.project.id, limit: 1 });
  expect(paged).toMatchObject({ nextOffset: 1, snapshot: full.snapshot });
  // The last page still carries it, so a change between pages is detectable.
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
  // Verified citations omit the flag; only an unverified one says so.
  expect(evidence.evidence[0]).toMatchObject({
    path: s.evidence.path,
    excerpt: expect.any(String),
  });
  expect(evidence.evidence[0].verified).toBeUndefined();
  // Agent inputs select data only; presentation options belong to the Control UI.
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
  expect(claimHit.title).toBeUndefined();
  expect(claimHit.snippet).not.toContain("<!--");
  expect(Object.keys(grep).toSorted()).toEqual(["hits", "resultCount", "total"]);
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
  // The superseded hash no longer fences the page.
  await expect(edit(prefix(s.person.hash), 2)).rejects.toThrow(/Edit conflict/);
  // A list row's hash fences annotate and withdraw directly.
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
  await expect(
    s.write("knowledge_correct", {
      ...fence(s.claim),
      expectedOntologyFingerprint: s.status.ontologyFingerprint,
      reason: "User corrected the decision",
      replacement: { kind: "claim", ...item.input },
    }),
  ).rejects.toThrow("Invalid correction input: /replacement/evidence");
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
