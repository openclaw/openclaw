import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createOpenClawReadTool, createSandboxedReadTool } from "./agent-tools.read.js";
import { createEmbeddedRunTerminalRetryState } from "./embedded-agent-runner/run/terminal-retry-state.js";
import { boundToolResult } from "./embedded-agent-runner/tool-result-bound.js";
import { MemoryScribeWork, wrapReadSourceCapture } from "./knowledge-memory-scribe.js";
import { createReadTool } from "./sessions/tools/read.js";
import { createContainerWorkspaceSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";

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

const savedMemories = { completed: ["lancedb"] };

it("checks this import before accepting an answer about a previous run", async () => {
  const work = createEmbeddedRunTerminalRetryState({ kind: "memory", sources: ["memory-md"] })
    .completionCheck!.memoryScribe!;
  const reply = "The scribe already ran in the previous turn and completed successfully.";
  const report = work.formatReport(reply);
  expect(report).toMatch(/^Scribe status: needs attention.*did not check/);
  expect(work.continueIncomplete(report!)).toContain('"operation":"check"');
  await work.observe({ files: [{ path: "MEMORY.md", sha256: "a" }], completed: ["MEMORY.md"] });
  await work.observe(savedMemories);
  expect(work.formatReport(reply)).toMatch(/^Scribe status: done.*Already imported: 1 file/);
});

it("requires a workspace check and the selected LanceDB pages, and reports the failed source", async () => {
  const work = createEmbeddedRunTerminalRetryState({ kind: "memory", sources: ["memory-md"] })
    .completionCheck!.memoryScribe!;
  await work.observe({ completed: [], lanceDbStatus: "migration-required" });
  expect(work.report()).toMatch(
    /needs attention.*did not check the selected Memory files.*openclaw doctor --fix/,
  );
  await work.observe({ files: [], completed: [] }, undefined, ["MEMORY.md"]);
  const row = { path: "lancedb:one", sha256: "a" };
  await work.observe({ completed: [row.path], unchanged: true }, row);
  expect(await work.observe({ listedSource: row.path })).toEqual({ sha256: row.sha256 });
  expect(await work.observe({ listedSource: "lancedb:unlisted" })).toBeUndefined();
  await work.observe(savedMemories);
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
    '"operation":"complete","file":{"path":"MEMORY.md"},"readReceipt":"<from the final page>","result":{"excerpt":',
  );
  expect(work.formatReport("Scribe status: failed — Couldn’t finish the file.")).toMatch(
    /Couldn’t finish the file.*Saved facts from 1 file.*without a completed checkpoint/i,
  );
  await work.observe(listing);
  await work.observe({ completed: [file.path], noDurableFacts: "No further facts." }, file);
  await work.observe({ completed: [], lanceDbStatus: "migration-required" });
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

it("reports a published row once even when a retry observes its receipt", async () => {
  const work = createEmbeddedRunTerminalRetryState({ kind: "memory", sources: ["memory-md"] })
    .completionCheck!.memoryScribe!;
  await work.observe({ files: [], completed: [] }, undefined, ["MEMORY.md"]);
  const row = { path: "lancedb:one", sha256: "a" };
  await work.observe({ completed: [row.path] }, row);
  await work.observe({ completed: [row.path], unchanged: true }, row);
  await work.observe(savedMemories);
  expect(work.report()).toBe("Scribe status: done — Processed 1 source.");
});

it("offers one read-only correction for a rejected input on the same pending source", async () => {
  const work = createEmbeddedRunTerminalRetryState({ kind: "memory", sources: ["daily-notes"] })
    .completionCheck!.memoryScribe!;
  await work.observe({ inputRejected: true });
  const final = "Scribe status: failed — The input was rejected.";
  expect(work.continueIncomplete(final)).toContain('{"operation":"check"}');
  await work.observe({ inputRejected: true });
  expect(work.continueIncomplete(final)).toBeUndefined();
  expect(work.report()).toContain("needs attention");
});

it("cannot report a file-only check as a completed saved-memory import", async () => {
  const selection = { kind: "memory", sources: ["memory-md"] };
  const noDatabase = createEmbeddedRunTerminalRetryState(selection).completionCheck!.memoryScribe!;
  await noDatabase.observe({ files: [], completed: [], expectsLanceDb: false }, undefined, [
    "MEMORY.md",
  ]);
  expect(noDatabase.report()).toBe("Scribe status: done — No Memory files to import.");
  await noDatabase.observe({ completed: [], lanceDbStatus: "unavailable" });
  expect(noDatabase.report()).toMatch(/done.*LanceDB memories were skipped/);
  const work = createEmbeddedRunTerminalRetryState(selection).completionCheck!.memoryScribe!;
  expect(
    await work.observe({ files: [], completed: [], expectsLanceDb: true }, undefined, [
      "MEMORY.md",
    ]),
  ).toContain('"file":{"path":"lancedb"}');
  expect(work.report()).toMatch(/needs attention.*did not check the selected LanceDB memories/);
  const finalAction = await work.observe({ completed: [], lanceDbStatus: "plugin-required" });
  expect(work.report()).toMatch(/needs attention.*installed, up to date, and allowed/);
  expect(finalAction).toContain(work.report());
  const failure = "Scribe status: failed — The saved-memory reader was unavailable.";
  expect(work.formatReport(failure)).toContain(failure + " To import saved memories,");
  expect(work.continueIncomplete(failure)).toBeUndefined();
  await work.observe({ completed: [], lanceDbStatus: "unavailable" });
  expect(work.report()).toMatch(/needs attention.*LanceDB memories were skipped/);
});

it("requires each selected workspace source, including missing fixed files and every listed daily note", async () => {
  const work = createEmbeddedRunTerminalRetryState({
    kind: "memory",
    sources: ["memory-md", "daily-notes", "dreams"],
  }).completionCheck!.memoryScribe!;
  const daily = ["memory/2026-12-01.md", "memory/2026-12-02.md"];
  const checked = { files: [], completed: [] };
  await work.observe(savedMemories);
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

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("returns receipts only for selected Memory sources in the import workspace", async () => {
  const root = tempDirs.make("memory-sources-");
  const work = new MemoryScribeWork(["daily-notes"]);
  const read = wrapReadSourceCapture(
    createReadTool(root),
    root,
    (readPage) => work.observe({ completed: [], readPage }),
    { sources: work.sources },
  );
  const eligible = "memory/2026-12-11-reset-note.md";
  for (const file of [eligible, "memory/notes.md", "MEMORY.md", "nested/" + eligible]) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "Workspace text.");
    const page = await read.execute("read", { path });
    const text = page.content.find((c) => c.type === "text")?.text;
    expect(text).toContain("Workspace text.");
    expect(text?.includes('"readReceipt":'), file).toBe(file === eligible);
  }
});

it("delivers the complete source and its receipt across the model's result limit", async () => {
  const root = tempDirs.make("memory-read-");
  const source = "x".repeat(16_000);
  const path = join(root, "MEMORY.md");
  await writeFile(path, source);
  const work = new MemoryScribeWork(["memory-md"]);
  const contextWindow = 32_000;
  const read = wrapReadSourceCapture(
    createOpenClawReadTool(createReadTool(root), {
      cwd: root,
      modelContextWindowTokens: contextWindow,
    }),
    root,
    (readPage) => work.observe({ completed: [], readPage }),
  );
  const first = await read.execute("start", { path });
  expect(await boundToolResult(first, contextWindow, false)).toBe(first);
  if (first.details.kind !== "truncated" || first.details.continuation.kind !== "cursor") {
    throw new Error("Expected a continuation for the end of the note");
  }
  const { offset, cursor } = first.details.continuation;
  const last = await read.execute("end", { path, offset, cursor });
  expect(await boundToolResult(last, contextWindow, false)).toBe(last);
  expect(last.content[0]).toMatchObject({ text: expect.stringContaining('"readReceipt":') });
  expect(last.details).toMatchObject({
    kind: "text",
    content: source.slice(first.details.content.length),
  });
});

it.each(["host", "sandbox"] as const)(
  "requires consecutive %s reads of the same source version through EOF",
  async (reader) => {
    const root = tempDirs.make("memory-read-");
    const file = "MEMORY.md";
    const contents = "Opening.\r\nMiddle.\r\nEnd.\r\n";
    const cwd = join(root, "task");
    await mkdir(cwd);
    const write = (text: string) => writeFile(join(reader === "sandbox" ? cwd : root, file), text);
    const target = { path: file, sha256: createHash("sha256").update(contents).digest("hex") };
    await write(contents);
    const work = new MemoryScribeWork(["memory-md"]);
    const bridge = reader === "sandbox" ? createContainerWorkspaceSandboxFsBridge(root) : undefined;
    const sourceRoot = bridge ? "/workspace/task" : root;
    const readPath = bridge ? "/workspace/task/" + file : join(root, file);
    const read = wrapReadSourceCapture(
      bridge
        ? createSandboxedReadTool({ root, bridge })
        : createOpenClawReadTool(createReadTool(cwd), { cwd }),
      bridge ? root : cwd,
      (readPage) => work.observe({ completed: [], readPage }),
      { bridge, workspaceDir: sourceRoot, sources: work.sources },
    );
    const canComplete = () => work.observe({ completed: [], requireRead: target });
    const page = (offset: number) => read.execute("read", { path: readPath, offset, limit: 1 });
    expect(await work.observe({ files: [target], completed: [], sourceRoot })).toContain(
      JSON.stringify({ path: readPath }),
    );
    await page(1);
    expect(work.continueIncomplete("Scribe status: failed")).toBeUndefined();
    expect(work.continueIncomplete("Scribe status: done")).toContain(
      JSON.stringify({ path: readPath, offset: 2 }),
    );
    await work.observe({ completed: [] }, target);
    expect(work.report()).toContain("Could not confirm the import for 1 file.");
    await page(3);
    expect(await canComplete()).toContain(JSON.stringify({ path: readPath, offset: 2 }));
    await write(contents.replace("Opening", "Changed"));
    await page(2);
    await write(contents);
    await page(3);
    expect(await canComplete()).not.toBe(true);
    await work.observe({ files: [{ path: file }], completed: [], sourceRoot });
    for (const offset of [1, 2, 1, 3]) {
      await page(offset);
    }
    await work.observe({ files: [target], completed: [], sourceRoot });
    expect(await canComplete()).toBe(true);
    await write("x".repeat(1024 * 1024) + "\nEnd.\n");
    await expect(page(2)).resolves.toMatchObject({ details: { kind: "text", content: "End.\n" } });
  },
);
