import fs from "node:fs/promises";
import path from "node:path";
import { listMemoryFiles } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it } from "vitest";
import { createMemoryScopeMatcher } from "./manager-memory-scope.js";

const files = [
  "MEMORY.md",
  "USER.md",
  "README.md",
  "memory/day.md",
  "memory/BUILTIN.MD",
  "memory/archive/old.md",
  "memory/dreaming/report.md",
  "memory/.openclaw-repair/fix.md",
  "notes/one.md",
  "notes/deep/two.md",
  "notes/CAPS.MD",
  "notes/deep/photo.png",
  "notes-old/three.md",
];
const images = { enabled: true, modalities: ["image" as const], maxFileBytes: 1024 };
const textOnly = { ...images, enabled: false };

it.each([
  { name: "defaults" },
  { name: "an added folder", extraPaths: ["notes"] },
  { name: "a glob", extraPaths: [{ path: "notes", pattern: "deep/**/*.md" }] },
  { name: "a single file", extraPaths: ["notes/one.md"] },
  { name: "a single uppercase file", extraPaths: ["notes/CAPS.MD"] },
  { name: "images", extraPaths: ["notes"], multimodal: images },
  { name: "an excluded folder", extraPaths: ["notes"], excludePaths: ["memory/archive/**"] },
  { name: "an excluded directory name", extraPaths: ["notes"], excludePaths: ["**/deep"] },
  { name: "an excluded root file", excludePaths: ["USER.md"] },
  { name: "a repair folder as its own root", extraPaths: ["memory/.openclaw-repair"] },
])("selects the same notes as indexing for $name", async (scope) => {
  const state = await createOpenClawTestState({ label: "memory-scope" });
  try {
    const settings = {
      extraPaths: scope.extraPaths ?? [],
      excludePaths: scope.excludePaths,
      multimodal: scope.multimodal ?? textOnly,
    };
    for (const file of files) {
      const target = path.join(state.workspaceDir, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, "note");
    }
    const listed = await listMemoryFiles(
      state.workspaceDir,
      settings.extraPaths,
      settings.multimodal,
      undefined,
      settings.excludePaths,
    );
    const inScope = createMemoryScopeMatcher(state.workspaceDir, settings);
    expect(files.filter(inScope).toSorted()).toEqual(
      listed
        .map((file) => path.relative(state.workspaceDir, file).replaceAll(path.sep, "/"))
        .toSorted(),
    );
  } finally {
    await state.cleanup();
  }
});

it("leaves out media over the current size limit", () => {
  const inScope = createMemoryScopeMatcher("/workspace", {
    extraPaths: ["notes"],
    multimodal: { ...images, maxFileBytes: 512 },
  });
  expect(inScope("notes/photo.png", 512)).toBe(true);
  expect(inScope("notes/photo.png", 768)).toBe(false);
  expect(inScope("notes/large.md", 768)).toBe(true);
});

it("admits the default root notes only as files", () => {
  const scope = (extraPaths: string[]) =>
    createMemoryScopeMatcher("/workspace", { extraPaths, multimodal: textOnly });
  expect(scope([])("USER.md")).toBe(true);
  expect(scope([])("USER.md/notes.md")).toBe(false);
  expect(scope([])("MEMORY.md/notes.md")).toBe(false);
  expect(scope(["USER.md"])("USER.md/notes.md")).toBe(true);
});
