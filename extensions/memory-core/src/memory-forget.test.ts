import fs from "node:fs/promises";
import path from "node:path";
import { StatementSync } from "node:sqlite";
import { encodeMemoryEmbedding } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { readSessionTranscriptEvents } from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
} from "openclaw/plugin-sdk/sqlite-runtime";
import { describe, expect, it, vi } from "vitest";
import { DREAMING_MEMORY_BACKUP_NAMESPACE } from "./memory-core-state.js";
import { scrubMemoryContent } from "./memory-forget-content.js";
import {
  memoryForgetHarness,
  memoryOrigin,
  memoryBackup as backup,
  memoryIndexFixture,
} from "./memory-forget.suite.test-support.js";
import { seedMemoryForgetSession } from "./memory-forget.test-helpers.js";
import { readSessionIngestionState } from "./session-backfill-state.js";
import { runSessionBackfill } from "./session-backfill.js";
import { writeTranscript } from "./session-ingestion.test-support.js";

vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>();
  const { memoryForgetPlanningObserverEntrypoint } =
    await import("./memory-forget-planning-observer-entrypoint.test-support.js");
  return {
    ...actual,
    resolveRuntimeWorkerUrl(entry: Parameters<typeof actual.resolveRuntimeWorkerUrl>[0]) {
      return actual.resolveRuntimeWorkerUrl(
        entry.sourceWorkerName === "manager-search.worker"
          ? memoryForgetPlanningObserverEntrypoint
          : entry,
      );
    },
  };
});

describe("memory forget line ending properties", () => {
  const quotation = "User: remove only this quotation.";
  const header = "# Notes  ";
  const survivor = "Keep café 🦊\rlone carriage return  ";
  const endings = [
    { name: "LF", bytes: "\n" },
    { name: "CRLF", bytes: "\r\n" },
  ];
  const cases = ["first", "middle"].flatMap((position) =>
    endings.flatMap((first) =>
      endings.flatMap((second) =>
        [{ name: "none", bytes: "" }, ...endings].map((ending) => {
          const selected = `- Candidate: ${quotation}`;
          const tail = survivor + ending.bytes;
          return {
            position,
            first: first.name,
            second: second.name,
            ending: ending.name,
            content:
              position === "first"
                ? selected + first.bytes + header + second.bytes + tail
                : header + first.bytes + selected + second.bytes + tail,
            retained: header + (position === "first" ? second.bytes : first.bytes) + tail,
          };
        }),
      ),
    ),
  );
  const scrub = (content: string, snippet: string) =>
    scrubMemoryContent({
      content,
      entryKeys: new Set(),
      sessionIds: new Set(),
      corpusSnippets: new Set([snippet]),
      agentId: "main",
    });

  it.each(cases)("keeps unmatched bytes: $position/$first/$second/$ending", ({ content }) => {
    expect(scrub(content, "not present in these records")).toEqual({
      content,
      removedEntries: 0,
      removedLines: 0,
    });
  });

  it.each(cases)(
    "removes only selected bytes: $position/$first/$second/$ending",
    ({ content, retained }) => {
      const result = scrub(content, quotation);
      expect(result).toEqual({ content: retained, removedEntries: 0, removedLines: 1 });
      expect(scrub(result.content, quotation)).toEqual({
        content: retained,
        removedEntries: 0,
        removedLines: 0,
      });
    },
  );

  it.each([
    "- Keep bullet",
    "* Keep star",
    "+ Keep plus",
    "1. Keep numbered",
    "23) Keep ordered",
    "<!-- openclaw-memory-promotion:keep -->\r\n- Keep promoted note",
    "<!-- openclaw-memory-lineage:keep -->\r\n<!-- openclaw-memory-promotion:keep -->\r\n- Keep lineage",
  ])("keeps an adjacent entry after a plain session: %s", (entry) => {
    const content = [
      "Session ID: target",
      "Forget prose",
      "  - Forget nested detail",
      entry,
      "",
    ].join("\r\n");
    expect(
      scrubMemoryContent({
        content,
        sessionIds: new Set(["target"]),
        entryKeys: new Set(),
        corpusSnippets: new Set(),
        agentId: "main",
      }),
    ).toEqual({ content: `${entry}\r\n`, removedEntries: 1, removedLines: 0 });
  });

  it("processes a selected promotion separately after a plain session", () => {
    const content = [
      "Session ID: target",
      "<!-- openclaw-memory-lineage:old -->",
      "<!-- openclaw-memory-promotion:old -->",
      "- Forget promoted note",
      "  More detail",
      "Keep prose",
    ].join("\n");
    expect(
      scrubMemoryContent({
        content,
        sessionIds: new Set(["target"]),
        entryKeys: new Set(["old"]),
        corpusSnippets: new Set(),
        agentId: "main",
      }),
    ).toEqual({ content: "Keep prose", removedEntries: 2, removedLines: 0 });
  });

  it("stops scrubbing plain Session ID blocks at blank lines and thematic breaks", () => {
    const content = [
      "# Long-Term Memory",
      "",
      "Session: 2026-12-17 10:00:00 UTC; Session Key: agent:main:main; Session ID: target; Source: cli",
      "Temporary note from forgotten session.",
      "",
      "Important unrelated fact that must be preserved.",
      "- Critical project detail",
      "",
      "Session ID: target",
      "Another forgotten note.",
      "---",
      "Unrelated note after thematic break.",
      "",
      "Session ID: target",
      "Spaced separator note.",
      "* * *",
      "Keep after spaced asterisks.",
      "",
      "Session ID: target",
      "Indented separator note.",
      "  ***",
      "Keep after indented asterisks.",
      "",
    ].join("\n");

    const result = scrubMemoryContent({
      content,
      entryKeys: new Set(),
      sessionIds: new Set(["target"]),
      corpusSnippets: new Set(),
      agentId: "main",
    });

    expect(result.removedEntries).toBe(4);
    expect(result.content).toContain("Important unrelated fact that must be preserved.");
    expect(result.content).toContain("- Critical project detail");
    expect(result.content).toContain("---\nUnrelated note after thematic break.");
    expect(result.content).toContain("* * *\nKeep after spaced asterisks.");
    expect(result.content).toContain("  ***\nKeep after indented asterisks.");
    expect(result.content).not.toContain("Session ID: target");
    expect(result.content).not.toContain("Temporary note from forgotten session.");
    expect(result.content).not.toContain("Another forgotten note.");
    expect(result.content).not.toContain("Spaced separator note.");
    expect(result.content).not.toContain("Indented separator note.");
  });

  it("removes linked session headings and Session ID headings and bullets", () => {
    const content = [
      "# Long-Term Memory",
      "",
      "## Session ID: target",
      "Heading note to forget.",
      "",
      "Still inside heading to forget.",
      "",
      "## [Source](main/sessions/main/target#L1)",
      "Private linked note.",
      "## Keep Heading",
      "Unrelated heading content.",
      "- Session ID: target",
      "  Indented continuation to forget.",
      "- Keep unrelated bullet.",
      "",
    ].join("\n");

    const result = scrubMemoryContent({
      content,
      entryKeys: new Set(),
      sessionIds: new Set(["target"]),
      corpusSnippets: new Set(),
      agentId: "main",
    });

    expect(result).toEqual({
      content: [
        "# Long-Term Memory",
        "",
        "## Keep Heading",
        "Unrelated heading content.",
        "- Keep unrelated bullet.",
        "",
      ].join("\n"),
      removedEntries: 3,
      removedLines: 0,
    });
  });
});

describe("memory forget", () => {
  const h = memoryForgetHarness();
  const { origins, tombstones, readText } = h;
  const forget = (sessionId: string, dryRun = false) =>
    h.forget({ sessionIds: [sessionId], dryRun });

  const archivedOrigin = memoryOrigin("archived-entry", "archived");

  it("previews an unresolved session without creating the absent agent store", async () => {
    const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    const { artifacts, ...report } = await forget("missing", true);
    expect(report).toEqual({
      agentId: "main",
      dryRun: true,
      sessionIds: ["missing"],
      participantMatches: [],
      sessionResolutions: [{ sessionId: "missing", source: "unresolved" }],
      entryKeys: [],
      mixedLineageEntryKeys: [],
      untargetableEntryKeys: [],
      curatedWrites: [],
      refusals: [],
    });
    expect(Object.values(artifacts).every((count) => count === 0)).toBe(true);
    for (const suffix of ["", "-wal", "-shm"]) {
      await expect(fs.stat(`${databasePath}${suffix}`)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("previews and forgets sessions without fetching unrelated session bodies", async () => {
    const db = openOpenClawAgentDatabase({ agentId: "main" }).db;
    const indexData = memoryIndexFixture(db);
    const body = "unrelated session body 🚀\0".repeat(4_096);
    for (let index = 0; index < 32; index += 1) {
      const id = `session-${index}`;
      indexData.chunk(id, `sessions/main/${index === 0 ? "target" : id}.jsonl`, { text: body });
      indexData.provenance(id);
    }
    indexData.chunk("memory-target", "memory/target.md", {
      source: "memory",
      text: "## Session ID: target\nForget this.",
    });
    indexData.chunk("memory-keep", "MEMORY.md", {
      source: "memory",
      text: "Keep this memory.\0🚀",
    });
    const counters = new Int32Array(new SharedArrayBuffer(6 * Int32Array.BYTES_PER_ELEMENT));
    const runtime = await import("./memory/manager-cpu-worker-runtime.js");
    const plan = runtime.runMemoryForgetIndexPlan;
    const dispatch = vi.spyOn(runtime, "runMemoryForgetIndexPlan").mockImplementation((request) => {
      const observedRequest = { ...request, forgetReadObservation: counters.buffer };
      return plan(observedRequest);
    });
    let hostPlannerReads = 0;
    const readSpies = (["all", "iterate"] as const).map((method) => {
      const original = StatementSync.prototype[method];
      return vi.spyOn(StatementSync.prototype, method).mockImplementation(
        new Proxy(original, {
          apply(target, statement: StatementSync, args) {
            if (statement.sourceSQL.includes('left join "memory_index_chunk_provenance"')) {
              hostPlannerReads++;
            }
            return Reflect.apply(target, statement, args);
          },
        }),
      );
    });
    try {
      for (let pass = 0; pass < 2; pass++) {
        await forget("target", true);
      }
      expect([Atomics.load(counters, 0), Atomics.load(counters, 1)]).toEqual([1, 1]);
      const calibration = db.prepare(
        'select chunk.id from memory_index_chunks as chunk left join "memory_index_chunk_provenance" as provenance on provenance.chunk_id = chunk.id where 0',
      );
      hostPlannerReads = 0;
      expect(calibration.all()).toEqual([]);
      expect([...calibration.iterate()]).toEqual([]);
      expect(hostPlannerReads).toBe(2);
      hostPlannerReads = 0;
      for (let slot = 2; slot < counters.length; slot++) {
        Atomics.store(counters, slot, 0);
      }
      const preview = await forget("target", true);
      expect(preview.artifacts.indexChunks).toBe(2);
      expect(db.prepare("SELECT count(*) AS count FROM memory_index_chunks").get()).toEqual({
        count: 34,
      });
      const result = await forget("target");
      expect(result).toEqual({ ...preview, dryRun: false });
      expect(db.prepare("SELECT id FROM memory_index_chunks ORDER BY id").all()).toEqual(
        ["memory-keep", ...Array.from({ length: 31 }, (_, index) => `session-${index + 1}`)]
          .toSorted()
          .map((id) => ({ id })),
      );
      expect(
        db.prepare("SELECT text FROM memory_index_chunks WHERE id = 'session-1'").get(),
      ).toEqual({ text: body });
      const fetchedRows = Atomics.load(counters, 2);
      const fetchedBytes = Atomics.load(counters, 3);
      expect(fetchedRows).toBe(68);
      expect(fetchedBytes).toBeLessThan(16_384);
      expect([Atomics.load(counters, 4), Atomics.load(counters, 5)]).toEqual([2, 2]);
      expect(hostPlannerReads).toBe(0);
    } finally {
      readSpies.forEach((spy) => spy.mockRestore());
      dispatch.mockRestore();
    }
  });

  it("purges an archived-only session selected by its session ID", async () => {
    const selector = "archived";
    await seedMemoryForgetSession("archived");
    await h.recordOrigins([archivedOrigin]);
    await h.write(
      "MEMORY.md",
      "# Long-Term Memory\n<!-- openclaw-memory-promotion:archived-entry -->\n- Archived secret.\n",
    );
    await h.write("USER.md", "# User\nKeep curated profile.\n");
    const corpusDir = h.path("memory", ".dreams", "session-corpus");
    await fs.mkdir(corpusDir, { recursive: true });
    await fs.writeFile(
      path.join(corpusDir, "archived.txt"),
      "[main/sessions/main/archived#L1] User: An archived private fact.\n",
    );
    await h.append("archived", {
      role: "assistant",
      timestamp: 2_000,
      content: ["USER.md", "users/alice/USER.md", "memory.md"].map((filePath, index) => ({
        type: "toolCall",
        id: `curated-${index}`,
        name: "write",
        arguments: { path: filePath },
      })),
    });
    await expect(h.archive("archived")).resolves.toBe(true);
    const preview = await forget(selector, true);
    expect(preview).toMatchObject({
      sessionIds: ["archived"],
      sessionResolutions: [
        { sessionId: "archived", sessionKey: "agent:main:archived", source: "archived" },
      ],
      entryKeys: ["archived-entry"],
      curatedWrites: expect.arrayContaining(
        ["USER.md", "users/alice/USER.md", "memory.md"].map((relativePath) => ({
          relativePath,
          observedAt: expect.any(Number),
        })),
      ),
      artifacts: { memoryEntries: 1, sessionCorpusLines: 1, originRows: 1 },
    });
    expect(tombstones()).toEqual([]);

    const report = await forget(selector);
    expect(report).toEqual({ ...preview, dryRun: false });
    expect(await h.read("MEMORY.md")).not.toContain("Archived secret");
    expect(await h.read("USER.md")).toContain("Keep curated profile");
    expect(await origins()).toEqual([]);
    expect(tombstones()).toMatchObject([{ sessionId: "archived", reason: "forgotten" }]);
  });

  it("leaves the original memory file intact when a rewrite fails mid-write", async () => {
    await seedMemoryForgetSession("archived");
    await h.recordOrigins([archivedOrigin]);
    const memoryPath = h.path("MEMORY.md");
    const originalContent =
      "# Long-Term Memory\n" +
      "Curated operator fact that must survive.\n" +
      "<!-- openclaw-memory-promotion:archived-entry -->\n" +
      "- Archived secret.\n";
    await fs.writeFile(memoryPath, originalContent);
    await h.archive("archived");

    const writeFile = fs.writeFile.bind(fs);
    const directWriteFault = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      if (args[0] === memoryPath) {
        await writeFile(memoryPath, "Curated ope");
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return await writeFile(...args);
    });
    const open = fs.open.bind(fs);
    const tempPrefix = `${memoryPath}.forget.`;
    const fault = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const target = args[0];
      if (typeof target === "string" && target.startsWith(tempPrefix)) {
        const handle = await open(...args);
        await handle.writeFile("Curated ope");
        await handle.close();
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return await open(...args);
    });
    try {
      await expect(forget("archived")).rejects.toMatchObject({ code: "ENOSPC" });
    } finally {
      fault.mockRestore();
      directWriteFault.mockRestore();
    }
    expect(await readText(memoryPath)).toBe(originalContent);

    const report = await forget("archived");
    expect(report.entryKeys).toEqual(["archived-entry"]);
    expect(await readText(memoryPath)).not.toContain("Archived secret");
  });

  it("durably tombstones an unresolved explicit session without changing mixed-newline artifacts", async () => {
    const content = "# Long-Term Memory\r\nKeep this.\n";
    const memoryPath = h.path("MEMORY.md");
    await fs.writeFile(memoryPath, content);
    const savedBackup = backup(content, "unrelated-backup");
    await h.writeEntries(DREAMING_MEMORY_BACKUP_NAMESPACE, [savedBackup]);
    const db = openOpenClawAgentDatabase({ agentId: "main" }).db;
    memoryIndexFixture(db).chunk("unrelated", "MEMORY.md", {
      source: "memory",
      text: "Keep this.",
      hash: "unrelated-hash",
      endLine: 2,
      embedding: encodeMemoryEmbedding([1, 0]),
    });
    db.prepare(
      `INSERT INTO memory_embedding_cache
        (provider, model, provider_key, hash, embedding, dims, updated_at)
       VALUES ('test', 'test', 'test', 'unrelated-hash', ?, 2, 1)`,
    ).run(encodeMemoryEmbedding([1, 0]));

    const preview = await forget("unknown-session", true);
    expect(preview).toMatchObject({
      sessionIds: ["unknown-session"],
      sessionResolutions: [{ sessionId: "unknown-session", source: "unresolved" }],
      artifacts: { embeddingCacheRows: 1 },
    });
    expect(
      Object.entries(preview.artifacts)
        .filter(([name]) => name !== "embeddingCacheRows")
        .every(([, count]) => count === 0),
    ).toBe(true);
    expect(tombstones()).toEqual([]);

    const report = await forget("unknown-session");
    expect(report).toEqual({ ...preview, dryRun: false });
    const savedTombstones = tombstones();
    expect(savedTombstones).toMatchObject([{ sessionId: "unknown-session", reason: "forgotten" }]);
    expect(await forget("unknown-session")).toEqual({
      ...report,
      artifacts: { ...report.artifacts, embeddingCacheRows: 0 },
    });
    expect(tombstones()).toEqual(savedTombstones);
    expect(await readText(memoryPath)).toBe(content);
    expect(db.prepare("SELECT id FROM memory_index_chunks").all()).toEqual([{ id: "unrelated" }]);
    expect(db.prepare("SELECT hash FROM memory_embedding_cache").all()).toEqual([]);
    expect(await h.readEntries(DREAMING_MEMORY_BACKUP_NAMESPACE)).toEqual([savedBackup]);
  });

  it("preserves mixed line endings when purging corpus, memory, and backups", async () => {
    const memoryPath = h.path("MEMORY.md");
    const corpusDir = h.path("memory", ".dreams", "session-corpus");
    const corpusPath = path.join(corpusDir, "2026-08-26.txt");
    const quotation = "User: Remove this selected private fact.";
    const retainedMemory =
      `# Long-Term Memory\r\nKeep this.\n- Session ID: survivor; ${quotation}\r\n` +
      `- [main/sessions/main/survivor#L2] ${quotation}\r\n`;
    const content = `${retainedMemory}- Candidate: ${quotation}\r\n`;
    const retainedCorpus =
      "[main/sessions/main/survivor#L1] User: Keep this unrelated fact.\n" +
      "[main/sessions/main/survivor#L2] User: See [main/sessions/main/target#L1].\n";
    await fs.mkdir(corpusDir, { recursive: true });
    await fs.writeFile(memoryPath, content);
    await fs.writeFile(
      corpusPath,
      `[main/sessions/main/target#L1] ${quotation}\r\n${retainedCorpus}`,
    );
    await h.writeEntries(DREAMING_MEMORY_BACKUP_NAMESPACE, [backup(content)]);

    const preview = await forget("target", true);
    expect(preview.artifacts).toMatchObject({
      memoryFiles: 1,
      memoryLines: 1,
      sessionCorpusFiles: 1,
      sessionCorpusLines: 1,
      backups: 1,
    });
    expect(await readText(memoryPath)).toBe(content);
    const report = await forget("target");
    expect(report).toEqual({ ...preview, dryRun: false });
    expect(await readText(memoryPath)).toBe(retainedMemory);
    expect(await readText(corpusPath)).toBe(retainedCorpus);
    expect(await h.readEntries(DREAMING_MEMORY_BACKUP_NAMESPACE)).toEqual([backup(retainedMemory)]);
  });

  it.each(["<div>Keep this note.</div>", "***", "---", "> A quotation.", "~~~\ncode\n~~~"])(
    "keeps the adjacent Markdown block %s",
    (block) => {
      const result = scrubMemoryContent({
        content: `- [main/sessions/main/target#L1] Imported <!-- openclaw:session-import:main:target:${"a".repeat(43)} -->\n${block}\n`,
        sessionIds: new Set(["target"]),
        agentId: "main",
        entryKeys: new Set(),
        corpusSnippets: new Set(),
      });
      expect(result.content).toBe(`${block}\n`);
    },
  );

  it("refuses joined session imports before changing files or tombstones", async () => {
    const ids = ["first", "second"];
    const joined =
      ids
        .map(
          (id) =>
            `- [main/sessions/main/${id}#L1] ${id} <!-- openclaw:session-import:main:${id}:${id[0]!.repeat(43)} -->`,
        )
        .join(" ") + "\n";
    await h.write("MEMORY.md", joined);
    for (const id of ids) {
      for (const dryRun of [true, false]) {
        await expect(forget(id, dryRun)).rejects.toThrow(/MEMORY.md:1.*separate lines/iu);
      }
    }
    expect(tombstones()).toEqual([]);
    expect((await forget("unrelated", true)).artifacts.memoryFiles).toBe(0);
    expect(await h.read("MEMORY.md")).toBe(joined);
    const example = `~~~\n${joined}~~~\n`;
    await h.write("MEMORY.md", example);
    expect((await forget("first", true)).artifacts.memoryFiles).toBe(0);
  });

  it("attaches a standalone marker only to its immediately preceding session citation", () => {
    const marker = `<!-- openclaw:session-import:main:target:${"a".repeat(43)} -->`;
    const keep = "- [main/sessions/main/other#L2] Keep this.\n";
    const target = "- [main/sessions/main/target#L1] Remove this.\n";
    const block = "<div>Keep this note.</div>\n";
    const scrub = (content: string) =>
      scrubMemoryContent({
        content,
        sessionIds: new Set(["target"]),
        agentId: "main",
        entryKeys: new Set(),
        corpusSnippets: new Set(),
      }).content;
    const example = `[main/sessions/main/target#L1] Private ${marker} My correction.`;
    const note = "  Session ID: survivor; Interview moved\n  to Friday morning.\n";
    expect(scrub(`- ${example}\n\n${note}`)).toBe(note);
    for (const content of [
      `~~~\n${example}\n~~~`,
      "~~~\nSession ID: target\nkeep this sample\n~~~\nHandwritten note.\n",
      `Unrelated example: ${example}`,
      example.replace("/target#", "/other#"),
      `- ${example} See \`https://events.example.org/sessions/keynote\`,\`sessions/main/other#L1\`\n`,
      "# https://events.example.org/conference(2026)/sessions/main/target\nKeep these notes.\n",
      `- [main/sessions/main/target#L1] See \`sessions/other.jsonl\`. ${marker}\n`,
      `- [main/sessions/main/target#L1] See ~/.openclaw/agents/main/sessions/other.jsonl ${marker}\n`,
      "# src/config/sessions/main/target\nKeep these notes.\n",
      `- ${example} See [main/sessions/main/other#L2-L4].\n` +
        `- [main/sessions/main/target#L1] See [minutes](sessions/main/other#L2) ${marker}\n` +
        `- [main/sessions/main/target#L1] See [minutes](./main/sessions/main/other#L2) ${marker}\n` +
        `- [main/sessions/main/target#L1] https://events.example.org/sessions/keynote [conversation](sessions/main/other) ${marker}\n`,
    ]) {
      expect(scrub(content)).toBe(content);
    }
    for (const paragraph of [
      example.replace("Private ", "Private\ncontinued "),
      example + "\ncontinued",
      target.slice(2) + marker,
      target.slice(2) + "continued\n" + marker,
    ]) {
      const neighbor = "Separate correction.\n" + keep;
      expect(scrub(paragraph + "\n\n" + neighbor)).toBe(neighbor);
    }
    const paragraph = target.slice(2);
    const otherMarker = marker.replace(":target:", ":other:");
    expect(scrub(paragraph + otherMarker + "\n" + keep)).toBe(
      paragraph + otherMarker + "\n" + keep,
    );
    expect(scrub(paragraph + "\n" + marker + "\n" + keep)).toBe(paragraph + "\n" + keep);
    expect(scrub(keep + target + marker + "\n" + block)).toBe(keep + block);
    for (const source of ["other", "target.jsonl", "target.jsonl.reset.2026-01-10T12-30-00.000Z"]) {
      const correction = `[main/sessions/main/${source}#L1] Keep this correction.\n`;
      expect(scrub(correction + marker + "\n" + block)).toBe(correction + block);
    }
    expect(scrub(keep + marker + "\n" + block)).toBe(keep + block);
    expect(scrub(target + block + marker + "\n")).toBe(target + block);
  });

  it.each([
    ["", "", "\n"],
    ["> ", "> ", "\n"],
    ["- ", "  ", "\n\n"],
  ])(
    "forgets only the selected citation in a shared block (%s)",
    (prefix, continuation, separator) => {
      const first = `${prefix}[main/sessions/main/target#L1] Private\n${continuation}continued <!-- openclaw:session-import:main:target:${"a".repeat(43)} -->${separator}`;
      const second = `${continuation}[main/sessions/main/other#L2] Keep this edit.\n${continuation}<!-- openclaw:session-import:main:other:${"b".repeat(43)} -->\n`;
      const neighbor = "- Unrelated note.\n";
      for (const [selected, retained] of [
        ["target", second],
        ["other", first],
      ] as const) {
        expect(
          scrubMemoryContent({
            content: first + second + neighbor,
            sessionIds: new Set([selected]),
            agentId: "main",
            entryKeys: new Set(),
            corpusSnippets: new Set(),
          }).content,
        ).toBe(retained + neighbor);
      }
    },
  );

  it.each([
    ["> - ", ">   "],
    ["> > 1. ", "> >    "],
    ["1. ", "   "],
  ])("forgets the parsed item rather than only its marker line (%s)", (prefix, continuation) => {
    const marker = `<!-- openclaw:session-import:main:target:${"a".repeat(43)} -->`;
    const neighbor = "- [main/sessions/main/other#L2] Keep this.\n";
    for (const first of [true, false]) {
      const content = `${prefix}[main/sessions/main/target#L1] Private${first ? " " + marker : ""}\n${continuation}continuation${first ? "" : " " + marker}\n\n${neighbor}`;
      expect(
        scrubMemoryContent({
          content,
          sessionIds: new Set(["target"]),
          agentId: "main",
          entryKeys: new Set(),
          corpusSnippets: new Set(),
        }).content,
      ).toBe(neighbor);
    }
  });

  it("forgets a continuation but preserves nested and sibling citations to another session", () => {
    const marker = `<!-- openclaw:session-import:main:target:${"a".repeat(43)} -->`;
    const nested =
      "  - Session ID: survivor; Interview moved\n    See [main/sessions/main/other#L3] for\n    the new room and time.\n" +
      "  - [main/sessions/main/other#L3] Meeting changed\n    to Thursday at noon.\n";
    const sibling = " - [main/sessions/main/other#L2] Keep this.\n";
    for (const first of [true, false]) {
      const result = scrubMemoryContent({
        content: `- [main/sessions/main/target#L1] Original${first ? " " + marker : ""}\nLazy continuation.\n\n  - [main/sessions/main/target#L4] Private detail.\n${nested}${first ? "" : "  " + marker + "\n"}${sibling}`,
        sessionIds: new Set(["target"]),
        agentId: "main",
        entryKeys: new Set(),
        corpusSnippets: new Set(),
      });
      expect(result.content).toBe(nested + sibling);
    }
  });

  it("stops a wrapped import before another top-level paragraph or list item", () => {
    const citation = "- [main/sessions/main/other#L1] Preserve my note.";
    for (const boundary of ["\n\nUnrelated note.\n", "\n- Neighbor.\n"]) {
      const prefix = citation + boundary;
      const result = scrubMemoryContent({
        content: `${prefix}  [main/sessions/main/target#L2] Excerpt <!-- openclaw:session-import:main:target:${"a".repeat(43)} -->\n`,
        sessionIds: new Set(["target"]),
        agentId: "main",
        entryKeys: new Set(),
        corpusSnippets: new Set(),
      });
      expect(result.content).toBe(prefix);
    }
  });

  it.each(["bullet", "paragraph"])(
    "keeps an inline correction through rollback and forgets its marked %s",
    async (kind) => {
      await seedMemoryForgetSession("inline-edit");
      await h.append("inline-edit", {
        role: "user",
        content: "Meet on Tuesday.",
        timestamp: Date.parse("2026-08-26T12:00:00.000Z"),
        __openclaw: { senderIsOwner: true },
      });
      const options = { agentId: "main", workspaceDir: h.workspaceDir, timezone: "UTC" };
      const file = h.path("memory", "session-backfill", "main", "2026-08-26.md");
      await runSessionBackfill({ ...options, apply: true });
      const neighbor = "- Keep this unrelated note.\n";
      const original = await readText(file);
      const edited =
        (kind === "paragraph" ? original.replace(/^- /u, "") : original).replace(
          "-->",
          "--> Actually Thursday.",
        ) + neighbor;
      await fs.writeFile(file, edited);
      expect(
        (await runSessionBackfill({ ...options, rollback: true })).rollback?.removedStagedEntries,
      ).toBe(0);
      expect((await runSessionBackfill(options)).candidateCount).toBe(0);
      expect(await readText(file)).toBe(edited);
      await forget("inline-edit");
      expect(await readText(file)).toBe(neighbor);
    },
  );

  it.each([
    ["forget", ""],
    ["rollback", ""],
    ["forget", "  \n"],
    ["rollback", "\t\r\n  \r\n"],
  ])(
    "protects handwritten Markdown after forgetting the last import, then %s (whitespace: %j)",
    async (operation, whitespace) => {
      const options = { agentId: "main", workspaceDir: h.workspaceDir, timezone: "UTC" };
      for (const id of ["first", "last"]) {
        await seedMemoryForgetSession(id);
        await h.append(id, {
          role: "user",
          content: `My ${id} meeting is Thursday.`,
          timestamp: Date.parse(id === "first" ? "2026-08-26T12:00:00Z" : "2026-08-26T13:00:00Z"),
          __openclaw: { senderIsOwner: true },
        });
      }
      const file = h.path("memory", "session-backfill", "main", "2026-08-26.md");
      const authored = "    keep this example\r\n\nAnother note without a final newline";
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, authored);
      expect((await runSessionBackfill({ ...options, apply: true })).stagedEntries).toBe(2);
      if (whitespace) {
        const published = await readText(file);
        await fs.writeFile(file, published.replace("\n\n- [", `\n${whitespace}- [`));
      }
      await forget("last");
      expect(await readText(file)).toContain("My first meeting");
      if (operation === "forget") {
        await forget("first");
      } else {
        expect(
          (await runSessionBackfill({ ...options, rollback: true })).rollback?.removedStagedEntries,
        ).toBe(1);
      }
      expect(await readText(file)).toBe(whitespace + authored);
    },
  );

  it.each(["rollback", "forget"])(
    "removes an import containing a web URL and a file path and preserves indented Markdown on %s",
    async (operation) => {
      await seedMemoryForgetSession("indented");
      await h.append("indented", {
        role: "user",
        content:
          "Review src/config/sessions/session-accessor.ts after _https://events.example.org/sessions/keynote_",
        timestamp: Date.parse("2026-08-26T12:00:00.000Z"),
        __openclaw: { senderIsOwner: true },
      });
      const file = h.path("memory", "session-backfill", "main", "2026-08-26.md");
      const authored = "    keep this example\r\n\nAnother note without a final newline";
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, authored);
      const options = { agentId: "main", workspaceDir: h.workspaceDir, timezone: "UTC" };
      expect((await runSessionBackfill({ ...options, apply: true })).stagedEntries).toBe(1);
      if (operation === "forget") {
        await forget("indented");
      } else {
        await runSessionBackfill({ ...options, rollback: true });
      }
      expect(await readText(file)).toBe(authored);
    },
  );

  it("prefers the published archive citation over a superseded reservation", async () => {
    await h.seedSession("project");
    const archive = path.join(
      h.stateDir,
      "agents/main/sessions/project.jsonl.reset.2026-08-27T12-00-00.000Z",
    );
    await writeTranscript(archive, [
      {
        role: "user",
        owner: true,
        content: "Private launch note.",
        timestamp: "2026-08-26T12:00:00.000Z",
      },
    ]);
    const apply = () =>
      runSessionBackfill({
        agentId: "main",
        workspaceDir: h.workspaceDir,
        timezone: "UTC",
        apply: true,
      });
    const writes = await import("./memory-file-write.js");
    using failure = vi
      .spyOn(writes, "commitMemoryContent")
      .mockRejectedValueOnce(new Error("Interrupted before publication"));
    await expect(apply()).rejects.toThrow("Interrupted before publication");
    failure.mockRestore();
    const earlier = archive.replace(".reset.", ".deleted.");
    await fs.copyFile(archive, earlier);
    expect((await apply()).stagedEntries).toBe(1);
    const file = h.path("memory/session-backfill/main/2026-08-26.md");
    const published = await readText(file);
    expect(published).toContain(path.basename(earlier));
    await fs.writeFile(file, published.slice(2).replace(" <!--", "\n<!--"));
    await forget("project");
    expect((await readText(file)).trim()).toBe("");
  });

  it("forgets the published excerpt but preserves copied markers and other citations", async () => {
    const sessionId = "project";
    await h.seedSession(sessionId);
    for (const content of ["First private launch detail.", "Second private launch detail."]) {
      await h.append(sessionId, {
        role: "user",
        content,
        timestamp: Date.parse("2026-08-26T12:00:00.000Z"),
        __openclaw: { senderIsOwner: true },
      });
    }
    const events = await readSessionTranscriptEvents({
      agentId: "main",
      sessionId,
      sessionKey: "agent:main:project",
    });
    const archive = "project.jsonl.reset.2026-08-27T12-00-00.000Z";
    const dir = path.join(h.stateDir, "agents", "main", "sessions");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, archive),
      events.map((event) => JSON.stringify(event)).join("\n") + "\n",
    );
    const options = { agentId: "main", workspaceDir: h.workspaceDir, timezone: "UTC" };
    expect((await runSessionBackfill({ ...options, apply: true })).stagedEntries).toBe(2);
    const file = h.path("memory", "session-backfill", "main", "2026-08-26.md");
    const [first, second] = (await readText(file)).trim().split("\n\n");
    expect(first).toContain("[main/sessions/main/project#");
    const correction = `[main/sessions/main/${archive}#L2] Keep this correction.\n`;
    const markerStart = first!.indexOf("<!--");
    const marker = first!.slice(markerStart);
    const corpus = h.path("memory", ".dreams", "session-corpus");
    await fs.mkdir(corpus, { recursive: true });
    await fs.writeFile(path.join(corpus, "2026-08-26.txt"), first!.slice(2, markerStart));
    const examples =
      `~~~md\n${first}\n~~~\n\n    ${first}\n\n` +
      `- [main/sessions/main/other#L1] Keep this note. ${marker}\n\n` +
      `Unrelated note. ${marker}\n\n`;
    await fs.writeFile(
      file,
      examples + correction + marker + "\n\n" + second!.slice(2).replace(" <!--", "\n<!--") + "\n",
    );
    await forget(sessionId);
    expect(await readText(file)).toBe(examples + correction);
  });

  it("forgets imported excerpts by exact session id, not a filename prefix", async () => {
    for (const sessionId of ["project", "project.jsonl"]) {
      await seedMemoryForgetSession(sessionId);
      await h.append(sessionId, {
        role: "user",
        content: `Private launch note for ${sessionId}.`,
        timestamp: Date.parse("2026-08-26T12:00:00.000Z"),
        __openclaw: { senderIsOwner: true },
      });
    }
    const options = { agentId: "main", workspaceDir: h.workspaceDir, timezone: "UTC" };
    expect((await runSessionBackfill({ ...options, apply: true })).stagedEntries).toBe(2);
    const file = h.path("memory", "session-backfill", "main", "2026-08-26.md");
    const note = "An unrelated note.\n";
    await fs.appendFile(file, note);
    const corpusDir = h.path("memory", ".dreams", "session-corpus");
    await fs.mkdir(corpusDir, { recursive: true });
    await fs.writeFile(
      path.join(corpusDir, "2026-08-26.txt"),
      "[main/sessions/main/project#L1] User: Private launch note for project.jsonl.\n",
    );
    const archive = h.path("sessions", "main", "project.jsonl");
    await fs.mkdir(path.dirname(archive), { recursive: true });
    await fs.writeFile(archive, "");
    await runSessionBackfill({ ...options, apply: true, archiveFiles: [archive] });
    const archiveKey = `session-backfill:${archive.replaceAll("\\", "/")}`;
    await forget("project");
    const state = await readSessionIngestionState(h.workspaceDir);
    expect(Object.keys(state.seenMessages)).toEqual(["main:project.jsonl"]);
    expect(Object.keys(state.files).toSorted()).toEqual([
      "main:sessions/main/project.jsonl",
      archiveKey,
    ]);
    const remaining = await readText(file);
    expect(remaining).toContain("Private launch note for project.jsonl.");
    expect(remaining).not.toContain("Private launch note for project. ");
    const adjacent = "- [main/sessions/main/other#L1] Keep the adjacent item.\n\n";
    const nested = "   - [main/sessions/main/other#L3] nested citation\n";
    await fs.writeFile(
      file,
      adjacent +
        " " +
        remaining
          .replace("launch note for", `launch\n   note\n\n   1. for\n${nested}   continuation`)
          .replace("-->\n", "-->  \n"),
    );
    await forget("project.jsonl");
    expect(await readSessionIngestionState(h.workspaceDir)).toEqual({
      version: 3,
      files: { [archiveKey]: state.files[archiveKey] },
      seenMessages: {},
    });
    expect(await readText(file)).toBe(adjacent + nested + note);
    expect((await runSessionBackfill(options)).candidateCount).toBe(0);
  });

  it("does not purge a dotted-suffix session when an unresolved selector is its prefix", async () => {
    const survivorId = "prefix.jsonl.other";
    await seedMemoryForgetSession(survivorId);
    const corpusDir = h.path("memory", ".dreams", "session-corpus");
    await fs.mkdir(corpusDir, { recursive: true });
    const corpusPath = path.join(corpusDir, "2026-08-26.txt");
    const content = `[main/sessions/main/${survivorId}#L1] User: Preserve this unrelated fact.\n`;
    await fs.writeFile(corpusPath, content);
    const db = openOpenClawAgentDatabase({ agentId: "main" }).db;
    const indexData = memoryIndexFixture(db);
    indexData.chunk("survivor-chunk", `sessions/main/${survivorId}.jsonl`, {
      text: "Preserve this unrelated fact.",
      hash: "survivor-hash",
      embedding: encodeMemoryEmbedding([1, 0]),
    });
    indexData.provenance("survivor-chunk", "owner");
    const report = await forget("prefix");
    const remainingContent = await readText(corpusPath).catch(() => "missing");
    const remainingChunks = db.prepare("SELECT id FROM memory_index_chunks").all();
    expect(report.sessionResolutions).toEqual([{ sessionId: "prefix", source: "unresolved" }]);
    expect(remainingContent).toBe(content);
    expect(remainingChunks).toEqual([{ id: "survivor-chunk" }]);
  });
});
