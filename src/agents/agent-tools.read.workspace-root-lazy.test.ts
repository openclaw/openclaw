import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";

const rootSpy = vi.hoisted(() => vi.fn());
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type WorkspaceFileOps = {
  writeFile: (absolutePath: string, content: string) => Promise<void>;
};
const captured = vi.hoisted(() => ({
  write: undefined as WorkspaceFileOps | undefined,
  edit: undefined as WorkspaceFileOps | undefined,
}));

vi.mock("./workspace-state-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workspace-state-guard.js")>();
  return { ...actual, captureWorkspaceFilesystemEvidence: rootSpy };
});

vi.mock("./sessions/tools/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sessions/tools/index.js")>();
  const stub = (name: string) => ({
    name,
    description: `test ${name} tool`,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
  });
  return {
    ...actual,
    createWriteTool: (_cwd: string, options?: { operations?: WorkspaceFileOps }) => {
      captured.write = options?.operations;
      return stub("write");
    },
    createEditTool: (_cwd: string, options?: { operations?: WorkspaceFileOps }) => {
      captured.edit = options?.operations;
      return stub("edit");
    },
  };
});

const { createHostWorkspaceEditTool, createHostWorkspaceWriteTool } =
  await import("./agent-tools.read.js");

function requireOps(ops: WorkspaceFileOps | undefined, label: string): WorkspaceFileOps {
  if (!ops) {
    throw new Error(`expected captured ${label} operations`);
  }
  return ops;
}

describe("workspace-scoped coding tools resolve their fs root lazily", () => {
  it("reports root preparation failures only when write or edit runs", async () => {
    const failure = new Error("cannot inspect workspace root");
    rootSpy.mockReset().mockRejectedValue(failure);
    const missingWorkspace = path.join(tempDirs.make("openclaw-root-lazy-"), "workspace");
    const missingFile = path.join(missingWorkspace, "out.txt");

    createHostWorkspaceWriteTool(missingWorkspace, { workspaceOnly: true });
    createHostWorkspaceEditTool(missingWorkspace, { workspaceOnly: true });
    const writeOps = requireOps(captured.write, "write");
    const editOps = requireOps(captured.edit, "edit");

    expect(rootSpy).not.toHaveBeenCalled();
    await expect(writeOps.writeFile(missingFile, "x")).rejects.toBe(failure);
    await expect(editOps.writeFile(missingFile, "x")).rejects.toBe(failure);
    expect(rootSpy).toHaveBeenCalledTimes(2);
  });
});
