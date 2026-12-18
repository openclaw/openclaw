import { afterEach, expect, it, vi } from "vitest";
import { captureMemoryReadSource as captureFromEngineFs } from "../plugin-sdk/memory-core-host-engine-fs.js";
import {
  captureMemoryReadSource,
  listMemoryArtifactProvenance,
  normalizeMemoryArtifactRelativePath,
  readMemoryArtifactProvenance,
  recordCuratedMemoryArtifactRewrite,
} from "../plugin-sdk/memory-core-host-runtime-core.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";

afterEach(() => vi.restoreAllMocks());

it("keeps the removed memory trust names working for plugins built against them", () =>
  withStateDirEnv("memory-deprecated-", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const file = { workspaceDir: "/synthetic/workspace", relativePath: "MEMORY.md" };
    const read = { status: "not_found", text: "", path: "MEMORY.md" } as const;

    await expect(
      listMemoryArtifactProvenance({ workspaceDir: file.workspaceDir }),
    ).resolves.toEqual([]);
    await expect(readMemoryArtifactProvenance(file)).resolves.toBeUndefined();
    await expect(
      recordCuratedMemoryArtifactRewrite({ ...file, contentAfter: "Saved", observedAt: 1 }),
    ).resolves.toBeUndefined();
    for (const capture of [captureMemoryReadSource, captureFromEngineFs]) {
      await expect(capture(async () => read)).resolves.toEqual({ result: read, source: undefined });
    }
    expect(
      ["users/alice/USER.md", "memory/2026-01-01.md", "memory/dreaming/x.md", "../MEMORY.md"].map(
        normalizeMemoryArtifactRelativePath,
      ),
    ).toEqual(["users/alice/USER.md", "memory/2026-01-01.md", undefined, undefined]);

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("listMemoryArtifactProvenance is deprecated"),
      expect.objectContaining({ type: "DeprecationWarning" }),
    );
  }));
