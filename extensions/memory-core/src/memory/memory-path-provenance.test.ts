import fs from "node:fs/promises";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryCoreTestHarness } from "../test-helpers.js";
import { resolveMemoryPathClassification } from "./memory-path-provenance.js";

createMemoryCoreTestHarness();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => vi.restoreAllMocks());

describe("memory path provenance", () => {
  it.each(["../USER.md", "/USER.md", "memory/../USER.md", "C:\\USER.md", "notes/USER.md"])(
    "does not promote a remote source outside native memory paths: %s",
    async (canonicalRelativePath) => {
      await expect(
        resolveMemoryPathClassification({
          absolutePath: "/workspace/USER.md",
          source: "memory",
          workspaceDir: "/workspace",
          readSource: { canonicalRelativePath },
        }),
      ).resolves.toEqual({ curatedRoot: false, originClass: "untrusted" });
    },
  );
  it("trusts canonical workspace memory while excluding system and lookalike paths", async () => {
    const root = tempDirs.make("memory-path-provenance-");
    const workspaceDir = path.join(root, "workspace");
    const outsideDir = path.join(root, "outside");
    await fs.mkdir(path.join(workspaceDir, "memory"), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, "Memory"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const check = async (
      file: string,
      originClass: "agent" | "system" | "untrusted",
      curatedRoot = false,
      source: "memory" | "sessions" = "memory",
    ) => {
      const absolutePath = path.join(workspaceDir, file);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, "fixture");
      await expect(
        resolveMemoryPathClassification({ absolutePath, source, workspaceDir }),
      ).resolves.toEqual({ curatedRoot, originClass });
    };
    await check("MEMORY.md", "agent", true);
    await check("USER.md", "agent", true);
    await check("users/person/USER.md", "agent");
    await check("users/person/notes.md", "untrusted");
    await check("memory/2026-07-27.md", "agent");
    await check("memory/projects/notes.md", "agent");
    await check("DREAMS.md", "system");
    await check("memory/dreaming/deep/report.md", "system");
    await check("notes/extra.md", "untrusted");
    const caseVariantDir = await fs.realpath(path.join(workspaceDir, "Memory"));
    if (path.basename(caseVariantDir) === "Memory") {
      await check("Memory/payload.md", "untrusted");
    }
    await check("memory/2026-07-27.md", "untrusted", false, "sessions");

    const outsideFile = path.join(outsideDir, "payload.md");
    await fs.writeFile(outsideFile, "outside");
    if (process.platform !== "win32") {
      await fs.symlink(outsideFile, path.join(workspaceDir, "memory", "linked.md"));
      await expect(
        resolveMemoryPathClassification({
          absolutePath: path.join(workspaceDir, "memory", "linked.md"),
          source: "memory",
          workspaceDir,
        }),
      ).resolves.toMatchObject({ originClass: "untrusted" });
    }
  });
});
