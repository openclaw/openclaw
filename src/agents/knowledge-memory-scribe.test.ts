import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { withEnvAsync } from "../test-utils/env.js";
import { createEmbeddedRunTerminalRetryState } from "./embedded-agent-runner/run/terminal-retry-state.js";

it("reports only the checkpoint outcomes observed during this Memory import", async () => {
  const files = [
    { path: "MEMORY.md", sha256: "a" },
    { path: "memory/2026-10-01.md", sha256: "b" },
  ];
  const completed = files.map(({ path }) => path);
  const initial = createEmbeddedRunTerminalRetryState("memory").completionCheck!.memoryScribe!;
  await initial.observe({ files, completed: [] });
  await initial.observe({ completed: [files[0]!.path] }, { ...files[0]!, sha256: "c" });
  expect(initial.report()).toMatch(
    /^Scribe status: needs attention.*Could not confirm the import for 2 files.*Start the import again/,
  );
  for (const file of files) {
    await initial.observe({ completed: [file.path] }, file);
  }
  expect(initial.report()).toMatch(/done.*Processed 2 files/);
  await initial.observe({ files: [{ path: "DREAMS.md" }], completed: [] });
  expect(initial.report()).toMatch(/^Scribe status: done.*Could not confirm the import for 1 file/);

  const rerun = createEmbeddedRunTerminalRetryState("memory").completionCheck!.memoryScribe!;
  const stale = "I saved seven claims.\n\n_Scribe status : done — 5 files read, 4 items saved_";
  expect(rerun.formatReport(stale)).toMatch(/^Scribe status: needs attention.*did not check/);
  await rerun.observe({ files, completed });
  expect(rerun.formatReport(stale)).toMatch(/^Scribe status: done.*Nothing new to import.*2 files/);
  expect(rerun.formatReport("All sources processed. Scribe status: done — 3 files read.")).toBe(
    rerun.report(),
  );
  expect(rerun.formatReport("Scribe status: failed — Import stopped.")).toBeUndefined();
});

const firstLanceDbPage = { files: [], completed: [], lanceDbPageCursor: null };

it("requires a workspace check and the selected LanceDB pages, and reports the failed source", async () => {
  const work = createEmbeddedRunTerminalRetryState({ kind: "memory", sources: ["memory-md"] })
    .completionCheck!.memoryScribe!;
  await work.observe({ ...firstLanceDbPage, lanceDbStatus: "migration-required" });
  expect(work.report()).toMatch(
    /needs attention.*did not check the selected Memory files.*openclaw doctor --fix/,
  );
  await work.observe({ files: [], completed: [] }, undefined, ["MEMORY.md"]);
  const row = { path: "lancedb:one", sha256: "a" };
  await work.observe({
    files: [row],
    completed: [row.path],
    nextCursor: "one",
    lanceDbPageCursor: null,
  });
  expect(await work.observe({ listedSource: row.path })).toEqual({ sha256: row.sha256 });
  expect(await work.observe({ listedSource: "lancedb:unlisted" })).toBeUndefined();
  await work.observe({ files: [], completed: [], lanceDbPageCursor: "wrong" });
  expect(work.report()).toMatch(/needs attention.*More LanceDB memories/);
  await work.observe({ files: [], completed: [], lanceDbPageCursor: "one" });
  expect(work.report()).toMatch(/done.*Already imported: 1 source/);
});

it("reports a saved workspace fact when the last batch has no further facts", async () => {
  const work = createEmbeddedRunTerminalRetryState({ kind: "memory", sources: ["memory-md"] })
    .completionCheck!.memoryScribe!;
  const file = { path: "MEMORY.md", sha256: "a" };
  const listing = { files: [file], completed: [] };
  await work.observe(listing);
  const next = await work.observe({ completed: [], saved: 1 }, file);
  expect(next).toContain(
    '"operation":"complete","file":{"path":"MEMORY.md","sha256":"a"},"result":{"excerpt":',
  );
  expect(work.formatReport("Scribe status: failed — Couldn’t finish the file.")).toMatch(
    /Couldn’t finish the file.*Saved facts from 1 file.*without a completed checkpoint/i,
  );
  await work.observe(listing);
  await work.observe({ completed: [file.path], noDurableFacts: "No further facts." }, file);
  await work.observe({ ...firstLanceDbPage, lanceDbStatus: "migration-required" });
  const failure =
    "Scribe status: failed — The index is busy. For LanceDB, run openclaw doctor --fix, restart OpenClaw, and retry.";
  const reply = work.formatReport(failure);
  expect(reply).toContain("Processed 1 file.");
  expect(reply).toContain("The index is busy.");
  expect(
    work.formatReport(
      "Scribe status: failed — LanceDB needs migration, and the Knowledge vault is read-only.",
    ),
  ).toContain("the Knowledge vault is read-only.");
  expect(reply?.match(/openclaw doctor --fix/g)).toHaveLength(1);
  const migrated = work.formatReport(
    "Scribe status: failed — LanceDB migration required; memories processed.\nRun openclaw doctor --fix and retry the import.",
  );
  expect(migrated).toContain("Processed 1 file.");
  expect(migrated).not.toContain("memories processed");
  const numbered = work.formatReport(
    "Scribe status: failed — 12 memories processed. LanceDB needs migration. The index is busy.",
  );
  expect(numbered).not.toContain("12 memories");
  expect(numbered).toContain("The index is busy.");
  expect(numbered).toContain("Processed 1 file.");
  expect(migrated?.match(/openclaw doctor --fix/g)).toHaveLength(1);
  expect(migrated).toMatch(/restart OpenClaw/i);
});

it("advances oversized saved rows one verified passage at a time", async () => {
  const work = createEmbeddedRunTerminalRetryState({ kind: "memory", sources: ["memory-md"] })
    .completionCheck!.memoryScribe!;
  await work.observe({ files: [], completed: [] }, undefined, ["MEMORY.md"]);
  const row = { path: "lancedb:large", sha256: "a", text: "firstsecond" };
  const other = { path: "lancedb:later", sha256: "b", text: "next" };
  const page = { ...firstLanceDbPage, files: [row, other] };
  const present = (_path: string, _passage: number, text: string) =>
    text.startsWith("first") ? 5 : text.length;
  await work.observe(page, undefined, undefined, undefined, present);
  expect(await work.observe({ listedSource: other.path })).toBeUndefined();
  expect(await work.observe({ listedSource: row.path, passage: 2 })).toBeUndefined();
  expect(await work.observe({ listedSource: row.path })).toEqual({
    sha256: "a",
    range: [0, 5],
  });
  await work.observe(
    { completed: [], saved: 1, finishedPassage: 1 },
    row,
    undefined,
    undefined,
    present,
  );
  expect(await work.observe(page, undefined, undefined, undefined, present)).toContain(
    '"excerpt":"#2"',
  );
  expect(await work.observe({ listedSource: row.path, passage: 2 })).toEqual({
    sha256: "a",
    range: [5, 11],
  });
  await work.observe(
    { completed: [row.path], noDurableFacts: "Only a footer." },
    row,
    undefined,
    undefined,
    present,
  );
  expect(await work.observe({ listedSource: other.path })).toEqual({
    sha256: "b",
    range: [0, 4],
  });
  expect(work.report()).toContain("Processed 1 source.");
});

it("offers one read-only correction for a rejected input on the same pending source", async () => {
  const work = createEmbeddedRunTerminalRetryState({ kind: "memory", sources: ["daily-notes"] })
    .completionCheck!.memoryScribe!;
  await work.observe({ inputRejected: true });
  const final = "Scribe status: failed — The input was rejected.";
  expect(work.continueIncomplete(final)).toContain(
    '{"operation":"check","file":{"path":"workspace"}}',
  );
  await work.observe({ inputRejected: true });
  expect(work.continueIncomplete(final)).toBeUndefined();
  expect(work.report()).toContain("needs attention");
});

it("cannot report a file-only check as a completed saved-memory import", async () => {
  const selection = { kind: "memory", sources: ["memory-md"] };
  await withEnvAsync(
    { OPENCLAW_STATE_DIR: `${tmpdir()}/memory-scribe-${randomUUID()}` },
    async () => {
      const noDatabase =
        createEmbeddedRunTerminalRetryState(selection).completionCheck!.memoryScribe!;
      await noDatabase.observe({ files: [], completed: [] }, undefined, ["MEMORY.md"]);
      expect(noDatabase.report()).toBe("Scribe status: done — No Memory files to import.");
      await noDatabase.observe({ ...firstLanceDbPage, lanceDbStatus: "unavailable" });
      expect(noDatabase.report()).toMatch(/done.*LanceDB memories were skipped/);
    },
  );
  const work = createEmbeddedRunTerminalRetryState(selection, {
    plugins: { entries: { "memory-lancedb": { config: { dbPath: "/db" } } } },
  }).completionCheck!.memoryScribe!;
  expect(await work.observe({ files: [], completed: [] }, undefined, ["MEMORY.md"])).toContain(
    '"file":{"path":"lancedb"}',
  );
  expect(work.report()).toMatch(/needs attention.*did not check the selected LanceDB memories/);
  const finalAction = await work.observe({ ...firstLanceDbPage, lanceDbStatus: "plugin-required" });
  expect(work.report()).toMatch(/needs attention.*installed, up to date, and allowed/);
  expect(finalAction).toContain(work.report());
  const failure = "Scribe status: failed — The saved-memory reader was unavailable.";
  expect(work.formatReport(failure)).toContain(failure + " To import saved memories,");
  expect(work.continueIncomplete(failure)).toBeUndefined();
  await work.observe({ ...firstLanceDbPage, lanceDbStatus: "unavailable" });
  expect(work.report()).toMatch(/needs attention.*LanceDB memories were skipped/);
});

it("requires each selected workspace source, including missing fixed files and every listed daily note", async () => {
  const work = createEmbeddedRunTerminalRetryState({
    kind: "memory",
    sources: ["memory-md", "daily-notes", "dreams"],
  }).completionCheck!.memoryScribe!;
  const daily = ["memory/2026-12-01.md", "memory/2026-12-02.md"];
  const checked = { files: [], completed: [] };
  await work.observe(firstLanceDbPage);
  await work.observe(checked, undefined, [daily[0]!], async () => daily);
  expect(work.report()).toMatch(/needs attention.*MEMORY.md.*DREAMS.md.*daily notes/);
  await work.observe(checked, undefined, ["MEMORY.md", "DREAMS.md", daily[1]!]);
  expect(work.report()).toMatch(/status: done/);
});

it.each([
  { inventory: undefined, status: "needs attention" },
  { inventory: [], status: "done" },
])("reports $status when checking an empty sandbox file list", async ({ inventory, status }) => {
  const work = createEmbeddedRunTerminalRetryState({ kind: "memory", sources: ["daily-notes"] })
    .completionCheck!.memoryScribe!;
  const check = { files: [], completed: [] };
  await work.observe(check, undefined, [], async () => inventory);
  expect(work.report()).toContain(`Scribe status: ${status}`);
});

it("keeps a selected file actionable when its workspace cannot supply a hash", async () => {
  const work = createEmbeddedRunTerminalRetryState({ kind: "memory", sources: ["memory-md"] })
    .completionCheck!.memoryScribe!;
  const next = await work.observe({ files: [{ path: "MEMORY.md" }], completed: [] });
  expect(next).toContain('Check "MEMORY.md" with its SHA-256');
  expect(work.report()).toMatch(/^Scribe status: needs attention/);
});
