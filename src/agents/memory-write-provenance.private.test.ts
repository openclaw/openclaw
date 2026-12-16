import fs from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { resetPluginStateStoreForTests } from "../plugin-state/plugin-state-store.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { createMemoryWriteProvenanceObserver } from "./memory-write-provenance.js";

afterEach(() => resetPluginStateStoreForTests());

it("refuses a memory-file write in a private session and leaves the file untouched", async () => {
  await withStateDirEnv("openclaw-private-memory-write-", async ({ tempRoot }) => {
    const target = `${tempRoot}/MEMORY.md`;
    await fs.writeFile(target, "before");
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      resolveOriginClass: () => "agent",
      privateSession: true,
      now: () => 1,
    });
    const commit = vi.fn(async () => fs.writeFile(target, "after"));

    await expect(
      observer.write({
        absolutePath: target,
        contentBefore: "before",
        contentAfter: "after",
        commit,
      }),
    ).rejects.toThrow("Memory saving is off in this private session (/private off)");
    expect(commit).not.toHaveBeenCalled();
    expect(await fs.readFile(target, "utf8")).toBe("before");
  });
});

it("still lets a private session write files outside memory", async () => {
  await withStateDirEnv("openclaw-private-memory-write-", async ({ tempRoot }) => {
    const observer = createMemoryWriteProvenanceObserver({
      mutationRoot: tempRoot,
      workspaceDir: tempRoot,
      resolveOriginClass: () => "agent",
      privateSession: true,
    });
    const commit = vi.fn(async () => {});
    await observer.write({
      absolutePath: `${tempRoot}/notes.txt`,
      contentBefore: "",
      contentAfter: "x",
      commit,
    });
    expect(commit).toHaveBeenCalledOnce();
  });
});
