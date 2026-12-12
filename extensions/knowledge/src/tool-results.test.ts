import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createPluginStateKeyedStoreV2ForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { expect, it } from "vitest";
import { verifyDiaryBatch } from "./diary-passage.js";
import { HASH_PREFIX_CHARS, hashMatches } from "./hash-fence.js";
import { KnowledgeStorage } from "./storage.js";
import { accessFor, plainAccess, toolContext } from "./test-support.js";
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
  t.context.toolBindings = { knowledge_scribe: "memory" };
  const fileOnly = t.registeredTools().map((tool) => tool.name);
  for (const [scribe, checkpoint] of [
    ["memory", "knowledge_memory_import_progress"],
    [{ kind: "memory", sources: ["dreams"] }, "knowledge_memory_import_progress"],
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
  context.workspaceDir = f.stateRoot;
  context.toolBindings = { knowledge_scribe: { kind: "memory", sources: ["dreams", "memory-md"] } };
  f.api.runtime.state.openKeyedStoreV2 = <T>(
    ...[options, authority]: Parameters<typeof f.api.runtime.state.openKeyedStoreV2<T>>
  ) =>
    createPluginStateKeyedStoreV2ForTests<T>(
      "knowledge",
      {
        ...options,
        env: { ...process.env, OPENCLAW_STATE_DIR: f.stateRoot },
      },
      expectDefined(authority, "selected import store authority"),
    );
  const progress = (args: Record<string, unknown>) =>
    tool("knowledge_memory_import_progress", args);
  return { ...fixture, progress, diaryPath: path.join(f.stateRoot, "DREAMS.md") };
}

function diaryReview(
  sha256: string | undefined,
  ...entries: { entry: number; observations: { quote: string; excerpt?: string }[] }[]
) {
  return {
    operation: sha256 ? "complete" : "save",
    file: { path: "DREAMS.md", ...(sha256 && { sha256 }) },
    result: { entries },
  };
}
const review = (entry: number, ...quotes: string[]) => ({
  entry,
  observations: quotes.map((quote) => ({ quote })),
});
const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");

it("skips released file hashes and verifies changed or hashless selected diaries", async () => {
  const { f, context, progress, diaryPath } = selectDiary(await registered());
  const raw = "No entries.",
    file = { path: "DREAMS.md", sha256: sha(raw) };
  writeFileSync(diaryPath, raw);
  const bindings = context.toolBindings;
  context.toolBindings = { knowledge_scribe: "memory" };
  await progress({ operation: "complete", file });
  context.toolBindings = bindings;
  expect((await progress({ operation: "check" })).completed).toContain(file.path);
  const changed = "The gate stuck.";
  writeFileSync(diaryPath, changed);
  expect((await progress({ operation: "check" })).completed).toEqual([]);
  context.sandboxed = true;
  await expect(progress(diaryReview(undefined, review(1, changed)))).rejects.toThrow(
    /cannot be verified/,
  );
  writeFileSync(path.join(f.stateRoot, "MEMORY.md"), "A note.");
  expect(
    await progress({
      operation: "save",
      file: { path: "MEMORY.md" },
      result: { excerpt: "A note.", items: [{ kind: "fact", text: "A note." }] },
    }),
  ).toMatchObject({ saved: 1, completed: [] });
  context.sandboxed = false;
  expect(await progress(diaryReview(undefined, review(1, changed)))).toMatchObject({
    saved: 1,
    completed: [],
  });
  await expect(progress(diaryReview(sha(changed), review(1)))).rejects.toThrow(
    /previously saved quote/i,
  );
  expect(await progress(diaryReview(sha(changed), review(1, changed)))).toMatchObject({
    alreadyKnown: 1,
    completed: [file.path],
  });
  writeFileSync(diaryPath, raw);
  await expect(progress({ operation: "complete", file })).rejects.toThrow(
    /entries.*noGroundedObservations/,
  );
  expect(
    await progress({
      operation: "complete",
      file,
      result: { noGroundedObservations: "No entries." },
    }),
  ).toMatchObject({ completed: [file.path], noGroundedObservations: "No entries." });
});

it("rejects a whole group before publishing and accepts the corrected quote", async () => {
  const { diaryPath, progress, tool } = selectDiary(await registered());
  const a = "The pump held.",
    b = "The west gate jammed.",
    source = `*December 1, 2026*\n${a}\n${b}\n---\n*December 2, 2026*\nNo news.`;
  writeFileSync(diaryPath, source);
  await expect(
    progress(diaryReview(sha(source), review(1, a, "The west gate jamemd."), review(2))),
  ).rejects.toThrow(/exact quote/);
  await expect(progress(diaryReview(sha(source), review(1, a), review(2, b)))).rejects.toThrow(
    /entry 1 of 2, beginning on line 2/,
  );
  expect((await progress({ operation: "check" })).completed).toEqual([]);
  expect((await tool("knowledge_grep", { query: a, kind: "claim" })).hits).toHaveLength(0);
  expect(await progress(diaryReview(sha(source), review(1, a, b), review(2)))).toMatchObject({
    saved: 2,
    completed: ["DREAMS.md"],
  });
});

it("requires the missing dated entry even when a later entry repeats the words", async () => {
  const { diaryPath, progress } = selectDiary(await registered());
  const quote = "The gate rattled.",
    source = `*December 1, 2026*\n${quote}\n---\n*December 2, 2026*\n${quote}`;
  writeFileSync(diaryPath, source);
  await expect(
    progress(diaryReview(sha(source), review(1, quote + " Extra words."), review(2, quote))),
  ).rejects.toThrow(/Entry 1/);
  await expect(progress(diaryReview(sha(source), review(2, quote)))).rejects.toThrow(
    /Entry 1 is missing/,
  );
  expect((await progress({ operation: "check" })).completed).toEqual([]);
  expect(
    await progress(diaryReview(sha(source), review(1, quote), review(2, quote))),
  ).toMatchObject({ saved: 2, completed: ["DREAMS.md"] });
});

it("uses all retained legacy citations and preserves withdrawals and distinct dated occurrences", async () => {
  const fixture = await registered();
  const { write, attach, ui, tool } = fixture;
  const quote = "The gate stuck.",
    original = "*December 1, 2026*\n" + quote;
  const evidence = [
    { ...(await attach(original, "Dream diary", "DREAMS.md")), start_line: 2, end_line: 2 },
    await attach("Drill minutes.", "Minutes"),
  ];
  const common = {
    title: quote,
    body: quote,
    assertion_origin: "user_belief",
    attribution: "Dream diary",
    evidence,
    expectedOntologyFingerprint: (await ui("ontology", {})).fingerprint,
  };
  const fact = await write("knowledge_create_claim", { ...common, claim_kind: "fact" });
  const pref = await write("knowledge_create_claim", { ...common, claim_kind: "preference" });
  await write("knowledge_withdraw", { ...fence(pref), reason: "Withdraw the preference." });
  const { diaryPath, progress } = selectDiary(fixture);
  const later = original + "\n---\n*December 2, 2026*\n" + quote;
  writeFileSync(diaryPath, later);
  expect(await progress(diaryReview(undefined, review(1, quote)))).toMatchObject({
    alreadyKnown: 1,
  });
  await write("knowledge_withdraw", { ...fence(fact), reason: "Withdraw the fact." });
  expect(await progress(diaryReview(sha(later), review(1, quote), review(2, quote)))).toMatchObject(
    { saved: 1, alreadyKnown: 1, completed: ["DREAMS.md"] },
  );
  const ids = (await tool("knowledge_grep", { query: quote, kind: "claim" })).hits.map(
    (hit: { id: string }) => hit.id,
  );
  expect(ids).toHaveLength(1);
  expect(ids).not.toContain(fact.id);
  expect(ids).not.toContain(pref.id);
});

it("keeps ambiguous month labels as separate entries without guessing the month", () => {
  const quote = "The gate stuck.";
  const source = `*Ju 1, 2026*\n${quote}\n*Ju 2, 2026*\n${quote}`;
  const batch = verifyDiaryBatch(source, sha(source), [review(1, quote), review(2, quote)], true);
  expect(batch.entries.map((entry) => entry.heading)).toEqual(["Ju 1, 2026", "Ju 2, 2026"]);
});

it("distinguishes a dated backfill from an identical timed entry on the same day", async () => {
  const { diaryPath, progress } = selectDiary(await registered());
  const quote = "The gate stuck.";
  const original = "*December 1, 2026*\n" + quote;
  writeFileSync(diaryPath, original);
  await progress(diaryReview(undefined, review(1, quote)));
  const appended = original + "\n---\n*December 1, 2026 at 8:00 AM UTC*\n" + quote;
  writeFileSync(diaryPath, appended);
  expect(
    await progress(diaryReview(sha(appended), review(1, quote), review(2, quote))),
  ).toMatchObject({
    saved: 1,
    alreadyKnown: 1,
    completed: ["DREAMS.md"],
  });
});

it.each([
  ["8:00 AM UTC", "08", "09"],
  ["8:00 AM HST", "18", "19"],
  ["9:00 AM AKST", "18", "19"],
  ["2:00 PM AST", "18", "19"],
])(
  "preserves a withdrawal across abbreviated month and ISO headings (%s)",
  async (time, hour, laterHour) => {
    const { diaryPath, progress, tool, write } = selectDiary(await registered());
    const quote = "The west gate stuck during rehearsal.";
    writeFileSync(diaryPath, `*December 1, 2026 at ${time}*\n` + quote);
    await progress(diaryReview(undefined, review(1, quote)));
    const [claim] = (await tool("knowledge_grep", { query: "west gate", kind: "claim" })).hits;
    await write("knowledge_withdraw", { ...fence(claim), reason: "Retire this observation." });
    const abbreviated = `*Dec 1, 2026, ${time}*\n` + quote;
    const source = `*2026-12-01T${hour}:00:00Z*\n` + quote;
    for (const version of [abbreviated, source]) {
      writeFileSync(diaryPath, version);
      expect(await progress(diaryReview(sha(version), review(1, quote)))).toMatchObject({
        saved: 0,
        alreadyKnown: 1,
        completed: ["DREAMS.md"],
      });
    }
    const later = source + `\n*2026-12-01T${laterHour}:00:00Z*\n` + quote;
    writeFileSync(diaryPath, later);
    expect(
      await progress(diaryReview(sha(later), review(1, quote), review(2, quote))),
    ).toMatchObject({
      saved: 1,
      alreadyKnown: 1,
    });
  },
);

it("excludes a standalone Deep Sleep report from diary evidence", async () => {
  const { diaryPath, progress } = selectDiary(await registered());
  const quote = "Promoted 0 candidate(s) into MEMORY.md.";
  const report =
    "## Deep Sleep\n<!-- openclaw:dreaming:deep:start -->\n- " +
    quote +
    "\n<!-- openclaw:dreaming:deep:end -->\n";
  writeFileSync(diaryPath, report);
  await expect(progress(diaryReview(sha(report), review(1, quote)))).rejects.toThrow(
    /noGroundedObservations/,
  );
  const spaced = report.replace("## Deep Sleep\n", "## Deep Sleep\n  \n");
  writeFileSync(diaryPath, spaced);
  await expect(progress(diaryReview(sha(spaced), review(1, "Deep Sleep")))).rejects.toThrow(
    /noGroundedObservations/,
  );
  expect((await progress({ operation: "check" })).completed).toEqual([]);
  const observation = "The gate stuck.";
  const mixed = report + "\n" + observation;
  writeFileSync(diaryPath, mixed);
  expect(await progress(diaryReview(sha(mixed), review(1, observation)))).toMatchObject({
    saved: 1,
    completed: ["DREAMS.md"],
  });
});

it("reviews only the managed diary before a Deep Sleep report", async () => {
  const { diaryPath, progress } = selectDiary(await registered());
  const quote = "The old diary entry stays.";
  const source =
    "# Dream Diary\n\n<!-- openclaw:dreaming:diary:start -->\n---\n\n" +
    quote +
    "\n\n<!-- openclaw:dreaming:diary:end -->\n## Deep Sleep\n" +
    "<!-- openclaw:dreaming:deep:start -->\n- Old summary.\n<!-- openclaw:dreaming:deep:end -->\n";
  writeFileSync(diaryPath, source);
  await expect(progress(diaryReview(undefined, review(2, "Old summary.")))).rejects.toThrow(
    /entry/i,
  );
  expect(await progress(diaryReview(sha(source), review(1, quote)))).toMatchObject({
    saved: 1,
    completed: ["DREAMS.md"],
  });
});

it("retains shorter re-quotes across an append, date reformat and withdrawal", async () => {
  const { diaryPath, progress, tool, write } = selectDiary(await registered());
  const quote = "The west gate stuck during rehearsal.",
    initial = "*December 1, 2026*\n" + quote;
  writeFileSync(diaryPath, initial);
  expect(await progress(diaryReview(undefined, review(1, quote)))).toMatchObject({ saved: 1 });
  const hits = async () =>
    (await tool("knowledge_grep", { query: "west gate", kind: "claim" })).hits;
  const [claim] = await hits();
  expect(await progress(diaryReview(undefined, review(1, "gate stuck")))).toMatchObject({
    alreadyKnown: 1,
  });
  await write("knowledge_withdraw", { ...fence(claim), reason: "Retire this observation." });
  const changed =
    "*2026-12-01*\nAn early drill.\n" + quote + "\n---\n*December 2, 2026*\nNothing new.";
  writeFileSync(diaryPath, changed);
  expect(
    await progress(diaryReview(sha(changed), review(1, "gate stuck"), review(2))),
  ).toMatchObject({ alreadyKnown: 1, completed: ["DREAMS.md"] });
  expect(await hits()).toHaveLength(0);
  const ambiguous = changed + "\n---\n*December 1, 2026*\n" + quote;
  writeFileSync(diaryPath, ambiguous);
  await expect(progress(diaryReview(undefined, review(3, quote)))).rejects.toThrow(
    /retained diary citation/,
  );
});

it("reads one sandbox snapshot for two separately cited identical quotes", async () => {
  const { f, context, progress, tool } = selectDiary(await registered());
  const quote = "It seemed delayed.",
    passages = ["Birch: " + quote, "Cedar: " + quote],
    source = passages.join("\n");
  let reads = 0;
  context.sandboxed = true;
  context.sandbox = {
    workspaceDir: "/workspace",
    installedSkillRoots: {},
    run: async () =>
      ++reads === 1
        ? { code: 0, stdout: Buffer.from(source).toString("base64"), stderr: "" }
        : { code: 3, stdout: "", stderr: "" },
  };
  expect(
    await progress(
      diaryReview(sha(source), {
        entry: 1,
        observations: passages.map((excerpt) => ({ quote, excerpt })),
      }),
    ),
  ).toMatchObject({ saved: 2, completed: ["DREAMS.md"] });
  expect(reads).toBe(1);
  const hits = (await tool("knowledge_grep", { kind: "claim", query: quote })).hits;
  const retained = await Promise.all(
    hits.map(
      async (hit: { id: string }) =>
        (await tool("knowledge_record", { id: hit.id, includeEvidence: true })).evidence[0].excerpt,
    ),
  );
  expect(new Set(retained)).toEqual(new Set(passages));
  const db = new DatabaseSync(f.config.statePath, { readOnly: true });
  try {
    const excerpts = "json_extract(c.value, '$.path') GLOB 'private/artifacts/*/excerpt.txt'";
    expect(
      db
        .prepare(
          `SELECT count(*) AS n FROM mutations m, json_each(m.plan, '$.changes') c WHERE m.state='published' AND ${excerpts}`,
        )
        .get()?.n,
    ).toBe(0);
    expect(
      db
        .prepare(
          `SELECT count(*) AS n FROM git_jobs j, json_each(j.batch, '$.changes') c WHERE j.state='committed' AND ${excerpts} AND json_extract(c.value, '$.raw') IS NULL AND length(json_extract(c.value, '$.fileHash'))=64`,
        )
        .get()?.n,
    ).toBe(2);
  } finally {
    db.close();
  }
});

it("recognizes separate same-line diary observations after an append", async () => {
  const { diaryPath, progress } = selectDiary(await registered());
  const quote = "It seemed delayed.";
  const excerpts = [`Birch: ${quote}`, `Cedar: ${quote}`];
  const tooWide = "x".repeat(4001 - excerpts[0]!.length) + excerpts[0]!;
  const first = `*December 1, 2026*\n${tooWide} ${excerpts[1]}`;
  const entry = { entry: 1, observations: excerpts.map((excerpt) => ({ quote, excerpt })) };
  writeFileSync(diaryPath, first);
  await expect(
    progress(diaryReview(undefined, { entry: 1, observations: [{ quote, excerpt: tooWide }] })),
  ).rejects.toThrow();
  expect(await progress(diaryReview(sha(first), entry))).toMatchObject({ saved: 2 });
  const appended = first + "\n---\n*December 2, 2026*\nNothing new.";
  writeFileSync(diaryPath, appended);
  expect(await progress(diaryReview(sha(appended), entry, review(2)))).toMatchObject({
    saved: 0,
    alreadyKnown: 2,
    completed: ["DREAMS.md"],
  });
});

it("keeps a bounded diary anchor across an append to a file with a long Unicode line", async () => {
  const { diaryPath, progress } = selectDiary(await registered());
  const quote = "The amber wheel turned.";
  const original = `*December 1, 2026*\n${"🍃".repeat(5000)} ${quote} ${"枝".repeat(3000)}`;
  writeFileSync(diaryPath, original);
  expect(await progress(diaryReview(sha(original), review(1, quote)))).toMatchObject({ saved: 1 });
  const appended = original + "\n---\n*December 2, 2026*\nNo observations.";
  writeFileSync(diaryPath, appended);
  expect(await progress(diaryReview(sha(appended), review(1, quote), review(2)))).toMatchObject({
    alreadyKnown: 1,
    saved: 0,
    completed: ["DREAMS.md"],
  });
});

it.each(["short first", "long first"])(
  "saves the enclosing diary quote once (%s)",
  async (order) => {
    const { diaryPath, progress, tool } = selectDiary(await registered());
    const short = "The pump held",
      full = "The pump held during rehearsal.";
    writeFileSync(diaryPath, full);
    const quotes = order === "short first" ? [short, full] : [full, short];
    expect(await progress(diaryReview(sha(full), review(1, ...quotes)))).toMatchObject({
      saved: 1,
      alreadyKnown: 1,
      completed: ["DREAMS.md"],
    });
    const [claim] = (await tool("knowledge_grep", { query: "pump", kind: "claim" })).hits;
    expect((await tool("knowledge_record", { id: claim.id })).record.text).toBe(full);
  },
);

it("leaves a partially overlapping re-quote pending across saves", async () => {
  const { diaryPath, progress } = selectDiary(await registered());
  const source = "*December 1, 2026*\nThe pump held during rehearsal.";
  writeFileSync(diaryPath, source);
  await expect(
    progress(diaryReview(undefined, review(1, "The pump held", "pump held during rehearsal."))),
  ).rejects.toThrow(/overlap/);
  expect(await progress(diaryReview(undefined, review(1, "The pump held")))).toMatchObject({
    saved: 1,
  });
  await expect(
    progress(diaryReview(sha(source), review(1, "pump held during rehearsal."))),
  ).rejects.toThrow(/retained diary citation/);
  expect((await progress({ operation: "check" })).completed).toEqual([]);
});

it.each([
  ["Birch: It seemed delayed.", "Cedar"],
  ["It seemed delayed. — Birch", "Cedar"],
  ["Birch: It seemed delayed.", "Silver Birch"],
])(
  "leaves a changed diary subject pending when its distinguishing passage disappeared: %s to %s",
  async (passage, replacement) => {
    const { diaryPath, progress } = selectDiary(await registered());
    const quote = "It seemed delayed.";
    const original = `*December 1, 2026*\n${passage}`;
    writeFileSync(diaryPath, original);
    expect(await progress(diaryReview(sha(original), review(1, quote)))).toMatchObject({
      saved: 1,
    });
    const changed = original.replace("Birch", replacement);
    writeFileSync(diaryPath, changed);
    await expect(progress(diaryReview(sha(changed), review(1, quote)))).rejects.toThrow(
      /retained diary citation/,
    );
    expect((await progress({ operation: "check" })).completed).toEqual([]);
  },
);

it("saves a second assertion from a broader legacy diary citation", async () => {
  const fixture = await registered();
  const { write, attach, ui, tool } = fixture;
  const pump = "The pump held";
  const gate = "The west gate jammed.";
  const passage = `${pump} during rehearsal. ${gate}`;
  const original = `*December 1, 2026*\n${passage}`;
  await write("knowledge_create_claim", {
    title: pump,
    body: pump,
    claim_kind: "fact",
    assertion_origin: "user_belief",
    attribution: "Dream diary",
    evidence: [{ ...(await attach(original, "Dream diary", "DREAMS.md")), quote: passage }],
    expectedOntologyFingerprint: (await ui("ontology", {})).fingerprint,
  });
  const { diaryPath, progress } = selectDiary(fixture);
  writeFileSync(diaryPath, original);
  await expect(
    progress(diaryReview(undefined, review(1, "pump held during rehearsal."))),
  ).rejects.toThrow(/retained diary citation/);
  expect(await progress(diaryReview(sha(original), review(1, pump, gate)))).toMatchObject({
    saved: 1,
    alreadyKnown: 1,
    completed: ["DREAMS.md"],
  });
  const { hits } = await tool("knowledge_grep", { kind: "claim", query: gate });
  const claims = await Promise.all(
    hits.map(
      async ({ id }: { id: string }) => (await tool("knowledge_record", { id })).record.text,
    ),
  );
  expect(claims).toContain(gate);
});

it("publishes an interrupted diary save before checkpointing a replay", async () => {
  const { f, diaryPath, progress } = selectDiary(await registered());
  const first = "The pump held.",
    second = "The gate stuck.";
  const source = first + "\n" + second;
  writeFileSync(diaryPath, source);
  await progress(diaryReview(undefined, review(1, first)));
  const access = accessFor(toolContext(f.api), true);
  const storage = new KnowledgeStorage(f.config, undefined, (stage) => {
    if (stage === "after-accept") {
      throw new Error("Interrupted diary");
    }
  });
  const requestId = randomUUID();
  const batch = verifyDiaryBatch(source, sha(source), [review(1, second)], false);
  await expect(
    storage.remember(
      {
        requestId,
        attribution: "DREAMS.md",
        excerpt: second,
        items: [{ kind: "belief", text: second }],
      },
      access,
      "agent",
      undefined,
      undefined,
      undefined,
      batch,
    ),
  ).rejects.toThrow("Interrupted diary");
  expect(storage.mutation(access, requestId).receipt?.state).toBe("accepted");
  expect(await progress(diaryReview(sha(source), review(1, first)))).toMatchObject({
    alreadyKnown: 1,
    completed: ["DREAMS.md"],
  });
  expect(storage.mutation(access, requestId).receipt?.state).toBe("published");
});

it.each([
  { attribution: "MEMORY.md", empty: false },
  { attribution: "MEMORY.md", empty: true },
  { attribution: "Planning memo", empty: true },
  { attribution: "Conversation note", empty: true },
])(
  "recovers an accepted note at the diary write boundary only for a Memory source ($attribution, empty: $empty)",
  async ({ attribution, empty }) => {
    const { f, progress, diaryPath, tool } = selectDiary(await registered());
    const quote = empty ? "Nothing new." : "The west gate jammed.";
    writeFileSync(diaryPath, quote);
    const conversation = attribution === "Conversation note";
    const access = conversation
      ? plainAccess({ visibility: "conversation", sessionId: randomUUID() })
      : accessFor(toolContext(f.api), true);
    const interrupted = new KnowledgeStorage(f.config, undefined, (stage) => {
      if (stage === "after-accept") {
        throw new Error("Interrupted note");
      }
    });
    const requestId = randomUUID();
    await expect(
      interrupted.remember(
        {
          requestId,
          attribution,
          excerpt: "A note.",
          items: [{ kind: "fact", text: "A note." }],
        },
        access,
        "agent",
      ),
    ).rejects.toThrow("Interrupted note");
    expect(await tool("knowledge_status")).toMatchObject({
      store: "recovery-required",
      vault: f.config.vaultId,
    });
    expect((await progress({ operation: "check" })).completed).toEqual([]);
    expect(interrupted.mutation(access, requestId).receipt?.state).toBe("accepted");
    const outcome = empty
      ? {
          operation: "complete",
          file: { path: "DREAMS.md", sha256: sha(quote) },
          result: { noGroundedObservations: "No observations." },
        }
      : diaryReview(sha(quote), review(1, quote));
    if (attribution !== "MEMORY.md") {
      await expect(progress(outcome)).rejects.toThrow(
        conversation ? /publication pending/i : requestId,
      );
      expect(interrupted.mutation(access, requestId).receipt?.state).toBe("accepted");
      expect((await progress({ operation: "check" })).completed).toEqual([]);
      return;
    }
    expect(await progress(outcome)).toMatchObject({ completed: ["DREAMS.md"] });
    expect(interrupted.mutation(access, requestId).receipt?.state).toBe("published");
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
