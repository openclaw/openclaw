import fs from "node:fs/promises";
import path from "node:path";
import * as fileAccess from "openclaw/plugin-sdk/file-access-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryWatchPolicy } from "./watch-policy.js";

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
beforeEach(async () => {
  state = await createOpenClawTestState({ label: "memory-watch-policy" });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await state.cleanup();
});
const p = (...parts: string[]) => state.path(...parts);
const observe = (owner: MemoryWatchPolicy) => owner.observations(new AbortController().signal);
type ExtraPaths = ConstructorParameters<typeof MemoryWatchPolicy>[1]["extraPaths"];
function policy(
  extraPaths: ExtraPaths = [],
  media = false,
  workspace = state.workspaceDir,
  excludePaths: string[] = [],
) {
  const modalities: ("image" | "audio")[] = media ? ["image", "audio"] : [];
  return new MemoryWatchPolicy(workspace, {
    extraPaths,
    excludePaths,
    multimodal: { enabled: media, modalities, maxFileBytes: 10485760 },
    sync: { watchDebounceMs: 0 },
  });
}

it("does not observe generated dreaming reports but still selects adjacent memory", async () => {
  const memoryDir = path.join(state.workspaceDir, "memory");
  await fs.mkdir(path.join(memoryDir, "dreaming", "light"), { recursive: true });
  await fs.writeFile(path.join(memoryDir, "current.md"), "Current truth");
  const owner = policy();
  const group = (await observe(owner)).find((entry) =>
    entry.selections.some((selection) => selection.lexical === memoryDir),
  )!;
  const relative = (name: string) => path.relative(group.root.rootDir, path.join(memoryDir, name));
  expect(owner.exclude(group, { path: relative("dreaming"), kind: "directory" })).toBe(true);
  expect(owner.select(group, relative("dreaming/light/report.md"), false)).toBeUndefined();
  expect(owner.exclude(group, { path: relative("current.md"), kind: "file" })).toBe(false);
  expect(owner.select(group, relative("current.md"), false)).toBeDefined();
});

it("observes root-entry links without following sources the indexer rejects", async () => {
  await fs.mkdir(p("target"));
  await fs.writeFile(p("target/note.md"), "trusted");
  await fs.symlink(p("target"), path.join(state.workspaceDir, "memory"), "junction");
  await fs.symlink(p("target/note.md"), path.join(state.workspaceDir, "MEMORY.md"));
  await fs.symlink(p("target"), p("extra-link"), "junction");
  const selected = (await observe(policy([p("extra-link")]))).flatMap(({ root, selections }) =>
    selections.map(
      (s) => [path.resolve(root.rootDir, s.scope.path), s.alias, s.scope.kind, s.core] as const,
    ),
  );
  for (const name of ["memory", "MEMORY.md"]) {
    expect(selected).toContainEqual([path.join(state.workspaceDir, name), true, "entry", true]);
  }
  expect(selected).toContainEqual([p("extra-link"), true, "entry", false]);
  expect(selected.some(([entry]) => entry.startsWith(p("target")))).toBe(false);
});

it("observes the first intermediate alias separately and retains configured parent-alias behavior", async () => {
  await fs.mkdir(p("real/workspace"), { recursive: true });
  await fs.mkdir(p("real/extra"));
  await fs.symlink(p("real"), p("alias"), "junction");
  const owner = policy([p("alias/extra")], false, p("alias/workspace"));
  const scopes = (await observe(owner)).flatMap((group) =>
    owner.scopes(group).map((scope) => path.resolve(group.root.rootDir, scope.path)),
  );
  expect(scopes).toEqual(expect.arrayContaining([p("alias"), p("real/extra")]));
  expect(scopes).not.toContain(p("alias/extra"));
});

it.each([false, true])("retains pinned roots when later admission fails: %s", async (failLater) => {
  await Promise.all(["first", "second"].map((name) => fs.mkdir(p(name))));
  const owner = policy([p("first/missing/notes"), p("second/notes")]);
  if (failLater) {
    const original = fs.lstat.bind(fs);
    const failure = new Error("admission denied");
    const stat = vi
      .spyOn(fs, "lstat")
      .mockImplementation((...args) =>
        String(args[0]) === p("second") ? Promise.reject(failure) : original(...args),
      );
    await expect(observe(owner)).rejects.toBe(failure);
    stat.mockRestore();
  } else {
    const first = await observe(owner);
    await fs.mkdir(p("first/missing/notes"), { recursive: true });
    const next = await observe(owner);
    expect(next.map((group) => group.root)).toEqual(first.map((group) => group.root));
  }
  await fs.rename(p("first"), p("first-old"));
  await fs.mkdir(p("first/missing/notes"), { recursive: true });
  await expect(observe(owner)).rejects.toBeDefined();
  const recovered = await observe(owner);
  expect(recovered.flatMap((group) => group.selections.map((s) => s.resolved))).toContain(
    p("first/missing/notes"),
  );
});

it("selects configured patterns and multimodal files while pruning unrelated descendants", async () => {
  const extra = p("extra");
  const owner = policy([{ path: extra, pattern: "..notes/**/*" }, p("other")], true);
  const group = (await observe(owner)).find((entry) =>
    entry.selections.some((selection) => selection.lexical === extra),
  )!;
  const relative = (name: string) => path.relative(group.root.rootDir, path.join(extra, name));
  for (const file of ["..notes/note.md", "..notes/PHOTO.PNG", "..notes/voice.WAV"]) {
    expect(owner.select(group, relative(file), false)).toMatchObject({ relative: relative(file) });
  }
  for (const file of ["drafts/skip.md", "..notes/metadata.json", "node_modules/pkg/note.md"]) {
    expect(owner.select(group, relative(file), false)).toBeUndefined();
  }
  for (const directory of ["node_modules", ".venv"]) {
    expect(owner.exclude(group, { path: relative(directory), kind: "directory" })).toBe(true);
  }
  expect(owner.exclude(group, { path: relative("..notes"), kind: "directory" })).toBe(false);
  expect(owner.exclude(group, { path: relative("nested-link"), kind: "symlink" })).toBe(true);
});

it("reuses applicable extra paths across scans without losing overlapping patterns", async () => {
  const extra = p("watched", "notes");
  const nested = path.join(extra, "sub");
  const unrelated = p("elsewhere", "unrelated");
  await fs.mkdir(nested, { recursive: true });
  await fs.mkdir(unrelated, { recursive: true });
  const owner = policy([
    unrelated,
    { path: extra, pattern: "sub/from-parent/*.md" },
    { path: nested, pattern: "from-child/*.md" },
  ]);
  const groups = await observe(owner);
  const contains = vi.spyOn(fileAccess, "isPathInside");
  for (let scan = 0; scan < 2; scan++) {
    contains.mockClear();
    for (const [root, file] of [
      [path.dirname(extra), path.join(nested, "from-child", "keep.md")],
      [extra, path.join(nested, "from-parent", "keep.md")],
    ] as const) {
      const group = groups.find((entry) => entry.root.rootDir === root)!;
      const relative = path.relative(root, file);
      expect(owner.exclude(group, { path: relative, kind: "file" })).toBe(false);
      expect(owner.select(group, relative, false)).toBeDefined();
    }
  }
  expect(contains.mock.calls.filter(([root]) => root === unrelated)).toHaveLength(0);
});

it("bounds an extra path's watched tree by its pattern depth", async () => {
  const owner = policy([
    { path: p("shallow"), pattern: "*/MASTER.md" },
    { path: p("deep"), pattern: "notes/**/*.md" },
  ]);
  const depths = new Map(
    (await observe(owner)).flatMap((group) =>
      owner
        .scopes(group)
        .map((scope) => [path.resolve(group.root.rootDir, scope.path), scope.depth] as const),
    ),
  );
  expect(depths.get(p("shallow"))).toBe(2);
  expect(depths.get(p("deep"))).toBe(128);
});

it("prunes provably irrelevant extra-path directories and files while preserving selection identity", async () => {
  const extra = p("patterned");
  const ownerA = policy([
    { path: extra, pattern: "project-a/MASTER.md" },
    { path: extra, pattern: "notes/**/*.md" },
  ]);
  const ownerB = policy([{ path: extra, pattern: "project-b/MASTER.md" }]);
  const groupA = (await observe(ownerA)).find((entry) =>
    entry.selections.some((selection) => selection.lexical === extra),
  )!;
  const groupB = (await observe(ownerB)).find((entry) =>
    entry.selections.some((selection) => selection.lexical === extra),
  )!;
  const rel = (name: string) => path.relative(groupA.root.rootDir, path.join(extra, name));

  expect(ownerA.exclude(groupA, { path: rel("project-a"), kind: "directory" })).toBe(false);
  expect(ownerA.exclude(groupA, { path: rel("project-a/MASTER.md"), kind: "file" })).toBe(false);
  expect(ownerA.exclude(groupA, { path: rel("project-a/other.md"), kind: "file" })).toBe(true);
  expect(ownerA.exclude(groupA, { path: rel("project-a/deep"), kind: "directory" })).toBe(true);
  expect(ownerA.exclude(groupA, { path: rel("unrelated"), kind: "directory" })).toBe(true);
  expect(ownerA.exclude(groupA, { path: rel("notes"), kind: "directory" })).toBe(false);
  expect(ownerA.exclude(groupA, { path: rel("notes/sub"), kind: "directory" })).toBe(false);
  expect(ownerA.exclude(groupA, { path: rel("notes/sub/keep.md"), kind: "file" })).toBe(false);

  // Equal-scope owners with different patterns must still produce distinct selection keys so
  // shared observations re-baseline when subscribers join or leave.
  const shallowA = policy([{ path: extra, pattern: "project-a/MASTER.md" }]);
  const shallowB = policy([{ path: extra, pattern: "project-b/MASTER.md" }]);
  const shallowGroupA = (await observe(shallowA)).find((entry) =>
    entry.selections.some((selection) => selection.lexical === extra),
  )!;
  const shallowGroupB = (await observe(shallowB)).find((entry) =>
    entry.selections.some((selection) => selection.lexical === extra),
  )!;
  expect(shallowA.scopes(shallowGroupA)).toEqual(shallowB.scopes(shallowGroupB));
  expect(shallowA.selectionKeys(shallowGroupA)).not.toEqual(shallowB.selectionKeys(shallowGroupB));

  const globstarA = policy([{ path: extra, pattern: "notes-a/**/*.md" }]);
  const globstarB = policy([{ path: extra, pattern: "notes-b/**/*.md" }]);
  const globstarGroupA = (await observe(globstarA)).find((entry) =>
    entry.selections.some((selection) => selection.lexical === extra),
  )!;
  const globstarGroupB = (await observe(globstarB)).find((entry) =>
    entry.selections.some((selection) => selection.lexical === extra),
  )!;
  expect(globstarA.scopes(globstarGroupA)).toEqual(globstarB.scopes(globstarGroupB));
  expect(globstarA.selectionKeys(globstarGroupA)).not.toEqual(
    globstarB.selectionKeys(globstarGroupB),
  );
  expect(ownerA.selectionKeys(groupA)).not.toEqual(ownerB.selectionKeys(groupB));
});
