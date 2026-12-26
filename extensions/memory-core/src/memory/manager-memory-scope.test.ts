import path from "node:path";
import { expect, it } from "vitest";
import { createMemoryScopeMatcher } from "./manager-memory-scope.js";

const images = { enabled: true, modalities: ["image" as const], maxFileBytes: 1024 };
const workspaceDir = path.resolve("memory-scope-workspace");

it("keeps only indexed notes that indexing would still pick up", () => {
  const scope = (
    extraPaths: Array<string | { path: string; pattern: string }>,
    excludePaths?: string[],
  ) =>
    createMemoryScopeMatcher({
      workspaceDir,
      settings: { extraPaths, multimodal: images, excludePaths },
    });

  const defaults = scope([]);
  expect(defaults("MEMORY.md")).toBe(true);
  expect(defaults("memory/day.md")).toBe(true);
  expect(defaults("notes/one.md")).toBe(false);
  expect(defaults("USER.md/inside.md")).toBe(false);

  const withNotes = scope(["notes"]);
  expect(withNotes("notes/one.md")).toBe(true);
  expect(withNotes("notes/photo.png", 512)).toBe(true);
  expect(withNotes("notes/photo.png", 2048)).toBe(false);
  expect(withNotes("notes/.openclaw-repair/one.md")).toBe(false);

  const workspace = scope(["."]);
  expect(workspace("notes/one.md")).toBe(true);
  expect(workspace("memory.md")).toBe(false);
  expect(workspace(".openclaw-repair/root-memory/MEMORY.md")).toBe(false);

  const drafts = scope([{ path: "notes", pattern: "drafts/*.md" }], ["notes/drafts/private/**"]);
  expect(drafts("notes/drafts/one.md")).toBe(true);
  expect(drafts("notes/one.md")).toBe(false);
  expect(drafts("notes/drafts/private/one.md")).toBe(false);
});
