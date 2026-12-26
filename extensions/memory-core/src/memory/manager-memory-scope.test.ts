import fs from "node:fs/promises";
import path from "node:path";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it } from "vitest";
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

    const drafts = createMemoryScopeMatcher({
      workspaceDir: state.workspaceDir,
      settings: {
        extraPaths: [{ path: "notes", pattern: "drafts/*.md" }],
        multimodal: images,
        excludePaths: ["notes/drafts/private/**"],
      },
    });
    expect(drafts("notes/drafts/one.md")).toBe(true);
    expect(drafts("notes/one.md")).toBe(false);
    expect(drafts("notes/drafts/private/one.md")).toBe(false);
  } finally {
    await state.cleanup();
  }
});
