import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createOpenClawReadTool, createSandboxedReadTool } from "./agent-tools.read.js";
import { createEmbeddedRunTerminalRetryState } from "./embedded-agent-runner/run/terminal-retry-state.js";
import { boundToolResult } from "./embedded-agent-runner/tool-result-bound.js";
import {
  bindMemoryImportWorkspace,
  MemoryScribeWork,
  wrapReadSourceCapture,
} from "./knowledge-memory-scribe.js";
import {
  isMemoryScribeSelection,
  normalizeStoredMemoryScribeSelection,
  readRecordedMemoryScribeSelection,
} from "./knowledge-scribe-scope.js";
import { createReadTool } from "./sessions/tools/read.js";
import { createAgentToolsSandboxContext } from "./test-helpers/agent-tools-sandbox-context.js";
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
    /^Scribe status: needs attention.*Couldn’t confirm whether 2 files finished copying.*Try again/,
  );
  for (const file of files) {
    await initial.observe({ completed: [file.path] }, file);
  }
  expect(initial.report()).toMatch(/done.*Processed 2 files/);
  await initial.observe({ files: [{ path: "memory/2026-10-02.md" }], completed: [] });
  expect(initial.report()).toMatch(
    /^Scribe status: needs attention.*Couldn’t confirm whether 1 file finished copying/,
  );
  await initial.observe({
    files: [{ path: "memory/2026-10-02.md" }],
    completed: ["memory/2026-10-02.md"],
  });
  expect(initial.report()).toMatch(/^Scribe status: needs attention/);

  const rerun = createEmbeddedRunTerminalRetryState("memory").completionCheck!.memoryScribe!;
  const stale = "I saved seven claims.\n\n_Scribe status : done — 5 files read, 4 items saved_";
  expect(rerun.formatReport(stale)).toMatch(/^Scribe status: needs attention.*Couldn’t check/);
  await rerun.observe({ files, completed });
  expect(rerun.formatReport(stale)).toMatch(/^Scribe status: done.*Nothing new to copy.*2 files/);
  expect(rerun.formatReport("All sources processed. Scribe status: done — 3 files read.")).toBe(
    rerun.report(),
  );
  expect(rerun.formatReport("Scribe status: failed — Import stopped.")).toBeUndefined();
});

it("leaves legacy manual history explicitly unfinished after its selected notes finish", async () => {
  const work = createEmbeddedRunTerminalRetryState(
    normalizeStoredMemoryScribeSelection({
      kind: "memory",
      sources: ["memory-md", "dreams", "sessions"],
    }),
  ).completionCheck!.memoryScribe!;
  const file = { path: "MEMORY.md", sha256: "a" };
  await work.observe({ files: [file], completed: [file.path] });
  for (const status of ["done", "on"]) {
    expect(work.formatReport(`Scribe status: ${status} — All sources imported.`)).toMatch(
      /^Scribe status: needs attention.*Chat history still needs importing/,
    );
  }
});

it("removes only retired sources from stored automatic import selections", () => {
  const stored = {
    kind: "memory",
    sources: ["memory-md", "lancedb", "daily-notes", "dreams", "sessions"],
    automatic: true,
    instructionsFromInput: true,
  };
  const current = { ...stored, sources: ["memory-md", "lancedb", "daily-notes", "sessions"] };
  expect(isMemoryScribeSelection(stored)).toBe(false);
  expect(isMemoryScribeSelection(current)).toBe(true);
  expect(normalizeStoredMemoryScribeSelection(stored)).toEqual(current);
  expect(
    readRecordedMemoryScribeSelection({
      knowledgeMemorySources: stored.sources,
      knowledgeMemoryAutomatic: true,
      knowledgeMemoryInstructionsFromInput: true,
    }),
  ).toEqual(current);
  expect(stored.sources).toContain("dreams");
  expect(() => normalizeStoredMemoryScribeSelection({ ...stored, sources: ["dreams"] })).toThrow(
    "The selected diary is no longer available",
  );
  expect(() =>
    readRecordedMemoryScribeSelection({
      knowledgeMemorySources: ["dreams"],
      knowledgeMemoryAutomatic: true,
      knowledgeMemoryInstructionsFromInput: true,
    }),
  ).toThrow("The selected diary is no longer available");
  for (const invalid of [
    { ...stored, sources: ["memory-md", "dreams", "unknown"] },
    { ...stored, sources: ["memory-md", "memory-md", "dreams"] },
    { ...stored, automatic: false },
    { ...stored, instructionsFromInput: "true" },
    { ...stored, extra: true },
  ]) {
    expect(() => normalizeStoredMemoryScribeSelection(invalid)).toThrow("selection is unavailable");
  }
});

it("reports the saved-memory outcome independently of workspace progress", async () => {
  const work = new MemoryScribeWork(["memory-md", "lancedb", "daily-notes"]);
  const file = { path: "MEMORY.md", sha256: "a" };
  const note = { path: "lancedb:one.md", sha256: "b" };
  await work.observe(
    { files: [file], completed: [file.path], expectsLanceDb: true },
    undefined,
    undefined,
    async () => [],
  );
  expect(work.formatReport("Scribe status: done")).toMatch(
    /needs attention.*finish copying this agent’s saved memories/,
  );
  for (const [lanceDbStatus, hint] of [
    ["migration-required", "openclaw doctor --fix"],
    ["plugin-required", "Install or update the Memory LanceDB plugin and allow it to run"],
    ["unavailable", "owner’s private chat outside the sandbox"],
    ["source-changed", "Saved memories changed during the copy. Try again."],
    ["failed", "Couldn’t read the saved memories"],
    ["incomplete", "Restore the exact version you started copying."],
  ] as const) {
    const action = await work.observe({ completed: [], lanceDbStatus });
    expect(action).toContain(hint);
    expect(work.report()).toMatch(/needs attention.*Already imported: 1 file/);
  }
  expect(work.formatReport("Scribe status: failed — Index busy.")).toContain("Index busy.");
  await work.observe({ files: [note], completed: [] });
  const row = { ...note, savedMemory: true as const };
  await work.observe({ completed: [row.path] }, row);
  await work.observe({ completed: [row.path], unchanged: true }, row);
  await work.observe({ completed: ["lancedb"] });
  expect(work.report()).toMatch(
    /needs attention.*Copied 1 saved memory.*Couldn’t confirm whether 1 file/,
  );
  expect(
    await work.observe({ completed: [], requireSource: { path: row.path + ":" + row.sha256 } }),
  ).not.toBe(true);
  await work.observe({ completed: [note.path] }, note);
  expect(work.report()).toMatch(
    /done.*Copied 1 saved memory.*Processed 1 file.*Already imported: 1 file/,
  );
  await work.observe({ completed: [row.path] }, { ...row, sha256: "c" });
  expect(work.report()).toContain("Copied 2 saved memories.");
});

it("requires every listed note while allowing an absent MEMORY.md", async () => {
  const work = createEmbeddedRunTerminalRetryState({
    kind: "memory",
    sources: ["memory-md", "daily-notes"],
  }).completionCheck!.memoryScribe!;
  const daily = ["memory/2026-12-01.md", "custom-memory/client.md", "/shared/notes/client.md"];
  const first = { path: daily[0]!, sha256: "a" };
  const checked = { files: [], completed: [] };
  await work.observe(
    { files: [first], completed: [first.path] },
    undefined,
    [first.path],
    async () => daily,
  );
  expect(work.report()).toMatch(/needs attention.*MEMORY.md.*memory notes/);
  await work.observe(checked, undefined, ["MEMORY.md"]);
  expect(work.report()).toMatch(/^Scribe status: needs attention/);
  for (const path of daily.slice(1)) {
    expect(work.continueIncomplete("Scribe status: done")).toContain(path);
    await work.observe(checked, undefined, [path]);
    expect(work.report()).toMatch(/^Scribe status: needs attention/);
    await work.observe({ files: [{ path, sha256: "b" }], completed: [path] });
  }
  expect(work.report()).toMatch(/status: done/);
  for (let attempt = 0; attempt < 2; attempt++) {
    await work.observe(checked, undefined, [daily[1]!]);
    expect(work.report()).toMatch(/needs attention.*Couldn’t confirm whether 1 file/);
  }
  await work.observe({
    files: [{ path: daily[1]!, sha256: "b" }],
    completed: [daily[1]!],
  });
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
  expect(await work.observe({ completed: [], requireSource: { path: "MEMORY.md" } })).toBe(true);
  expect(
    await work.observe({ completed: [], requireSource: { path: "MEMORY.md", sha256: "a" } }),
  ).not.toBe(true);
  expect(work.report()).toMatch(/^Scribe status: needs attention/);
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("keeps manual and automatic imports on the original agent workspace", async () => {
  const root = tempDirs.make("memory-source-root-");
  const original = join(root, "original");
  const copy = join(root, "copy");
  await mkdir(original);
  await mkdir(copy);
  const text = "The original source contains the current project fact.";
  await writeFile(join(original, "MEMORY.md"), text);
  await writeFile(join(copy, "MEMORY.md"), "A stale working copy.");
  const work = new MemoryScribeWork(["memory-md"]);
  const bridge = createContainerWorkspaceSandboxFsBridge(original);
  const sandbox = createAgentToolsSandboxContext({
    workspaceDir: copy,
    agentWorkspaceDir: original,
    workspaceAccess: "ro",
    fsBridge: bridge,
  });
  const bindings = bindMemoryImportWorkspace(
    {
      knowledge_scribe: { kind: "memory", sources: ["memory-md"] },
      knowledge_memory_import_progress: work.observe,
    },
    sandbox,
  );
  const observe = bindings?.knowledge_memory_import_progress;
  if (typeof observe !== "function") {
    throw new Error("Expected bound import progress.");
  }
  const file = { path: "MEMORY.md", sha256: createHash("sha256").update(text).digest("hex") };
  const next = await observe({ files: [file], completed: [] });
  expect(next).toContain('"file":{"path":"MEMORY.md"}');
  expect(next).not.toContain(file.sha256);
  const read = wrapReadSourceCapture(
    createReadTool(original),
    copy,
    (readPage) => observe({ completed: [], readPage }),
    { bridge, workspaceDir: original, sources: work.sources },
  );
  await read.execute("read", { path: join(original, file.path) });
  expect(await observe({ completed: [], requireRead: file })).toBe(true);
  const automatic = bindMemoryImportWorkspace(
    { knowledge_scribe: { kind: "memory", sources: ["memory-md"], automatic: true } },
    sandbox,
  );
  const workspace = automatic?.knowledge_memory_import_workspace;
  if (
    !workspace ||
    typeof workspace !== "object" ||
    !("workspaceDir" in workspace) ||
    typeof workspace.workspaceDir !== "string" ||
    !("resolvePath" in workspace) ||
    typeof workspace.resolvePath !== "function"
  ) {
    throw new Error("Expected the automatic import workspace mapping.");
  }
  const target: unknown = workspace.resolvePath(join(workspace.workspaceDir, file.path));
  if (typeof target !== "string") {
    throw new Error("Expected a mapped source path.");
  }
  expect((await bridge.readFile({ filePath: target })).toString("utf8")).toBe(text);
});

it.each([
  ["custom-memory/client.md", "daily-notes", true],
  ["nested/memory/2026-12-11-reset-note.md", "daily-notes", true],
  ["../external/client.md", "daily-notes", true],
  ["custom-memory/client.md", "memory-md", false],
] as const)(
  "captures %s receipts only with the selected %s category",
  async (file, selection, eligible) => {
    const root = join(tempDirs.make("memory-sources-"), "workspace");
    const work = new MemoryScribeWork([selection]);
    const read = wrapReadSourceCapture(
      createReadTool(root),
      root,
      (readPage) => work.observe({ completed: [], readPage }),
      { sources: work.sources },
    );
    const path = resolve(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "Workspace text.");
    const page = await read.execute("read", { path });
    const text = page.content.find((c) => c.type === "text")?.text;
    expect(text).toContain("Workspace text.");
    expect(text?.includes('"readReceipt":')).toBe(eligible);
    if (file === "custom-memory/client.md" && selection === "daily-notes") {
      const source = {
        path,
        sha256: createHash("sha256").update("Workspace text.").digest("hex"),
      };
      expect(await work.observe({ completed: [], requireRead: source })).toContain(
        '"operation":"check"',
      );
      expect(await work.observe({ completed: [], requireSource: source })).toContain(
        '"operation":"check"',
      );
      await work.observe({ files: [source], completed: [] });
      expect(await work.observe({ completed: [], requireSource: source })).toBe(true);
      expect(await work.observe({ completed: [], requireRead: source })).toBe(true);
      expect(
        await work.observe({ completed: [], requireSource: { ...source, sha256: "changed" } }),
      ).toContain('"operation":"check"');
    }
  },
);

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
    expect(work.report()).toContain("Couldn’t confirm whether 1 file finished copying.");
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
