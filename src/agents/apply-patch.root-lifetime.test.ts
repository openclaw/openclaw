import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createApplyPatchTool } from "./apply-patch.js";
import * as workspaceState from "./workspace-state-guard.js";

type WorkspaceEvidence = workspaceState.WorkspaceFilesystemEvidence;

const rootControl = vi.hoisted(
  (): { factory?: typeof workspaceState.captureWorkspaceFilesystemEvidence } => ({}),
);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

vi.mock("./workspace-state-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof workspaceState>();
  return {
    ...actual,
    captureWorkspaceFilesystemEvidence: (
      ...args: Parameters<typeof workspaceState.captureWorkspaceFilesystemEvidence>
    ) => (rootControl.factory ?? actual.captureWorkspaceFilesystemEvidence)(...args),
  };
});

it("awaits one patch-owned root before completing a contained host no-op envelope", async () => {
  const dir = tempDirs.make("patch-root-lifetime-");
  const filePath = path.join(dir, "note.txt");
  await fs.writeFile(filePath, "unchanged\n");
  const root = await workspaceState.captureWorkspaceFilesystemEvidence(dir);
  const initialization = createDeferred<WorkspaceEvidence>();
  const awaited = createDeferred();
  class RootInitialization extends Promise<WorkspaceEvidence> {}
  const pendingRoot = new RootInitialization((resolve, reject) => {
    void initialization.promise.then(resolve, reject);
  });
  const then = pendingRoot.then.bind(pendingRoot);
  vi.spyOn(pendingRoot, "then").mockImplementation((onfulfilled, onrejected) => {
    awaited.resolve();
    return then(onfulfilled, onrejected);
  });
  let rootCalls = 0;
  rootControl.factory = () => {
    rootCalls += 1;
    return pendingRoot;
  };
  const execution = createApplyPatchTool({ cwd: dir, workspaceOnly: true }).execute(
    "no-op",
    {
      input: `*** Begin Patch
*** Update File: note.txt
@@
-unchanged
+unchanged
*** Update File: note.txt
@@
-unchanged
+unchanged
*** End Patch`,
    },
    undefined,
  );
  try {
    await expect(
      Promise.race([
        awaited.promise.then(() => "root awaited"),
        execution.then(() => "patch settled"),
      ]),
    ).resolves.toBe("root awaited");
    initialization.resolve(root);
    const result = await execution;
    expect(result).toMatchObject({
      content: [{ type: "text", text: "No changes made to note.txt." }],
      details: { summary: { added: [], modified: [], deleted: [] } },
    });
    expect(result.terminate).toBeUndefined();
    expect(rootCalls).toBe(1);
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe("unchanged\n");
  } finally {
    initialization.resolve(root);
    try {
      await execution;
    } finally {
      delete rootControl.factory;
    }
  }
});
