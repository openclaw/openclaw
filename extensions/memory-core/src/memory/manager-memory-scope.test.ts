import fs from "node:fs/promises";
import path from "node:path";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, vi } from "vitest";
import { createMemoryScopeMatcher } from "./manager-memory-scope.js";

const images = { enabled: true, modalities: ["image" as const], maxFileBytes: 1024 };

it("keeps only indexed notes that indexing would still pick up", async () => {
  const state = await createOpenClawTestState({ label: "memory-scope" });
  try {
    for (const file of ["MEMORY.md", "memory/day.md", "notes/one.md", "USER.md/inside.md"]) {
      const target = path.join(state.workspaceDir, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, "note");
    }
    await fs.writeFile(path.join(state.workspaceDir, "notes/photo.png"), "png");
    const scope = (extraPaths: string[]) =>
      createMemoryScopeMatcher({
        workspaceDir: state.workspaceDir,
        settings: { extraPaths, multimodal: images },
      });

    const defaults = await scope([]);
    expect(defaults("MEMORY.md")).toBe(true);
    expect(defaults("memory/day.md")).toBe(true);
    expect(defaults("notes/one.md")).toBe(false);
    expect(defaults("USER.md/inside.md")).toBe(false);

    const withNotes = await scope(["notes"]);
    expect(withNotes("notes/one.md")).toBe(true);
    expect(withNotes("notes/photo.png", 512)).toBe(true);
    expect(withNotes("notes/photo.png", 2048)).toBe(false);
  } finally {
    await state.cleanup();
  }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps readable notes in scope beside an unreadable subfolder",
  async () => {
    const state = await createOpenClawTestState({ label: "memory-scope" });
    const shared = path.join(state.workspaceDir, "shared");
    const archive = path.join(shared, "archive");
    try {
      for (const file of [
        "memory/day.md",
        "shared/guide.md",
        "shared/archive/old.md",
        "shared/excluded.md",
        "removed/note.md",
        "newnotes/other.md",
      ]) {
        const target = path.join(state.workspaceDir, file);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, "note");
      }
      const scope = () =>
        createMemoryScopeMatcher({
          workspaceDir: state.workspaceDir,
          settings: {
            extraPaths: ["shared", "newnotes"],
            excludePaths: ["shared/excluded.md"],
            multimodal: images,
          },
        });

      await fs.chmod(archive, 0o000);
      const partial = await scope();
      expect(partial("shared/guide.md")).toBe(true);
      expect(partial("memory/day.md")).toBe(true);
      expect(partial("newnotes/other.md")).toBe(true);
      expect(partial("shared/archive/old.md")).toBe(false);
      expect(partial("shared/excluded.md")).toBe(false);
      expect(partial("removed/note.md")).toBe(false);

      await fs.chmod(shared, 0o000);
      const unreadable = await scope();
      expect(unreadable("shared/guide.md")).toBe(false);
      expect(unreadable("memory/day.md")).toBe(true);
      expect(unreadable("newnotes/other.md")).toBe(true);

      await fs.chmod(shared, 0o755);
      await fs.chmod(archive, 0o755);
      const recovered = await scope();
      expect(recovered("shared/guide.md")).toBe(true);
      expect(recovered("shared/archive/old.md")).toBe(true);
      expect(recovered("shared/excluded.md")).toBe(false);
      expect(recovered("removed/note.md")).toBe(false);
    } finally {
      await fs.chmod(shared, 0o755).catch(() => undefined);
      await fs.chmod(archive, 0o755).catch(() => undefined);
      await state.cleanup();
    }
  },
);

it("propagates listing failures and cancellation without retrying", async () => {
  const workspaceDir = path.resolve("memory-scope-workspace");
  const listFiles = vi.fn(async () => [path.join(workspaceDir, "memory/day.md")]);
  const scope = (signal?: AbortSignal) =>
    createMemoryScopeMatcher({
      workspaceDir,
      settings: { extraPaths: ["notes", "locked"], multimodal: images },
      files: { listFiles },
      signal,
    });

  for (const error of [
    Object.assign(new Error("workspace unreadable"), {
      name: "MemorySourceScanError",
      code: "EACCES",
    }),
    new Error("workspace listing timed out"),
  ]) {
    listFiles.mockReset().mockRejectedValue(error);
    await expect(scope()).rejects.toBe(error);
    expect(listFiles).toHaveBeenCalledTimes(1);
  }

  const search = new AbortController();
  listFiles.mockReset().mockImplementation(async () => {
    search.abort();
    return [path.join(workspaceDir, "memory/day.md")];
  });
  await expect(scope(search.signal)).rejects.toThrow(/abort/i);
  expect(listFiles).toHaveBeenCalledTimes(1);
});
